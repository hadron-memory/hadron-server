/**
 * #3950 (cor:api:050:01, :050:02; cor:urn:010:01) — `globalSearch` agentTask hits carry the SERVED task URN and match it.
 *  1. `urn` on a task hit is the URN `AgentTask.urn` serves (one emission: `agentTaskUrn` over the App's current urn).
 *  2. URN matching is case-insensitive, separator-agnostic SUBSTRING against that served URN (not exact), with an
 *     `hrn:`/`urn:` scheme prefix on the query ignored; a partial URN may cross the App/handle boundary.
 *  3. The URN sniff serves tasks: `hrn:agenttask:…:AT0.N` (and the served lower-case `…:at0.n`) sniffs as a URN and finds the
 *     task; `AT0.N` stays free text (name + urn), unchanged.
 *  4. The #3945 gate is inherited through URN input: an unreadable task's exact URN is indistinguishable from a nonexistent
 *     one in hits and `total`, and no userless caller gets a task hit. MCP `hadron_search` still returns no task.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { taskSearchLimits } from '../../../../platform/lib/global-search/entities.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
// A fault inside the task URN compose (only a compose refusal may read as null, #2975), switchable per test.
const composeFault = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock('../../../../../shared/lib/urn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../../shared/lib/urn.js')>();
  return {
    ...actual,
    composeAgentTaskUrnV2: (...args: Parameters<typeof actual.composeAgentTaskUrnV2>) => {
      if (composeFault.error) throw composeFault.error;
      return actual.composeAgentTaskUrnV2(...args);
    },
  };
});

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const T = resolvers.AgentTask as any;

type Task = { id: string; handle: string; appId: string };
let orgId: string;
let participant: { id: string };
let orgAdmin: { id: string };
let orgOnly: { id: string };
let stranger: { id: string };
let appX: { id: string; urn: string };
let appY: { id: string; urn: string };
let keyX: { id: string };
let taskX: Task;
let taskY: Task;

const userCtx = (u: { id: string }): Context => ({ db, userId: u.id, roles: ['READER'] });
const search = (ctx: Context, query: string, extra: Record<string, unknown> = {}) =>
  Q.globalSearch({}, { query, entityTypes: ['agentTask'], ...extra }, ctx);
const mkTask = async (u: { id: string }, appRef: string, title: string) =>
  (await M.createAgentTask({}, { input: { appRef, title } }, userCtx(u))) as Task;
const ids = (r: { hits: Array<{ id: string }> }) => r.hits.map((h) => h.id);
/** The URN `AgentTask.urn` serves for this task, read through the field resolver itself. */
const served = async (t: Task, ctx: Context): Promise<string> => {
  const row = await db.agentTask.findUniqueOrThrow({ where: { id: t.id } });
  const urn = await T.urn(row, {}, ctx);
  expect(urn).toMatch(/^hrn:agenttask:/);
  return urn as string;
};

beforeEach(async () => {
  await cleanDb(db);
  const sfx = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  const org = await db.organization.create({ data: { id: generateId(), name: 'u-org', urn: `u-org-${sfx}.com` } });
  orgId = org.id;
  const mkUser = (n: number, tag: string) =>
    db.user.create({ data: { id: generateId(), githubId: 99_500 + n, githubUsername: `${tag}3950-${sfx}`, roles: ['READER'] }, select: { id: true } });
  participant = await mkUser(1, 'part');
  orgOnly = await mkUser(2, 'orgonly');
  stranger = await mkUser(3, 'stranger');
  orgAdmin = await mkUser(4, 'admin');
  const yOwner = await mkUser(5, 'yowner');
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: participant.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: orgOnly.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: orgAdmin.id, role: 'ADMIN' } });
  appX = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'X', urn: `${org.urn}:xapp` } });
  appY = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Y', urn: `${org.urn}:yapp` } });
  await db.appMember.create({ data: { appId: appX.id, userId: participant.id, role: 'member' } });
  await db.appMember.create({ data: { appId: appY.id, userId: yOwner.id, role: 'member' } });
  keyX = await db.appKey.create({ data: { id: generateId(), appId: appX.id, keyHash: `h-${generateId()}`, keyPreview: 'abcd' }, select: { id: true } });
  taskX = { ...(await mkTask(participant, appX.id, 'Rotate the zebra keys')), appId: appX.id };
  taskY = { ...(await mkTask(yOwner, appY.id, 'Zebra audit on Y')), appId: appY.id };
});

