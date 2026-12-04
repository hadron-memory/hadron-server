/** #5244; cor:sec:070:02 (Proposed sweep-backlog line): the expiry sweep drains in bounded batches, each its own transaction. Real database. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import {
  drainExpiredSecretChanges, SECRET_CHANGE_SWEEP_BATCH, SECRET_CHANGE_SWEEP_MAX_BATCHES, type SecretChangeDrainBounds,
} from '../lib/secrets/changeRequests.js';

// 10,050 rows seeded and drained in 500-row transactions: a loaded CI shard can take tens of seconds for the file.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

let appId: string, userId: string;

/** `n` rows in `state` (non-STORE, so no ciphertext is needed); `expires` is a SQL interval relative to now (negative = past). */
async function seed(n: number, state: 'open' | 'completed' | 'declined' | 'expired' | 'withdrawn' | 'stale', expires: string, prefix: string) {
  await db.$executeRawUnsafe(`INSERT INTO secret_change_requests
    (id,app_id,secret_name,secret_kind,metadata,operation,requester_id,state,snapshot,write_version,expires_at,ended_at)
    SELECT $1 || g, $2, 'n' || g, 'generic', '{"k":"v"}'::jsonb, 'DELETE', $3, $4, 'snap', false,
      (clock_timestamp() AT TIME ZONE 'UTC') + interval '${expires}' - g * interval '1 millisecond',
      CASE WHEN $4 = 'open' THEN NULL ELSE (clock_timestamp() AT TIME ZONE 'UTC') END
    FROM generate_series(1, ${n}) g`, prefix, appId, userId, state);
}
/** Rows still holding ciphertext (read raw: the client may not return the column). */
const cipherCount = async () => Number((await db.$queryRaw<Array<{ n: bigint }>>`SELECT count(*) AS n FROM secret_change_requests WHERE staged_value_encrypted IS NOT NULL`)[0].n);
/** Counts are scoped to the rows a test seeded (their id prefix), never a whole-table count of a shared state. */
const count = (state: string, prefix: string) => db.secretChangeRequest.count({ where: { state, id: { startsWith: prefix } } });
/**
 * #5312: the drain runs each batch under its own time bound (#5348: a 25 s statement bound inside a 30 s transaction) and a batch
 * that overruns it rolls back and the next batch asks for half as many rows. On a saturated CI shard that is a wall-clock event,
 * and it shifts every count these pins assert (a stopped run would clear 0, not 500). The pins are about the ROW bounds, so they
 * pass the drain's own `statementTimeoutMs` option, far above any shard stall, and the shrink path is out of reach. The drain,
 * its 500 x 20 constants and its selection are the production ones; #5348's pins own the time bounds and the shrink.
 */
const ROOMY_DRAIN_OPTS = { statementTimeoutMs: 90_000 } satisfies SecretChangeDrainBounds; // #5490: a misspelt option fails tsc
type TxHost = Pick<PrismaClient, '$transaction'>;
/**
 * The drain's own transaction options, with a pool wait a saturated shard cannot exhaust (#5344). #5490: the options must carry a
 * transaction `timeout` above ROOMY_DRAIN_OPTS's statement bound; anything else throws (not an overrun, so the drain rethrows it and
 * the pin fails loudly) instead of letting the pins pass on a drain whose transaction would expire before its own statement bound.
 */
const patient: TxHost = {
  $transaction: (f: any, o?: any) => {
    if (!(typeof o?.timeout === 'number' && o.timeout > ROOMY_DRAIN_OPTS.statementTimeoutMs)) {
      throw new Error(`drain transaction timeout ${o?.timeout} does not follow statementTimeoutMs ${ROOMY_DRAIN_OPTS.statementTimeoutMs}`);
    }
    return (db.$transaction as any)(f, { ...o, maxWait: 90_000 });
  },
};

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { email: `${generateId()}@sweep5244.test` } })).id;
  appId = (await db.app.create({ data: { ownerUserId: userId, name: 'sweep drain', urn: `${generateId().toLowerCase()}:drain` } })).id;
});

