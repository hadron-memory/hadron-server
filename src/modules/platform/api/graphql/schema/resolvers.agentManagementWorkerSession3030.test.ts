/**
 * #3030 (cor:agt:080:35, V19): a worker session never carries its holder's right to manage the Agent. The five doors
 * in this cut (ticker-template create/update/delete, setAgentModelGroup, deleteAgentModelGroup) refuse a write under
 * a bound worker session, even when the person behind it is the org ADMIN who manages the Agent, and write nothing.
 * The same person without a worker session is unchanged (S1). The refusal comes before the revision and existence
 * checks inside the deciding transaction; a target the holder cannot read answers like an absent one, so the answer
 * reveals nothing beyond the holder's own read access.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn() }));

const M = resolvers.Mutation as any;
const F = resolvers.Agent as any;
const REFUSED = 'AGENT_MANAGEMENT_WORKER_SESSION_REFUSED';

let ctx: Context;
let orgId: string;
let agentId: string;
let workerId: string;

const asWorker = <T>(fn: () => Promise<T>) => runAsActor({ workerId, agentId: null }, fn);
const codeOf = async (p: Promise<unknown>) =>
  p.then(() => 'NO_ERROR', (e) => e?.extensions?.code ?? e?.code ?? String(e));
const templates = () => db.agentTickerTemplate.findMany({ orderBy: { id: 'asc' } });
const groups = () => db.modelGroup.findMany({ orderBy: { id: 'asc' } });

const createTemplate = (name: string) =>
  M.createAgentTickerTemplate({}, { agentRef: agentId, input: { name, cadenceSeconds: 600 } }, ctx);
const updateTemplate = (id: string, expectedRevision: number) =>
  M.updateAgentTickerTemplate({}, { id, expectedRevision, input: { cadenceSeconds: 1200 } }, ctx);
const deleteTemplate = (id: string, expectedRevision: number) =>
  M.deleteAgentTickerTemplate({}, { id, expectedRevision }, ctx);
const setGroup = (name: string, patterns: string[]) => M.setAgentModelGroup({}, { agentRef: agentId, name, patterns }, ctx);
const deleteGroup = (name: string) => M.deleteAgentModelGroup({}, { agentRef: agentId, name }, ctx);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Ws3030', urn: 'ws3030.example' } });
  const admin = await db.user.create({ data: { id: generateId(), githubId: 303001, githubUsername: 'ws3030-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  orgId = org.id;
  ctx = { db, userId: admin.id, roles: ['READER'] };
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Coordinator role' }, ctx)).id;
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Ws team', urn: `${org.urn}:team` } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  workerId = (await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: app.id, agentId, name: 'Ada', slug: 'ada' },
  })).id;
});
afterEach(() => vi.restoreAllMocks());

describe('#3030 ticker templates under a worker session', () => {
  it('create is refused and writes nothing', async () => {
    expect(await codeOf(asWorker(() => createTemplate('base')))).toBe(REFUSED);
    expect(await templates()).toEqual([]);
  });

  it('update is refused at the right revision and writes nothing', async () => {
    const t = await createTemplate('base');
    const before = await templates();
    expect(await codeOf(asWorker(() => updateTemplate(t.id, 1)))).toBe(REFUSED);
    expect(await templates()).toEqual(before);
  });

  it('delete is refused at the right revision and writes nothing', async () => {
    const t = await createTemplate('base');
    const before = await templates();
    expect(await codeOf(asWorker(() => deleteTemplate(t.id, 1)))).toBe(REFUSED);
    expect(await templates()).toEqual(before);
  });

  it('the refusal comes before the revision check, so a stale revision gets the same answer', async () => {
    const t = await createTemplate('base');
    expect(await codeOf(asWorker(() => updateTemplate(t.id, 7)))).toBe(REFUSED);
    expect(await codeOf(asWorker(() => deleteTemplate(t.id, 7)))).toBe(REFUSED);
  });

  it('the refusal comes before the name-clash check', async () => {
    await createTemplate('base');
    expect(await codeOf(asWorker(() => createTemplate('BASE')))).toBe(REFUSED);
  });

  it('the answer does not depend on the target: a missing, a deleted and a malformed id get the same refusal', async () => {
    const gone = await createTemplate('gone');
    await deleteTemplate(gone.id, 1);
    for (const id of [generateId(), gone.id, 'not-an-id']) {
      expect(await codeOf(asWorker(() => updateTemplate(id, 1)))).toBe(REFUSED);
      expect(await codeOf(asWorker(() => deleteTemplate(id, 1)))).toBe(REFUSED);
    }
    expect(await codeOf(asWorker(() => M.createAgentTickerTemplate({}, { agentRef: generateId(), input: { name: 'x', cadenceSeconds: 600 } }, ctx)))).toBe(REFUSED);
  });

  it('the same manager without a worker session still creates, updates and deletes (S1)', async () => {
    const t = await createTemplate('base');
    expect((await updateTemplate(t.id, 1)).revision).toBe(2);
    expect(await deleteTemplate(t.id, 2)).toBe(true);
  });

  it('viewerMayEditTickerTemplates is false under a worker session and true without one', async () => {
    const agent = await db.agent.findUniqueOrThrow({ where: { id: agentId } });
    expect(await asWorker(() => F.viewerMayEditTickerTemplates(agent, {}, ctx))).toBe(false);
    expect(await F.viewerMayEditTickerTemplates(agent, {}, ctx)).toBe(true);
  });
});

describe('#3030 Agent model groups under a worker session', () => {
  it('setAgentModelGroup is refused for a new and an existing name and writes nothing', async () => {
    expect(await codeOf(asWorker(() => setGroup('large', ['claude-opus-*'])))).toBe(REFUSED);
    expect(await groups()).toEqual([]);
    await setGroup('large', ['claude-opus-*']);
    const before = await groups();
    expect(await codeOf(asWorker(() => setGroup('large', ['gpt-5*'])))).toBe(REFUSED);
    expect(await groups()).toEqual(before);
  });

  it('deleteAgentModelGroup is refused and writes nothing; a missing name gets the same answer', async () => {
    await setGroup('large', ['claude-opus-*']);
    const before = await groups();
    expect(await codeOf(asWorker(() => deleteGroup('large')))).toBe(REFUSED);
    expect(await groups()).toEqual(before);
    expect(await codeOf(asWorker(() => deleteGroup('absent')))).toBe(REFUSED);
  });

  it('the answer does not depend on the target Agent: a missing Agent gets the same refusal', async () => {
    const missing = generateId();
    expect(await codeOf(asWorker(() => M.setAgentModelGroup({}, { agentRef: missing, name: 'large', patterns: ['x*'] }, ctx)))).toBe(REFUSED);
    expect(await codeOf(asWorker(() => M.deleteAgentModelGroup({}, { agentRef: missing, name: 'large' }, ctx)))).toBe(REFUSED);
  });

  it('the same manager without a worker session still sets and deletes', async () => {
    expect((await setGroup('large', ['claude-opus-*'])).name).toBe('large');
    expect(await deleteGroup('large')).toBe(true);
    expect(await groups()).toEqual([]);
  });
});

/**
 * LOCAL P2-2 (Beckett): the worker refusal is decided INSIDE the deciding transaction, after the person gate's
 * re-check, not before it. A holder demoted while the bound worker's write waits on the authority anchors gets the
 * person gate's FORBIDDEN, judged against the state the transaction commits on; a guard moved outside the
 * transaction answers the worker refusal first and turns these red.
 */
