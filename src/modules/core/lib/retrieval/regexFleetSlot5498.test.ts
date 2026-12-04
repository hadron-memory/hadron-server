/**
 * #5498 (cor:api:090:01, follow-up of #5486): the one-regex-statement-in-flight cap is per caller across the FLEET,
 * not per server process. The slot is a transaction-scoped advisory lock keyed on the caller's principal (the identity
 * the 10-per-60s window counts; the client address when there is none), taken inside regexSearch's own transaction
 * before the statement and released at commit, rollback or a statement-timeout cancel.
 *
 * "Another instance" is simulated by holding the same key from a second database connection: that is exactly what a
 * second server process holding the slot looks like to this one (its in-memory set is empty).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { withRegexSearchSlot } from '../../../auth/lib/rateLimit/index.js';
import type { RateIdentity } from '../../../auth/lib/rateLimit/identity.js';
import { postgresRetrievalProvider } from './postgres.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const ring = { current: 'k1', keys: { k1: '3'.repeat(64) } };
let memoryId: string;
let userA: string; let userB: string;
const ctxOf = (userId: string): Context => ({ db, userId, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const find = (args: Record<string, unknown>, ctx: Context) => (resolvers.Query as any).findNodes(null, args, ctx);
const base = (q: string) => ({ query: q, mode: 'regex', filter: { memoryRefs: [memoryId] }, limit: 5 });

/** The fleet slot's lock key, stated independently of the implementation: class prefix + principal key, 64-bit. */
const slotKey = (principalKey: string) => `regex-search:${principalKey}`;

/** Hold `key` the way another server process would: from its own connection, in its own transaction, until released. */
async function holdElsewhere(key: string) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const isHeld = new Promise<void>((r) => { held = r; });
  const done = db.$transaction(async (tx) => {
    const [{ ok }] = await tx.$queryRaw<Array<{ ok: boolean }>>`SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS ok`;
    expect(ok).toBe(true);
    held();
    await gate;
  }, { timeout: 30_000 });
  await isHeld;
  return async () => { release(); await done; };
}

/**
 * Whether `key` is free right now, judged on its OWN connection outside the Prisma pool (takes and immediately drops it).
 * Outside the pool on purpose: advisory locks are re-entrant within a session, so a pooled connection that still holds a
 * leaked session-level lock would take it again and read "free".
 */
async function isFree(key: string): Promise<boolean> {
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [{ ok }] } = await client.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [key]);
    await client.query('ROLLBACK');
    return ok;
  } finally { await client.end(); }
}

beforeEach(async () => {
  vi.stubEnv('RATE_LIMIT_KEYRING', JSON.stringify(ring));
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Rx Fleet Org', urn: 'rx5498.example' } });
  userA = (await db.user.create({ data: { id: generateId(), handle: 'rxf-a', roles: [] } })).id;
  userB = (await db.user.create({ data: { id: generateId(), handle: 'rxf-b', roles: [] } })).id;
  for (const u of [userA, userB]) await db.orgMember.create({ data: { organizationId: org.id, userId: u, role: 'ADMIN' } });
  memoryId = (await M.createMemory(null, { orgRef: org.id, name: 'rxf' }, ctxOf(userA))).id;
  await db.node.create({ data: { id: generateId(), memoryId, loc: 'doc:1', name: 'Doc', content: 'foo bar baz' } });
});
afterEach(() => vi.unstubAllEnvs());

describe('#5498 the in-flight slot is fleet-wide', () => {
  it('a regex search is refused RATE_LIMITED (retryAfterSeconds = the statement budget) while another instance holds the caller\'s slot', async () => {
    const release = await holdElsewhere(slotKey(`USER:${userA}`));
    try {
      const err: any = await find(base('foo.*'), ctxOf(userA)).then(() => null, (e: unknown) => e);
      expect(err?.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'REGEX_SEARCH', retryAfterSeconds: 5 });
      expect(JSON.stringify(err.extensions)).not.toContain('foo');
    } finally { await release(); }
    // Freed elsewhere: the same caller runs again.
    expect((await find(base('foo.*'), ctxOf(userA))).hits).toHaveLength(1);
  });

  it('another caller is unaffected while one caller\'s slot is held elsewhere', async () => {
    const release = await holdElsewhere(slotKey(`USER:${userA}`));
    try {
      expect((await find(base('foo.*'), ctxOf(userB))).hits).toHaveLength(1);
    } finally { await release(); }
  });

  it('a second credential of the same principal shares the fleet slot', async () => {
    const k2: RateIdentity = { principal: `USER:${userA}`, key: 'USER_KEY:k2', internal: false };
    const release = await holdElsewhere(slotKey(`USER:${userA}`));
    try {
      await expect(withRegexSearchSlot(db, k2, 5000, (takeSlot) => postgresRetrievalProvider.regexSearch({ db, pattern: 'foo', memoryIds: [memoryId], limit: 5, takeSlot })))
        .rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', retryAfterSeconds: 5 } });
    } finally { await release(); }
  });

  it('an identity with no principal is keyed on its client address', async () => {
    const ipIdent: RateIdentity = { ip: '203.0.113.9', internal: false };
    const release = await holdElsewhere(slotKey('ip:203.0.113.9'));
    try {
      await expect(withRegexSearchSlot(db, ipIdent, 5000, (takeSlot) => postgresRetrievalProvider.regexSearch({ db, pattern: 'foo', memoryIds: [memoryId], limit: 5, takeSlot })))
        .rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED' } });
    } finally { await release(); }
    const other: RateIdentity = { ip: '203.0.113.10', internal: false };
    const release2 = await holdElsewhere(slotKey('ip:203.0.113.9'));
    try {
      await expect(withRegexSearchSlot(db, other, 5000, (takeSlot) => postgresRetrievalProvider.regexSearch({ db, pattern: 'foo', memoryIds: [memoryId], limit: 5, takeSlot })))
        .resolves.toHaveLength(1);
    } finally { await release2(); }
  });
});