describe('#5244 the expiry sweep drains in bounded batches', () => {
  it('the engineering bounds are 500 x 20', () => {
    expect([SECRET_CHANGE_SWEEP_BATCH, SECRET_CHANGE_SWEEP_MAX_BATCHES]).toEqual([500, 20]);
  });

  it('pin 1: one run clears more than 100 expired requests (1200)', async () => {
    await seed(1200, 'open', '-1 hour', 'a');
    expect(await drainExpiredSecretChanges(patient, ROOMY_DRAIN_OPTS)).toBe(1200);
    expect(await count('expired', 'a')).toBe(1200);
    expect(await count('open', 'a')).toBe(0);
  });

  it('pin 2: one run stops at the per-run bound (20 x 500) and the rest waits for the next run', async () => {
    await seed(10_050, 'open', '-1 hour', 'b');
    expect(await drainExpiredSecretChanges(patient, ROOMY_DRAIN_OPTS)).toBe(10_000);
    expect(await count('expired', 'b')).toBe(10_000);
    expect(await count('open', 'b')).toBe(50);
    expect(await drainExpiredSecretChanges(patient, ROOMY_DRAIN_OPTS)).toBe(50);
    expect(await count('open', 'b')).toBe(0);
  });

  it('pin 3: the batch is 500 rows, and each batch commits on its own (a later failure keeps the earlier batches)', async () => {
    await seed(1200, 'open', '-1 hour', 'c');
    let calls = 0;
    const flaky: TxHost = { $transaction: (f: any, opts?: any) => { if (++calls === 2) return Promise.reject(new Error('batch 2 failed')); return patient.$transaction(f, opts); } };
    // An error that is not an overrun (not 57014 or P2028; isBatchOverrun in changeRequests.ts) propagates at once: the drain
    // neither retries it nor shrinks the batch, so the run ends after the second call with the first batch committed.
    await expect(drainExpiredSecretChanges(flaky, ROOMY_DRAIN_OPTS)).rejects.toThrow('batch 2 failed');
    expect(calls).toBe(2);
    expect(await count('expired', 'c')).toBe(500);
    expect(await count('open', 'c')).toBe(700);
  });

  it('pin 4: a live request and every terminal state are untouched; an expired one keeps its metadata and loses its ciphertext', async () => {
    await seed(3, 'open', '-1 hour', 'dead');
    await seed(2, 'open', '+1 hour', 'live');
    for (const s of ['completed', 'declined', 'withdrawn', 'stale'] as const) await seed(2, s, '-1 hour', s);
    const before = await db.secretChangeRequest.findMany({ where: { OR: [{ id: { startsWith: 'live' } }, { state: { not: 'open' } }] }, orderBy: { id: 'asc' } });
    expect(await drainExpiredSecretChanges(patient, ROOMY_DRAIN_OPTS)).toBe(3);
    const after = await db.secretChangeRequest.findMany({ where: { OR: [{ id: { startsWith: 'live' } }, { state: { not: 'open' }, id: { not: { startsWith: 'dead' } } }] }, orderBy: { id: 'asc' } });
    expect(after).toEqual(before);
    const swept = await db.secretChangeRequest.findMany({ where: { id: { startsWith: 'dead' } } });
    expect(swept).toHaveLength(3);
    for (const r of swept) expect(r).toMatchObject({ state: 'expired', metadata: { k: 'v' }, secretKind: 'generic' }), expect(r.endedAt).not.toBeNull();
  });

  it('pin 4b: an expired STORE request loses its ciphertext and keeps its size and key version', async () => {
    await db.$executeRaw`INSERT INTO secret_change_requests (id,app_id,secret_name,secret_kind,metadata,operation,requester_id,state,snapshot,staged_value_encrypted,key_version,size_bytes,write_version,expires_at)
      VALUES ('store1',${appId},'s','generic','{}'::jsonb,'STORE',${userId},'open','snap','CIPHERTEXT',1,7,true,(clock_timestamp() AT TIME ZONE 'UTC') - interval '1 hour')`;
    await db.$executeRaw`INSERT INTO secret_change_requests (id,app_id,secret_name,secret_kind,metadata,operation,requester_id,state,snapshot,staged_value_encrypted,key_version,size_bytes,write_version,expires_at)
      VALUES ('store-live',${appId},'s2','generic','{}'::jsonb,'STORE',${userId},'open','snap','CIPHERTEXT',1,7,true,(clock_timestamp() AT TIME ZONE 'UTC') + interval '1 hour')`;
    expect(await cipherCount()).toBe(2);
    expect(await drainExpiredSecretChanges(patient, ROOMY_DRAIN_OPTS)).toBe(1);
    expect(await db.secretChangeRequest.findUnique({ where: { id: 'store1' } })).toMatchObject({ state: 'expired', keyVersion: 1, sizeBytes: 7 });
    expect(await cipherCount()).toBe(1); // only the live request keeps its ciphertext
  });

  it('pin 5: two overlapping runs clear each row once (counts sum to the total, neither errors)', async () => {
    await seed(1500, 'open', '-1 hour', 'e');
    const [a, b] = await Promise.all([drainExpiredSecretChanges(patient, ROOMY_DRAIN_OPTS), drainExpiredSecretChanges(patient, ROOMY_DRAIN_OPTS)]);
    expect(a + b).toBe(1500);
    expect(await count('expired', 'e')).toBe(1500);
  });

  it('the transaction timeout follows a caller\'s statementTimeoutMs (#5490)', async () => {
    const seen: Array<{ timeout?: number }> = [];
    const recorder: TxHost = { $transaction: (f: any, o?: any) => (seen.push(o), patient.$transaction(f, o)) };
    expect(await drainExpiredSecretChanges(recorder, ROOMY_DRAIN_OPTS)).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0].timeout).toBeGreaterThan(ROOMY_DRAIN_OPTS.statementTimeoutMs);
  });

  it('stops between batches when asked', async () => {
    await seed(1200, 'open', '-1 hour', 'f');
    expect(await drainExpiredSecretChanges(patient, { ...ROOMY_DRAIN_OPTS, shouldStop: () => true })).toBe(500);
    expect(await count('open', 'f')).toBe(700);
  });
});