describe('#3030 the decision is inside the transaction: a queued holder demotion', () => {
  async function demoteWhileWaiting(write: () => Promise<unknown>): Promise<string> {
    let release!: () => void;
    const done = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const ready = new Promise<void>((r) => { locked = r; });
    const holder = db.$transaction(async (tx) => {
      // What a revoker does: the org anchor exclusive first, then the change.
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: orgId }], 'exclusive');
      await tx.orgMember.updateMany({ where: { organizationId: orgId, userId: ctx.userId! }, data: { role: 'CONTRIBUTOR' } });
      locked();
      await done;
    }, { timeout: 30_000 });
    await Promise.race([ready, holder]);
    const writing = codeOf(asWorker(write));
    // A write that answers without queueing on the anchor (a guard outside the transaction) wins the race and fails on
    // its code, not on the barrier's timeout.
    const barrier = waitForLockWaitersOfType(db as any, 'advisory');
    barrier.catch(() => {});
    try {
      await Promise.race([barrier, writing]);
    } finally {
      // Release the holder whatever the barrier did, and settle both sides, so a failed wait leaves nothing queued.
      release();
      await Promise.allSettled([holder, writing]);
    }
    await holder;
    return writing;
  }

  it('template create answers FORBIDDEN and writes nothing', async () => {
    expect(await demoteWhileWaiting(() => createTemplate('late'))).toBe('FORBIDDEN');
    expect(await templates()).toEqual([]);
  });

  it('template update answers FORBIDDEN and writes nothing', async () => {
    const t = await createTemplate('base');
    const before = await templates();
    expect(await demoteWhileWaiting(() => updateTemplate(t.id, 1))).toBe('FORBIDDEN');
    expect(await templates()).toEqual(before);
  });

  it('template delete answers FORBIDDEN and writes nothing', async () => {
    const t = await createTemplate('base');
    const before = await templates();
    expect(await demoteWhileWaiting(() => deleteTemplate(t.id, 1))).toBe('FORBIDDEN');
    expect(await templates()).toEqual(before);
  });

  it('setAgentModelGroup answers FORBIDDEN and writes nothing', async () => {
    expect(await demoteWhileWaiting(() => setGroup('large', ['claude-opus-*']))).toBe('FORBIDDEN');
    expect(await groups()).toEqual([]);
  });

  it('deleteAgentModelGroup answers FORBIDDEN and writes nothing', async () => {
    await setGroup('large', ['claude-opus-*']);
    const before = await groups();
    expect(await demoteWhileWaiting(() => deleteGroup('large'))).toBe('FORBIDDEN');
    expect(await groups()).toEqual(before);
  });
});

