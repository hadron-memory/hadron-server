/**
 * #5532 (Part D of #5531) — a worker's own open session after a context reset: the boot prompt a bind would serve now
 * (1a, records nothing) and a checkpoint handed over once (2). Pins per the gate (Xanthos CHECKED, Victor's FIT):
 * the read writes no row; refusals are today's (another worker's session, an ended one, an unbound caller), with no
 * detail; register-then-take twice; two takes at once; register null clears; a host-key read never takes; the node is
 * untouched; a node outside the worker's own memory is refused.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../../platform/test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { takePendingSessionCheckpoint, writeSessionCheckpointRegistration } from './resolvers.sessionRecovery5532.js';
import { waitForLockWaitersBlockedBy } from '../../../../../shared/test/lockWait.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function envelope(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(GraphQLError);
    const g = e as GraphQLError;
    return JSON.stringify({ message: g.message, extensions: g.extensions });
  }
  throw new Error('expected a refusal');
}

let app: { id: string; urn: string };
let holder: string;
let other: string;
let ada: string;
let bea: string;
let adaMemory: string;
let sess: string;

const start = (userId: string, workerRef: string) =>
  M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id, workerRef, plan: 'work' } }, ctx(userId));
const register = (userId: string | undefined, sessionId: string, checkpointNodeId: string | null) =>
  M.registerSessionCheckpoint({}, { sessionId, checkpointNodeId }, ctx(userId));
const take = (userId: string | undefined, sessionId: string) => M.takeSessionCheckpoint({}, { sessionId }, ctx(userId));
const bootPrompt = (userId: string | undefined, sessionId: string) => Q.sessionBootPrompt({}, { sessionId }, ctx(userId));

async function note(loc: string, memoryId = adaMemory) {
  return db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content: 'checkpoint text' } });
}

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const u = (k: number, name: string) =>
    db.user.create({ data: { githubId: k * 1_000_000 + n, githubUsername: `s32-${name}-${n}`, roles: ['READER'] }, select: { id: true } }).then((r) => r.id);
  const admin = await u(91, 'admin');
  holder = await u(92, 'holder');
  other = await u(93, 'other');
  const org = await db.organization.create({ data: { name: 'Tenant', urn: `s32-${n}.example` }, select: { id: true, urn: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin, role: 'ADMIN' } });
  const agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, ctx(admin))).id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  await db.appMember.create({ data: { appId: app.id, userId: holder, role: 'member' } });
  await db.appMember.create({ data: { appId: app.id, userId: other, role: 'member' } });
  const mem = (name: string) =>
    db.memory.create({ data: { id: generateId(), organizationId: org.id, appId: app.id, urn: `${org.urn}:team:${name}`, name, class: 'knowledge' }, select: { id: true } }).then((r) => r.id);
  adaMemory = await mem('ada');
  const w = (name: string, memoryId: string | null) =>
    db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), memoryId }, select: { id: true } }).then((r) => r.id);
  ada = await w('Ada', adaMemory);
  bea = await w('Bea', await mem('bea'));
  await serveEveryAgent(db);
  sess = (await start(holder, ada)).id;
});

describe('1a: sessionBootPrompt', () => {
  it('returns what a bind would serve now, and writes no served-prompt record', async () => {
    const before = await db.servedPrompt.count();
    const out = await bootPrompt(holder, sess);
    expect(out.refusal).toBeNull();
    expect(out.served).toMatchObject({ pointerLevel: 'AGENT' });
    expect(await db.servedPrompt.count()).toBe(before);
    expect(await db.session.count()).toBe(1);
  });

  it('carries the bind\'s typed refusal when nothing can be served, never a fallback', async () => {
    await db.agent.updateMany({ data: { bootPromptNodeId: null, bootPromptUrn: null } });
    expect(await bootPrompt(holder, sess)).toMatchObject({ served: null, refusal: 'BOOT_PROMPT_NOT_SET' });
  });

  it('refuses another user\'s session as an absent one (no pointer detail), an ended one, a no-worker one, and an unbound caller', async () => {
    const missing = generateId();
    expect((await envelope(bootPrompt(other, sess))).replace(sess, missing)).toBe(await envelope(bootPrompt(other, missing)));
    expect(await envelope(bootPrompt(undefined, sess))).toBe(await envelope(bootPrompt(undefined, missing)));
    const plain = await M.startSession({}, { input: { id: generateId(), tool: 'vitest', appRef: app.id } }, ctx(holder));
    expect(await envelope(bootPrompt(holder, plain.id))).toContain('SESSION_NOT_WORKER_BOUND');
    await M.endSession({}, { id: sess }, ctx(holder));
    expect(await envelope(bootPrompt(holder, sess))).toContain('SESSION_ENDED');
  });
});

describe('2: register and take', () => {
  it('the first take returns the node URN, the second returns null; the node is untouched', async () => {
    const n = await note('checkpoints:one');
    expect(await register(holder, sess, n.id)).toBe(true);
    const first = await take(holder, sess);
    expect(first).toContain('checkpoints:one');
    expect(await take(holder, sess)).toBeNull();
    const after = await db.node.findUniqueOrThrow({ where: { id: n.id } });
    expect(after.deletedAt).toBeNull();
    expect(after.content).toBe('checkpoint text');
    expect(after.revSeq).toBe(n.revSeq);
    expect((await db.session.findUniqueOrThrow({ where: { id: sess } })).checkpointTakenAt).not.toBeNull();
  });

  it('a take with nothing registered returns null and records no hand-over', async () => {
    expect(await take(holder, sess)).toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: sess } })).checkpointTakenAt).toBeNull();
  });

  it('two takes at the same time: exactly one returns the node', async () => {
    const n = await note('checkpoints:race');
    await register(holder, sess, n.id);
    const got = await Promise.all(Array.from({ length: 6 }, () => take(holder, sess)));
    expect(got.filter((x) => x !== null)).toHaveLength(1);
  });

  it('a take that overlaps another take, observed: the first holds the row, the second waits and then finds nothing pending (#5532 sec P3-1)', async () => {
    const n = await note('checkpoints:overlap');
    await register(holder, sess, n.id);
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let firstTaken: { nodeId: string } | null = null;
    let firstPid = 0;
    let firstHas!: () => void;
    const firstHasIt = new Promise<void>((r) => { firstHas = r; });
    const first = db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid()::int AS pid`;
      firstPid = pid;
      firstTaken = await takePendingSessionCheckpoint(tx, sess, adaMemory);
      firstHas();
      await held; // commit only once the second taker is OBSERVED blocked behind this transaction
    }, { timeout: 20_000 });
    await firstHasIt;
    const second = takePendingSessionCheckpoint(db, sess, adaMemory);
    await waitForLockWaitersBlockedBy(db, firstPid);
    release();
    await first;
    expect((firstTaken as { nodeId: string } | null)?.nodeId).toBe(n.id);
    expect(await second).toBeNull();
  }, 60_000);

  it('a node that moved out of the worker\'s own working memory is not named at the take, and the take is still spent', async () => {
    const n = await note('checkpoints:moved');
    await register(holder, sess, n.id);
    const beaMemory = (await db.worker.findUniqueOrThrow({ where: { id: bea } })).memoryId!;
    await db.node.update({ where: { id: n.id }, data: { memoryId: beaMemory } });
    expect(await take(holder, sess)).toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: sess } })).pendingCheckpointNodeId).toBeNull();
  });

  it('a checkpoint node deleted after it was registered is not named at the take, and the take is still spent', async () => {
    const n = await note('checkpoints:deleted');
    await register(holder, sess, n.id);
    await db.node.update({ where: { id: n.id }, data: { deletedAt: new Date() } });
    expect(await take(holder, sess)).toBeNull();
    expect((await db.session.findUniqueOrThrow({ where: { id: sess } })).pendingCheckpointNodeId).toBeNull();
  });

  it('the guarded writes are live-only: on an ended session register changes nothing and take returns nothing (#5532 sec P3-3)', async () => {
    const n = await note('checkpoints:ended');
    await register(holder, sess, n.id);
    await M.endSession({}, { id: sess }, ctx(holder));
    expect(await writeSessionCheckpointRegistration(db, sess, null)).toBe(false);
    expect(await takePendingSessionCheckpoint(db, sess, adaMemory)).toBeNull();
    const row = await db.session.findUniqueOrThrow({ where: { id: sess } });
    expect(row.pendingCheckpointNodeId).toBe(n.id);
    expect(row.checkpointTakenAt).toBeNull();
  });

  it('a later reset that wrote no note (register null) clears an untaken earlier one: only the most recent reset counts', async () => {
    await register(holder, sess, (await note('checkpoints:old')).id);
    await register(holder, sess, null);
    expect(await take(holder, sess)).toBeNull();
  });

  it('a host-key contextReset read before the worker\'s take leaves it untaken', async () => {
    const n = await note('checkpoints:host');
    await register(holder, sess, n.id);
    const RS = (resolvers as any).ContextReset;
    // The host read path resolves the reset row's own recoveryRef; it never touches the session's pending mark.
    expect(typeof RS.checkpointNode).toBe('function');
    await RS.checkpointNode({ recoveryRegisteredAt: new Date(), recoveryRef: { checkpointNodeId: n.id, checkpointNodeUrn: 'x' } }, {}, ctx(holder));
    expect((await db.session.findUniqueOrThrow({ where: { id: sess } })).pendingCheckpointNodeId).toBe(n.id);
    expect(await take(holder, sess)).toContain('checkpoints:host');
  });

  it('refusals: another user\'s session, an ended one, an unbound caller, and a node outside the worker\'s own working memory', async () => {
    const n = await note('checkpoints:mine');
    const missing = generateId();
    expect((await envelope(register(other, sess, n.id))).replace(sess, missing)).toBe(await envelope(register(other, missing, n.id)));
    expect((await envelope(take(other, sess))).replace(sess, missing)).toBe(await envelope(take(other, missing)));
    expect(await envelope(register(undefined, sess, n.id))).toBe(await envelope(register(undefined, missing, n.id)));
    const beaMemory = (await db.worker.findUniqueOrThrow({ where: { id: bea } })).memoryId!;
    const foreign = await note('checkpoints:foreign', beaMemory);
    expect(await envelope(register(holder, sess, foreign.id))).toContain('own working memory');
    expect(await envelope(register(holder, sess, generateId()))).toContain('own working memory');
    expect((await db.session.findUniqueOrThrow({ where: { id: sess } })).pendingCheckpointNodeId).toBeNull();
    await register(holder, sess, n.id);
    await M.endSession({}, { id: sess }, ctx(holder));
    expect(await envelope(take(holder, sess))).toContain('SESSION_ENDED');
    expect(await envelope(register(holder, sess, null))).toContain('SESSION_ENDED');
  });
});