describe('#3950 item 1: urn on a task hit is the served task URN', () => {
  it('equals AgentTask.urn (handle in lower case), on a title match and on a handle match', async () => {
    const c = userCtx(participant);
    const want = await served(taskX, c);
    expect(want.endsWith(`:${taskX.handle.toLowerCase()}`)).toBe(true);
    for (const q of ['zebra keys', taskX.handle]) {
      const h = (await search(c, q)).hits.find((x: any) => x.id === taskX.id);
      expect(h, q).toBeTruthy();
      expect(h.urn, q).toBe(want);
    }
  });
});

describe('#3950 items 2 and 3: the URN finds the task', () => {
  it('the full served URN, and the same URN with an upper-case handle, sniff as a URN and match on urn', async () => {
    const c = userCtx(participant);
    const want = await served(taskX, c);
    const upper = want.slice(0, want.lastIndexOf(':') + 1) + taskX.handle;
    expect(upper).not.toBe(want);
    for (const q of [want, upper, want.toUpperCase()]) {
      const r = await search(c, q);
      expect(ids(r), q).toEqual([taskX.id]);
      expect(r.total, q).toBe(1);
      expect(r.hits[0].matchedField, q).toBe('urn');
      expect(r.hits[0].urn, q).toBe(want);
    }
  });

  it('separator-agnostic and scheme-agnostic: a urn: scheme, :: separators and the bare <root>:<slug>:<handle> all match', async () => {
    const c = userCtx(participant);
    const want = await served(taskX, c);
    const bare = want.slice('hrn:agenttask:'.length);
    for (const q of [`urn:agenttask:${bare}`, `hrn:agenttask:${bare.split(':').join('::')}`, bare, bare.split(':').join('::')]) {
      const r = await search(c, q);
      expect(ids(r), q).toEqual([taskX.id]);
      expect(r.hits[0].matchedField, q).toBe('urn');
    }
  });

  it('substring, not exact: a partial URN across the App/handle boundary, an App prefix, and a handle prefix all match', async () => {
    const c = userCtx(participant);
    const h = taskX.handle.toLowerCase();
    for (const q of [`xapp:${h}`, `xapp:${taskX.handle}`, `${appX.urn}:`, `${appX.urn}:at`, `xapp:at0`, `hrn:agenttask:${appX.urn}`]) {
      const r = await search(c, q);
      expect(ids(r), q).toContain(taskX.id);
      expect(r.hits.find((x: any) => x.id === taskX.id).matchedField, q).toBe('urn');
    }
  });

  it('the App part is anchored: the same handle in another readable App is not matched by <slug>:<handle>', async () => {
    const c = userCtx(orgAdmin); // reads both Apps
    expect(taskY.handle).toBe(taskX.handle); // per-App numbering: the same handle in both Apps
    const r = await search(c, `xapp:${taskX.handle}`);
    expect(ids(r)).toEqual([taskX.id]);
    const r2 = await search(c, `yapp:${taskY.handle}`);
    expect(ids(r2)).toEqual([taskY.id]);
  });

  it('free text AT0.N still matches on name (handle), unchanged, and ranks the exact handle first', async () => {
    const r = await search(userCtx(participant), taskX.handle);
    expect(r.hits[0].id).toBe(taskX.id);
    expect(r.hits[0].matchedField).toBe('name');
  });

  it('explicit fields: [urn] matches the served URN, and [name] does not match a URN-only query', async () => {
    const c = userCtx(participant);
    const want = await served(taskX, c);
    expect(ids(await search(c, want, { fields: ['urn'] }))).toEqual([taskX.id]);
    expect(ids(await search(c, `xapp:${taskX.handle}`, { fields: ['name'] }))).toEqual([]);
  });

  it('a nonexistent handle under a real App finds nothing', async () => {
    const r = await search(userCtx(participant), `hrn:agenttask:${appX.urn}:at0.999999`);
    expect(r.hits).toEqual([]);
    expect(r.total).toBe(0);
  });
});