/**
 * BLIND P2 on 64fb5490 (Greta): what the answer reveals is bounded by the holder's READ access. A target on an Agent
 * the holder cannot read answers like an absent one (the worker refusal), so FORBIDDEN is only ever seen on a target
 * the same worker can already read. Outside a worker session the person gets the same readable/absent split, which
 * this PR does not change.
 */
describe('#3030 what a refusal reveals is bounded by the holder read access', () => {
  it('an unreadable Agent template answers exactly like an absent one under a worker session', async () => {
    const other = await db.organization.create({ data: { id: generateId(), name: 'Foreign3030', urn: 'foreign3030.example' } });
    const otherAdmin = await db.user.create({ data: { id: generateId(), githubId: 303002, githubUsername: 'ws3030-foreign', roles: [] } });
    await db.orgMember.create({ data: { organizationId: other.id, userId: otherAdmin.id, role: 'ADMIN' } });
    const otherCtx: Context = { db, userId: otherAdmin.id, roles: ['READER'] };
    const foreignAgent = (await M.createAgent({}, { orgRef: other.id, name: 'Foreign role' }, otherCtx)).id;
    const foreign = await M.createAgentTickerTemplate({}, { agentRef: foreignAgent, input: { name: 'f', cadenceSeconds: 600 } }, otherCtx);

    expect(await codeOf(asWorker(() => updateTemplate(foreign.id, 1)))).toBe(REFUSED);
    expect(await codeOf(asWorker(() => deleteTemplate(foreign.id, 1)))).toBe(REFUSED);
    expect(await codeOf(asWorker(() => updateTemplate(generateId(), 1)))).toBe(REFUSED);
    // The person baseline: unreadable and absent are both not-found.
    expect(await codeOf(updateTemplate(foreign.id, 1))).toBe('TICKER_TEMPLATE_NOT_FOUND');
    expect(await codeOf(updateTemplate(generateId(), 1))).toBe('TICKER_TEMPLATE_NOT_FOUND');
  });

  it('a reader-not-manager holder sees FORBIDDEN on a readable template, as the same person does without a session', async () => {
    const t = await createTemplate('base');
    const reader = await db.user.create({ data: { id: generateId(), githubId: 303003, githubUsername: 'ws3030-reader', roles: [] } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: reader.id, role: 'CONTRIBUTOR' } });
    ctx = { db, userId: reader.id, roles: ['READER'] };
    const before = await templates();

    expect(await codeOf(asWorker(() => updateTemplate(t.id, 1)))).toBe('FORBIDDEN');
    expect(await codeOf(updateTemplate(t.id, 1))).toBe('FORBIDDEN');
    // The worker can read the very template the FORBIDDEN is about: the answer adds nothing to its read access.
    const listed: Array<{ id: string }> = await asWorker(() => (resolvers.Query as any).agentTickerTemplates({}, { agentRef: agentId }, ctx));
    expect(listed.map((x: { id: string }) => x.id)).toEqual([t.id]);
    expect(await templates()).toEqual(before);
  });
});
