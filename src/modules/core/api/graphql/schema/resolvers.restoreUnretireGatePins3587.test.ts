/**
 * #3587 — the gate's pins that #4750 (which built the rule) left open, all against real Postgres:
 * - P8 concealment: an Agent-readable, non-ADMIN caller gets today's Forbidden, byte-identical, with no code and no locs;
 * - D2 scope: standalone `createRevision` reads its snapshot OUTSIDE its transaction (observe-only, through the pool);
 * - the union lock set: the restore's first `acquireLockSet` holds `revisions` plus every snapshot ancestor
 *   (observe-only spy on the real function);
 * - D5: a competing insert of loc `revisions` that takes no `revisions` key, held open on a second connection, makes
 *   the parent ensure wait and then do nothing: no 25P02, the restore and a standalone save both succeed;
 * - scope: the #1591 guards stay disabled, and `restoreNode` / `restoreNodeRevision` stay outside the rule (ruling
 *   0220 names only the snapshot restore; cor:spc:010:02's stated limit).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Observe-only: the real functions run. `lockSetCalls` records each acquireLockSet call's keys; `lockOrder` records,
// in call order, every loc-key helper the resolver imports, so "nothing took a loc key before the union" is checkable.
const lockSetCalls = vi.hoisted(() => [] as Array<Array<{ memoryId: string; loc: string }>>);
const lockOrder = vi.hoisted(() => [] as string[]);
vi.mock('../../../lib/nodeSubtreeLock.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../lib/nodeSubtreeLock.js')>();
  const watch = <F extends (...a: any[]) => any>(name: string, fn: F) =>
    ((...a: Parameters<F>) => { lockOrder.push(name); return fn(...a); }) as F;
  return {
    ...real,
    acquireLockSet: async (tx: Parameters<typeof real.acquireLockSet>[0], keys: Parameters<typeof real.acquireLockSet>[1]) => {
      lockOrder.push('acquireLockSet');
      lockSetCalls.push(keys.map((k) => ({ memoryId: k.memoryId, loc: k.loc })));
      return real.acquireLockSet(tx, keys);
    },
    lockAncestorsForCreate: watch('lockAncestorsForCreate', real.lockAncestorsForCreate),
    lockAncestorsForCreateMany: watch('lockAncestorsForCreateMany', real.lockAncestorsForCreateMany),
    lockNodeForDelete: watch('lockNodeForDelete', real.lockNodeForDelete),
    lockPathForCreateUnder: watch('lockPathForCreateUnder', real.lockPathForCreateUnder),
  };
});

import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { isMintedSpecPermanenceEnforced } from '../../../../specs/lib/mintedSpecPermanence.js';
import { setRestorePauseBeforeRetirementCheckForTests } from '../../../../platform/api/graphql/schema/resolvers.mutation.session.js';
import { ancestorLocs } from '../../../lib/nodeSubtreeLock.js';

const M = resolvers.Mutation as any;
let ctx: Context;
let orgId: string;
let agentId: string;
let memoryId: string;

const MINT = new Date('2026-01-01T00:00:00Z');
const mintedFields = { mintedAt: MINT, mintedByInfo: 'backfill' };
const mk = (loc: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType: 'system', content: `c ${loc}`, tags: [], ...extra } as any });
const rowOf = (loc: string) => db.node.findFirstOrThrow({ where: { memoryId, loc } });
const revCount = () => db.node.count({ where: { memoryId, loc: { startsWith: 'revisions:rev-' } } });
const save = async (c: Context = ctx) => (await M.createRevision({}, { agentRef: agentId, description: 'pre' }, c)).revisionLoc as string;
const restore = (revisionLoc: string, c: Context = ctx) => M.restoreRevision({}, { agentRef: agentId, revisionLoc }, c);
const retire = (loc: string) => db.node.updateMany({ where: { memoryId, loc }, data: { tags: ['superseded'] } });
async function refusal(p: Promise<unknown>) {
  try { await p; } catch (e: any) { return e; }
  throw new Error('expected a refusal');
}
async function waitFor(pred: () => Promise<boolean>, what: string) {
  const end = Date.now() + 8_000;
  while (Date.now() < end) { if (await pred()) return; await new Promise((r) => setTimeout(r, 20)); }
  throw new Error(`timed out waiting for ${what}`);
}

beforeEach(async () => {
  await cleanDb(db);
  lockSetCalls.length = 0;
  lockOrder.length = 0;
  const org = await db.organization.create({ data: { name: 'Unretire pins', urn: 'unretire-pins-3587.example' } });
  orgId = org.id;
  const user = await db.user.create({ data: { githubId: 3587101, githubUsername: 'unretire-pins-admin', roles: ['ADMIN'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  ctx = { db, userId: user.id, roles: ['ADMIN'] };
  // ORGANIZATION visibility, so an org READER can read the Agent but is not its ADMIN (P8).
  const agent = await M.createAgent({}, { orgRef: org.id, name: 'Unretire pins', visibility: 'ORGANIZATION' }, ctx);
  agentId = agent.id;
  memoryId = agent.systemMemoryId!;
});

describe('#3587 P8 — concealment for a readable, non-ADMIN caller', () => {
  it('an un-retiring snapshot and a harmless one get the SAME Forbidden, with no code of the rule and no locs', async () => {
    const reader = await db.user.create({ data: { githubId: 3587102, githubUsername: 'unretire-pins-reader', roles: [] } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: reader.id, role: 'READER' } });
    const rctx: Context = { db, userId: reader.id, roles: [] };
    // Precondition: the reader passes the Agent read gate (it is not refused as absent).
    expect((await (resolvers.Query as any).agent({}, { ref: agentId }, rctx))?.id).toBe(agentId);

    await mk('specs:z', mintedFields);
    await mk('notes:plain');
    const rev = await save();
    // Harmless first: nothing in the snapshot would un-retire anything.
    const harmless = await refusal(restore(rev, rctx));
    await retire('specs:z');
    const unretiring = await refusal(restore(rev, rctx));

    expect(unretiring.extensions?.code).toBe('FORBIDDEN');
    expect(unretiring.extensions?.locs).toBeUndefined();
    expect(unretiring.message).not.toContain('specs:z');
    // Byte-identical to the refusal of a snapshot the rule has nothing to say about.
    expect(JSON.stringify({ m: unretiring.message, x: unretiring.extensions })).toBe(JSON.stringify({ m: harmless.message, x: harmless.extensions }));
    expect((await rowOf('specs:z')).tags).toEqual(['superseded']);
  });
});

describe('#3587 P2s — a retirement that lands after the auto-save and before the check (leaf, seam-driven)', () => {
  // Proofs inside the restore, not endpoint proofs: the pause is a test-only seam in restoreRevision between the
  // auto-save write and the row-locked check. The endpoint races are P2b and P3b in resolvers.restoreUnretire3587.test.ts.
  afterEach(() => { setRestorePauseBeforeRetirementCheckForTests(null); });

  it('ordering: a retirement COMMITTED in that window is seen (the check reads after the auto-save), and the restore refuses with no auto-save', async () => {
    const spec = await mk('specs:l', mintedFields); // a leaf: no snapshot loc lies under it, so A never holds key(specs:l)
    await mk('notes:other');
    const rev = await save();
    const revs = await revCount();
    let reached!: () => void;
    const atPause = new Promise<void>((r) => { reached = r; });
    let release!: () => void;
    const resume = new Promise<void>((r) => { release = r; });
    setRestorePauseBeforeRetirementCheckForTests(async () => { reached(); await resume; });
    const a = restore(rev).then(() => null, (e: any) => e);
    let bCommitted = false;
    try {
      await atPause;
      // B: a real retirement through updateNode, which commits while A is paused (A holds no key or row it needs).
      // Bounded: if A already holds specs:l's row at the pause (the check ran early), B waits on A, and this fails
      // fast instead of deadlocking until the test timeout; the finally drains both.
      const b = M.updateNode({}, { input: { ref: spec.id, tags: ['superseded'] } }, ctx).then(() => { bCommitted = true; });
      await Promise.race([b, new Promise((r) => setTimeout(r, 5_000))]);
      expect(bCommitted, 'the retirement committed while the restore was paused (A held no lock it needs)').toBe(true);
      // Observed before A resumes: a fresh read sees the committed tag.
      expect((await db.node.findUniqueOrThrow({ where: { id: spec.id } })).tags).toEqual(['superseded']);
    } finally {
      release();
    }
    const e = await a;
    expect(e?.extensions?.code).toBe('RESTORE_WOULD_UNRETIRE_SPEC');
    expect(e?.extensions?.locs).toEqual(['specs:l']);
    expect(await revCount()).toBe(revs);
    expect((await rowOf('specs:l')).tags).toEqual(['superseded']);
  }, 30_000);

  it('row lock: a retirement HELD OPEN in that window makes the check wait for it, then refuse (a non-locking read would see the old tags and restore)', async () => {
    const spec = await mk('specs:w', mintedFields);
    await mk('notes:other');
    const rev = await save();
    const revs = await revCount();
    let reached!: () => void;
    const atPause = new Promise<void>((r) => { reached = r; });
    let resumeA!: () => void;
    const resume = new Promise<void>((r) => { resumeA = r; });
    setRestorePauseBeforeRetirementCheckForTests(async () => { reached(); await resume; });
    const a = restore(rev).then(() => null, (e: any) => e);
    let releaseB!: () => void;
    const hold = new Promise<void>((r) => { releaseB = r; });
    let bPid = 0;
    let b: Promise<unknown> = Promise.resolve();
    try {
      await atPause;
      // B: the retirement's row write, held open on a second connection (an UPDATE takes the row's NO KEY UPDATE lock).
      b = db.$transaction(async (tx) => {
        bPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
        await tx.$executeRaw`UPDATE nodes SET tags = ARRAY['superseded']::text[] WHERE id = ${spec.id}`;
        await hold;
      }, { timeout: 20_000 });
      await waitFor(async () => bPid > 0 && (await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_locks WHERE pid = ${bPid}::int AND locktype = 'transactionid' AND granted`)[0].n > 0n, 'B to hold its update');
      resumeA();
      // A waits on B. Without the check's row lock A would still wait, at a later locked write, but its check would
      // already have read the old tags and the restore would succeed: the refusal below is what pins the lock.
      await waitFor(async () => (await db.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_stat_activity WHERE ${bPid}::int = ANY(pg_blocking_pids(pid)) AND query ILIKE '%FOR NO KEY UPDATE%'`)[0].n > 0n,
        'the retirement check to wait on B');
    } finally {
      resumeA();
      releaseB();
      await b;
    }
    const e = await a;
    expect(e?.extensions?.code).toBe('RESTORE_WOULD_UNRETIRE_SPEC');
    expect(e?.extensions?.locs).toEqual(['specs:w']);
    expect(await revCount()).toBe(revs);
    expect((await rowOf('specs:w')).tags).toEqual(['superseded']);
  }, 30_000);
});

describe('#3587 D2 — standalone createRevision reads outside its transaction', () => {
  it('the snapshot node and edge reads go through the pool, not the transaction client', async () => {
    await mk('notes:a');
    const poolReads: string[] = [];
    // Observe-only: every call still reaches the real client; calls made on the POOL object are recorded in order,
    // with the moment `$transaction` is called, so a pool read moved inside the transaction callback is caught.
    const watched = new Proxy(db, {
      get(target, prop) {
        const v = Reflect.get(target, prop, target);
        if (prop === '$transaction' && typeof v === 'function') {
          return (...a: unknown[]) => { poolReads.push('$transaction'); return (v as (...x: unknown[]) => unknown).apply(target, a); };
        }
        if (prop !== 'node' && prop !== 'edge') return typeof v === 'function' ? v.bind(target) : v;
        return new Proxy(v as object, {
          get(m, p) {
            const fn = Reflect.get(m, p, m);
            if (p !== 'findMany' || typeof fn !== 'function') return typeof fn === 'function' ? fn.bind(m) : fn;
            return (args: unknown) => { poolReads.push(String(prop)); return (fn as (a: unknown) => unknown).call(m, args); };
          },
        });
      },
    }) as typeof db;
    await M.createRevision({}, { agentRef: agentId }, { ...ctx, db: watched });
    const txAt = poolReads.indexOf('$transaction');
    expect(txAt, 'createRevision opened a transaction on the pool client').toBeGreaterThan(-1);
    const before = poolReads.slice(0, txAt);
    expect(before, 'the snapshot node and edge reads ran before the transaction began').toEqual(expect.arrayContaining(['node', 'edge']));
    expect(poolReads.slice(txAt + 1), 'no pool node/edge read inside or after the transaction').not.toEqual(expect.arrayContaining(['node']));
    expect(poolReads.slice(txAt + 1)).not.toEqual(expect.arrayContaining(['edge']));
    expect(await revCount()).toBe(1);
  });
});

describe('#3587 — the restore takes ONE complete advisory set first', () => {
  it('its first acquireLockSet holds `revisions` and every strict ancestor of every snapshot loc', async () => {
    await mk('specs:a:b:c');
    await mk('notes:x');
    const rev = await save();
    // The snapshot is the memory's non-revision rows (createAgent seeds some, e.g. under `boot`).
    const snapLocs = (await db.node.findMany({ where: { memoryId, deletedAt: null, NOT: { loc: { startsWith: 'revisions' } } }, select: { loc: true } }))
      .map((n) => n.loc);
    const expected = new Set(['revisions', ...snapLocs.flatMap((l) => ancestorLocs(l))]);
    for (const l of ['specs', 'specs:a', 'specs:a:b', 'notes']) expect(expected.has(l)).toBe(true);
    lockSetCalls.length = 0;
    lockOrder.length = 0;
    await restore(rev);
    // Nothing before it took a loc key: the restore's first loc-key helper call is the union acquireLockSet.
    expect(lockOrder[0]).toBe('acquireLockSet');
    const first = lockSetCalls[0];
    expect(first, 'the restore called acquireLockSet').toBeDefined();
    expect(first.every((k) => k.memoryId === memoryId)).toBe(true);
    // Exactly the union: `revisions` plus every strict ancestor of every snapshot loc, nothing more.
    expect(new Set(first.map((k) => k.loc))).toEqual(expected);
  });
});

describe('#3587 D5 — a competing `revisions` insert that takes no `revisions` key', () => {
  async function competingParentInsert() {
    // The parent is absent (hard-deleted), as before any save on a fresh memory; the revision rows stay.
    await db.$executeRaw`DELETE FROM nodes WHERE memory_id = ${memoryId} AND loc = 'revisions'`;
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    let bPid = 0;
    // B: a raw insert of the parent, the way a bulk create of a root loc lands (no `revisions` path key), held open.
    const b = db.$transaction(async (tx) => {
      bPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await tx.$executeRaw`INSERT INTO nodes (id, memory_id, loc, name, node_type, updated_at)
        VALUES (${generateId()}, ${memoryId}, 'revisions', 'revisions', 'system', now())`;
      await hold;
    }, { timeout: 20_000 });
    await waitFor(async () => bPid > 0 && (await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_locks WHERE pid = ${bPid}::int AND locktype = 'transactionid' AND granted`)[0].n > 0n, 'B to hold its insert');
    const waitsOnB = () => waitFor(async () => (await db.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_locks WHERE NOT granted AND ${bPid}::int = ANY(pg_blocking_pids(pid))`)[0].n > 0n, 'the parent ensure to wait on B');
    return { b, release, waitsOnB };
  }

  it('the restore\'s parent ensure waits for B, then does nothing: the restore succeeds with one auto-save, no 25P02', async () => {
    await mk('notes:r');
    const rev = await save();
    const revs = await revCount();
    const { b, release, waitsOnB } = await competingParentInsert();
    const a = restore(rev).then(() => null, (e: any) => e);
    try { await waitsOnB(); } finally { release(); await b; }
    const e = await a;
    expect(e ? `${e.code ?? ''} ${e.message}` : null).toBeNull();
    expect(await revCount()).toBe(revs + 1);
    expect(await db.node.count({ where: { memoryId, loc: 'revisions' } })).toBe(1);
  }, 30_000);

  it('a standalone createRevision in the same position also waits, then succeeds with a distinct slot', async () => {
    await mk('notes:s');
    await save();
    const revs = await revCount();
    const { b, release, waitsOnB } = await competingParentInsert();
    const a = M.createRevision({}, { agentRef: agentId }, ctx).then(() => null, (e: any) => e);
    try { await waitsOnB(); } finally { release(); await b; }
    const e = await a;
    expect(e ? `${e.code ?? ''} ${e.message}` : null).toBeNull();
    expect(await revCount()).toBe(revs + 1);
  }, 30_000);
});

describe('#3587 scope — what the rule leaves alone', () => {
  it('the permanence guards are a separate rule, in force again since the ruling of 2026-12-06 (#6210)', () => {
    expect(isMintedSpecPermanenceEnforced()).toBe(true);
  });

  it('restoreNode revives a tombstoned minted retired spec as it is, still retired (not a door of this rule)', async () => {
    const spec = await mk('specs:t', { ...mintedFields, tags: ['superseded'], deletedAt: new Date() });
    await (resolvers.Mutation as any).restoreNode({}, { nodeRef: spec.id }, ctx);
    const row = await rowOf('specs:t');
    expect(row.deletedAt).toBeNull();
    expect(row.tags).toEqual(['superseded']);
  });

  it('restoreNodeRevision may still put back a minted spec\'s pre-retirement tags (cor:spc:010:02 stated limit, ruling 0220 Q5)', async () => {
    const spec = await mk('specs:h', mintedFields);
    await M.updateNode({}, { input: { ref: spec.id, content: 'second' } }, ctx);
    const first = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: spec.id }, orderBy: { revNo: 'asc' } });
    await M.updateNode({}, { input: { ref: spec.id, tags: ['superseded'] } }, ctx);
    expect((await rowOf('specs:h')).tags).toEqual(['superseded']);
    await M.restoreNodeRevision({}, { nodeRevRef: first.id }, ctx);
    expect((await rowOf('specs:h')).tags).not.toContain('superseded');
  });
});