describe('#3950 item 4: the #3945 gate holds through URN input', () => {
  it('an unreadable task\'s exact URN looks the same as a nonexistent one in hits and total, for every unauthorized caller', async () => {
    const urnY = await served(taskY, userCtx(orgAdmin));
    const nowhere = `hrn:agenttask:${appY.urn}:at0.999999`;
    for (const u of [participant, orgOnly, stranger]) {
      const a = await search(userCtx(u), urnY);
      const b = await search(userCtx(u), nowhere);
      expect(a.hits).toEqual([]);
      expect(a.total).toBe(0);
      expect(a.total).toBe(b.total);
      expect(a.hits).toEqual(b.hits);
    }
  });

  it('a userless caller gets no task hit by URN: the App\'s own key and a run', async () => {
    const urnX = await served(taskX, userCtx(participant));
    const keyCtx: Context = { db, appId: appX.id, appKeyId: keyX.id, roles: [] };
    const runCtx: Context = { db, appId: appX.id, organizationId: orgId, clientId: 'run:r1', roles: [] };
    for (const c of [keyCtx, runCtx]) {
      const r = await search(c, urnX);
      expect(r.hits).toEqual([]);
      expect(r.total).toBe(0);
    }
  });

  it('a worker bound to Y, held by an org admin who reads X as a person, does not find X\'s task by its exact URN', async () => {
    const agent = await M.createAgent({}, { orgRef: orgId, name: 'Role 3950' }, userCtx(orgAdmin));
    const wy = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: appY.id, agentId: agent.id, name: 'Wy', slug: 'wy3950' }, select: { id: true } });
    const urnX = await served(taskX, userCtx(orgAdmin));
    expect(ids(await search(userCtx(orgAdmin), urnX))).toEqual([taskX.id]); // control: the person reads X
    const asY = await runAsActor({ workerId: wy.id, agentId: agent.id }, () => search(userCtx(orgAdmin), urnX));
    expect(asY.hits).toEqual([]);
    expect(asY.total).toBe(0);
    // A worker bound to X itself: found while live, nothing once retired (the scope still names X; the gate refuses).
    const wx = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId: appX.id, agentId: agent.id, name: 'Wx', slug: 'wx3950' }, select: { id: true } });
    const asX = () => runAsActor({ workerId: wx.id, agentId: agent.id }, () => search(userCtx(participant), urnX));
    expect(ids(await asX())).toEqual([taskX.id]);
    await db.worker.update({ where: { id: wx.id }, data: { retiredAt: new Date() } });
    const gone = await asX();
    expect(gone.hits).toEqual([]);
    expect(gone.total).toBe(0);
  });

  it('MCP hadron_search returns no task for the full URN, though GraphQL does for the same caller', async () => {
    const urnX = await served(taskX, userCtx(participant));
    expect(ids(await Q.globalSearch({}, { query: urnX }, userCtx(participant)))).toContain(taskX.id);
    const text = await createTestableMcpServer({ userId: participant.id, roles: ['READER'] }).callToolText('hadron_search', { query: urnX });
    expect(text).not.toContain('[agentTask]');
    expect(text).not.toContain('Rotate the zebra keys');
  });
});