describe('#5569 a fleet refusal leaves the in-process one-in-flight set clean', () => {
  const run = (identity: RateIdentity) => withRegexSearchSlot(db, identity, 5000, (takeSlot) => postgresRetrievalProvider.regexSearch({
    db, pattern: 'foo', memoryIds: [memoryId], limit: 5, takeSlot,
  }));

  it('after the fleet refusal and the other session\'s rollback, the same identity\'s next call is admitted', async () => {
    // A distinct identity, so no other test's leftover in-process entry can colour this one.
    const ident: RateIdentity = { principal: `USER:${userA}:5569`, internal: false };
    const release = await holdElsewhere(slotKey(ident.principal!));
    await expect(run(ident)).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'REGEX_SEARCH' } });
    // Still held elsewhere: refused again by the fleet lock (the in-process set did not change the answer's kind).
    await expect(run(ident)).rejects.toMatchObject({ extensions: { code: 'RATE_LIMITED', fieldClass: 'REGEX_SEARCH' } });
    await release();
    // The other session rolled back. A leaked in-process entry would refuse this call RATE_LIMITED without touching the lock.
    await expect(run(ident)).resolves.toHaveLength(1);
    expect(await isFree(slotKey(ident.principal!))).toBe(true);
  });
});

describe('#5498 the slot is transaction-scoped: held only while the statement\'s transaction is open', () => {
  const ident = (): RateIdentity => ({ principal: `USER:${userA}`, internal: false });

  it('is held during the statement and released at commit', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let inside!: () => void;
    const reached = new Promise<void>((r) => { inside = r; });
    const run = withRegexSearchSlot(db, ident(), 5000, (takeSlot) => postgresRetrievalProvider.regexSearch({
      db, pattern: 'foo', memoryIds: [memoryId], limit: 5,
      takeSlot: async (tx) => { await takeSlot(tx); inside(); await gate; },
    }));
    await reached;
    expect(await isFree(slotKey(`USER:${userA}`))).toBe(false);
    release();
    expect(await run).toHaveLength(1);
    expect(await isFree(slotKey(`USER:${userA}`))).toBe(true);
  });

  it('is released at rollback', async () => {
    await expect(withRegexSearchSlot(db, ident(), 5000, (takeSlot) => postgresRetrievalProvider.regexSearch({
      db, pattern: 'foo', memoryIds: [memoryId], limit: 5,
      takeSlot: async (tx) => { await takeSlot(tx); throw new Error('boom'); },
    }))).rejects.toThrow('boom');
    expect(await isFree(slotKey(`USER:${userA}`))).toBe(true);
  });

  it('a statement cancelled by the statement budget frees the slot', async () => {
    vi.stubEnv('REGEX_SEARCH_TIMEOUT_MS', '50');
    // The SET LOCAL budget runs before the slot is taken, so a slow step after the take is cancelled by Postgres.
    const err = await withRegexSearchSlot(db, ident(), 50, (takeSlot) => postgresRetrievalProvider.regexSearch({
      db, pattern: 'foo', memoryIds: [memoryId], limit: 5,
      takeSlot: async (tx) => { await takeSlot(tx); await tx.$queryRaw`SELECT pg_sleep(2)`; },
    })).then(() => null, (e: unknown) => e);
    expect(String((err as { meta?: { code?: string }; message?: string })?.meta?.code ?? (err as Error)?.message)).toMatch(/57014|statement timeout|canceling statement/);
    expect(await isFree(slotKey(`USER:${userA}`))).toBe(true);
  });
});

describe('#5498 the slot is taken BEFORE the statement runs', () => {
  it('with the slot held elsewhere and the statement unable to run, the search is refused at once, not after the statement', async () => {
    vi.stubEnv('REGEX_SEARCH_TIMEOUT_MS', '1000');
    // Another instance holds the caller's slot AND the table the statement reads. Slot first: refused RATE_LIMITED at once.
    // Statement first: the statement waits on the table lock until the budget cancels it (57014), so the cap capped nothing.
    const other = new Client({ connectionString: process.env.DATABASE_URL });
    await other.connect();
    try {
      await other.query('BEGIN');
      await other.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [slotKey(`USER:${userA}`)]);
      await other.query('LOCK TABLE nodes IN ACCESS EXCLUSIVE MODE');
      const ident: RateIdentity = { principal: `USER:${userA}`, internal: false };
      const err: any = await withRegexSearchSlot(db, ident, 1000, (takeSlot) => postgresRetrievalProvider.regexSearch({
        db, pattern: 'foo', memoryIds: [memoryId], limit: 5, takeSlot,
      })).then(() => null, (e: unknown) => e);
      expect(err?.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'REGEX_SEARCH' });
    } finally {
      await other.query('ROLLBACK').catch(() => undefined);
      await other.end();
    }
  });
});