describe('#3950: an App whose urn cannot compose the task URN', () => {
  it('a legacy :: App urn serves urn null on the hit and is never matched by a URN query', async () => {
    const legacy = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'L', urn: `legacy-${generateId()}.com::lapp` } });
    await db.appMember.create({ data: { appId: legacy.id, userId: participant.id, role: 'member' } });
    const t = await mkTask(participant, legacy.id, 'legacy zebra');
    const byTitle = (await search(userCtx(participant), 'legacy zebra')).hits.find((h: any) => h.id === t.id);
    expect(byTitle).toBeTruthy();
    expect(byTitle.urn).toBeNull();
    const r = await search(userCtx(participant), `lapp:${t.handle}`);
    expect(ids(r)).not.toContain(t.id);
  });
});

describe('#3950: a fault while composing the served URN', () => {
  afterEach(() => { composeFault.error = null; });
  it('propagates from the search instead of dropping the hit or reading as a null urn', async () => {
    const c = userCtx(participant);
    expect(ids(await search(c, 'zebra keys'))).toEqual([taskX.id]); // positive control: the real compose
    composeFault.error = new Error('3950 compose fault');
    await expect(search(c, 'zebra keys')).rejects.toThrow('3950 compose fault');
  });
});

describe('#3950: matches on the App urn alone never crowd out a direct hit (candidate budget)', () => {
  it('more than the per-entity cap of tasks in an App whose urn holds the term do not starve a title match elsewhere', async () => {
    const c = userCtx(orgAdmin);
    const crowd = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'C', urn: `${(await db.organization.findUniqueOrThrow({ where: { id: orgId } })).urn}:capneedle` } });
    await db.agentTask.createMany({
      data: Array.from({ length: 210 }, (_, i) => ({ id: generateId(), appId: crowd.id, title: `filler ${i}`, ownerUserId: orgAdmin.id })) as any,
    });
    const target = await mkTask(orgAdmin, appX.id, 'the capneedle title');
    const r = await search(c, 'capneedle', { limit: 200 });
    expect(ids(r)).toContain(target.id);
  });

  it('the App part anchors the boundary pre-filter: another readable App\'s handles cannot fill the budget first', async () => {
    const c = userCtx(orgAdmin);
    const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
    const other = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'O', urn: `${org.urn}:other` } });
    // Lower task ids than taskX, so an unanchored `handle startsWith 'at'` fetch (ordered by id) is all theirs.
    await db.agentTask.createMany({
      data: Array.from({ length: 210 }, (_, i) => ({ id: `00000000${String(i).padStart(4, '0')}${generateId()}`.slice(0, 32), appId: other.id, title: `filler ${i}`, ownerUserId: orgAdmin.id })) as any,
    });
    const r = await search(c, 'xapp:at', { limit: 200 });
    // App X's tasks only (taskX and X's implicit AT0 project), none of the other App's fillers.
    expect(ids(r)).toContain(taskX.id);
    expect(r.hits.every((h: any) => h.urn.includes(':xapp:'))).toBe(true);
  });

  it('with only [name] searched, Apps matching on urn alone take no admitted-App slot from a name match', async () => {
    const saved = { ...taskSearchLimits };
    Object.assign(taskSearchLimits, { page: 1, admittedApps: 1, maxScanned: 4 });
    try {
      const org = await db.organization.findUniqueOrThrow({ where: { id: orgId } });
      // Sorts before X in the walk; its urn holds the term, none of its titles or handles do.
      const early = await db.app.create({ data: { id: `00000000${generateId()}`.slice(0, 32), organizationId: orgId, name: 'E', urn: `${org.urn}:zebrakeys` } });
      await mkTask(orgAdmin, early.id, 'unrelated');
      const r = await search(userCtx(orgAdmin), 'zebrakeys', { fields: ['name'] });
      expect(ids(r)).toEqual([]);
      const r2 = await search(userCtx(orgAdmin), 'zebra', { fields: ['name'] });
      expect(ids(r2)).toContain(taskX.id);
    } finally {
      Object.assign(taskSearchLimits, saved);
    }
  });
});
