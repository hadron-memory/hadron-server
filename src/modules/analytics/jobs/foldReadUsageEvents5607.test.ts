/**
 * #5607 (usage retention S2, T3): fold `read` usage events older than 90 days into daily per-node counts and delete the
 * raw rows. CHECKED by Xenophon (issue comment of 2026-11-29 and the 2026-12-02 scope addendum); spec FIT by Vera.
 *
 * Pins, by the issue's acceptance list:
 *  1. usageActivity (user and memory, whole-cell windows) and memoryUsageSummary answer the same after the fold.
 *  2. Writes, action runs, embeddings, any row carrying cost or billing, and recent reads survive untouched.
 *  3. A second run changes nothing; a run killed mid-way rolls back whole and a rerun counts nothing twice.
 *  4. A plain DELETE still nets the cells; the fold setting has no effect on a deleted write.
 *  5. An open session keeps its newest activity row; an ended one is folded.
 *  6. memoryUsageSummary: a denied and a missing memory are the same MEMORY_NOT_FOUND; B's folded counts never reach A.
 *  7. The loop is not started under NODE_ENV=test; DISABLE_USAGE_READ_FOLD stops it; a run is a dry run unless applied.
 *  Plus: the fold refuses until the rollup backfill is complete; in an edge cell wholly before the boundary only the
 *  folded reads count whole;
 *  the drift check and the backfill leave folded cells alone; and the addendum's erasure and merge pins on a REAL
 *  hard-deleted user and a REAL mergeUsers, each with folded and live reads.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { mergeUsers } from '../../../shared/test/mergeConsent.js';
import { generateId } from '../../../shared/lib/id.js';
import { testRunAgentId } from '../../platform/test/runAgent.js';
import { getUsageActivity, ROLLUP_CELL_MS, ROLLUP_MIN_MS } from '../lib/usageActivity.js';
import { backfillUsageActivityRollup, findUsageActivityRollupDrift } from './usageActivityRollup.js';
import { foldReadUsageEvents, startUsageReadFoldLoop } from './foldReadUsageEvents.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const DAY = 86_400_000;
const MIN = 60_000;
const naive = (d: Date) => d.toISOString().replace('Z', '');
// An unaligned instant 200 days back (folded) and one 10 days back (kept raw). #6250: anchored to 12:00 UTC of that day, not
// to the run's own time of day, so the reads (OLD - 7.55 min up to OLD + 67.2 min) stay inside one UTC day bucket whatever
// time the suite runs; derived from Date.now(), they crossed midnight in the last ~75 minutes before 00:00 UTC.
const OLD = Math.floor((Date.now() - 200 * DAY) / DAY) * DAY + 12 * 60 * MIN + 7 * MIN + 33_123;
const RECENT = Date.now() - 10 * DAY;
const old = (minutes: number) => new Date(OLD + minutes * MIN);

let org: { id: string; urn: string };
let memX: { id: string; urn: string };
let memY: { id: string; urn: string };
let alice: { id: string };
let bob: { id: string };
let outsider: { id: string };

type Row = {
  type?: string; userId?: string | null; memoryId?: string | null; nodeLoc?: string | null; createdAt: Date;
  sessionId?: string | null; countsAsActivity?: boolean; tokensIn?: number | null; organizationId?: string | null;
};
const insert = async (rows: Row[]) => {
  const data = rows.map((r) => ({
    id: generateId(), type: r.type ?? 'read', userId: r.userId ?? null, memoryId: r.memoryId ?? null,
    nodeLoc: r.nodeLoc === undefined ? 'guide' : r.nodeLoc, createdAt: r.createdAt, sessionId: r.sessionId ?? null,
    countsAsActivity: r.countsAsActivity ?? false, tokensIn: r.tokensIn ?? null, organizationId: r.organizationId ?? null,
  }));
  await db.usageEvent.createMany({ data });
  return data.map((d) => d.id);
};
const apply = () => foldReadUsageEvents(db, { apply: true, batchSize: 7, maxBatches: 1000 });
const count = async (sql: TemplateStringsArray) => Number((await db.$queryRaw<Array<{ n: bigint }>>(sql))[0].n);
const cells = () => db.$queryRaw<Array<{ scope_kind: string; scope_id: string; cell: Date; reads: bigint; writes: bigint }>>`
  SELECT scope_kind, scope_id, cell, reads, writes FROM usage_activity_cells ORDER BY scope_kind, scope_id, cell`;
const memberCtx = (userId: string) => ({ db, userId, roles: ['READER'] }) as unknown as Context;
const summary = async (memoryRef: string, userId = alice.id) => {
  const rows = await resolvers.Query.memoryUsageSummary(null, { memoryRef }, memberCtx(userId)) as Array<{ nodeLoc: string; type: string; count: number }>;
  return [...rows].sort((a, b) => `${a.nodeLoc}|${a.type}`.localeCompare(`${b.nodeLoc}|${b.type}`));
};
/** Whole-cell windows over the folded span, every scope and bucket the reader answers. */
const activity = async () => {
  const from = new Date(Math.floor((OLD - 3 * DAY) / ROLLUP_CELL_MS) * ROLLUP_CELL_MS);
  const to = new Date(Math.floor((OLD + 40 * DAY) / ROLLUP_CELL_MS) * ROLLUP_CELL_MS);
  const out: unknown[] = [];
  for (const bucket of ['DAY', 'WEEK', 'MONTH'] as const) {
    for (const timeZone of ['UTC', 'Asia/Kolkata']) {
      out.push(await getUsageActivity(db, { from, to, bucket, timeZone, userId: alice.id }));
      out.push(await getUsageActivity(db, { from, to, bucket, timeZone, userId: bob.id }));
      out.push(await getUsageActivity(db, { from, to, bucket, timeZone, memoryIds: [memX.id] }));
      out.push(await getUsageActivity(db, { from, to, bucket, timeZone, memoryIds: [memX.id, memY.id] }));
    }
  }
  return out;
};

/** Reads and writes across 30 old days on cell edges, two users, two memories, two nodes; and recent ones. */
async function seed() {
  const rows: Row[] = [];
  for (let day = 0; day < 30; day++) {
    for (const m of [0, 1, 14, 15, 16, 44, 45, 59, 60, 61, 119]) {
      rows.push({
        type: m % 3 === 0 ? 'write' : 'read', userId: m % 4 === 0 ? bob.id : alice.id,
        memoryId: m % 5 === 0 ? memY.id : memX.id, nodeLoc: m % 2 ? 'guide' : 'intro', createdAt: old(day * 1440 + m),
      });
    }
  }
  rows.push({ userId: alice.id, memoryId: memX.id, createdAt: new Date(RECENT) });
  rows.push({ type: 'write', userId: alice.id, memoryId: memX.id, createdAt: new Date(RECENT + MIN) });
  rows.push({ userId: null, memoryId: memX.id, createdAt: old(3) }); // a read attributed to no user
  rows.push({ userId: alice.id, memoryId: null, nodeLoc: null, createdAt: old(4) }); // a read attributed to no memory
  await insert(rows);
}

beforeEach(async () => {
  await cleanDb(db);
  await db.$executeRaw`TRUNCATE usage_activity_cells`;
  await db.$executeRaw`TRUNCATE usage_node_read_days`;
  await db.$executeRaw`UPDATE usage_read_fold_state SET folded_before = NULL WHERE id = 1`;
  // The triggers maintain every cell, so with the boundary at the epoch the rollup is complete from the first insert.
  await db.$executeRaw`UPDATE usage_activity_rollup_state SET complete = true, applies_from = '1970-01-01'::timestamp WHERE id = 1`;
  org = await db.organization.create({ data: { id: generateId(), name: 'fold-org', urn: 'fold-org' } });
  memX = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'fold-org:x', name: 'x', class: 'knowledge' } });
  memY = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'fold-org:y', name: 'y', class: 'knowledge' } });
  alice = await db.user.create({ data: { id: generateId(), githubId: 560701, githubUsername: 'fold-alice', roles: ['READER'] } });
  bob = await db.user.create({ data: { id: generateId(), githubId: 560702, githubUsername: 'fold-bob', roles: ['READER'] } });
  outsider = await db.user.create({ data: { id: generateId(), githubId: 560703, githubUsername: 'fold-out', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: alice.id, role: 'READER' } });
});

afterAll(async () => {
  await cleanDb(db);
  await db.$executeRaw`TRUNCATE usage_activity_cells`;
  await db.$executeRaw`TRUNCATE usage_node_read_days`;
  await db.$executeRaw`UPDATE usage_read_fold_state SET folded_before = NULL WHERE id = 1`;
  await db.$executeRaw`UPDATE usage_activity_rollup_state SET applies_from = hadron_usage_cell((now() AT TIME ZONE 'UTC')::timestamp) + interval '15 minutes', complete = false WHERE id = 1`;
});

describe('#5607 the fold changes no answer (acceptance 1)', () => {
  it('usageActivity and memoryUsageSummary answer the same, the old reads are gone and the day rows hold them', async () => {
    await seed();
    const oldReads = await count`SELECT count(*) AS n FROM usage_events WHERE type = 'read' AND created_at < now() - interval '90 days'`;
    expect(oldReads).toBeGreaterThan(100);
    const before = { activity: await activity(), x: await summary(memX.id), y: await summary(memY.id), cells: await cells() };

    const r = await apply();
    expect(r).toMatchObject({ dryRun: false, rows: oldReads });

    expect(await count`SELECT count(*) AS n FROM usage_events WHERE type = 'read' AND created_at < now() - interval '90 days'`).toBe(0);
    expect(await count`SELECT COALESCE(sum(reads), 0) AS n FROM usage_node_read_days`).toBe(oldReads);
    expect(await activity()).toEqual(before.activity);
    expect(await summary(memX.id)).toEqual(before.x);
    expect(await summary(memY.id)).toEqual(before.y);
    expect(await cells()).toEqual(before.cells);
    // A day row is one memory, node and UTC day, with no person on it.
    const [day] = await db.usageNodeReadDay.findMany({ where: { memoryId: memX.id, nodeLoc: 'guide' }, orderBy: { day: 'asc' }, take: 1 });
    expect(day.day.toISOString().slice(0, 10)).toBe(new Date(OLD).toISOString().slice(0, 10));
    expect(Object.keys(day).sort()).toEqual(['day', 'id', 'memoryId', 'nodeId', 'nodeLoc', 'reads']);
    expect(r.foldedBefore).toBe(r.cutoff);
  });

  it('an edge cell wholly before the fold boundary counts whole, on from and on to alike', async () => {
    await insert([
      { userId: alice.id, memoryId: memX.id, createdAt: old(1) }, // inside the from edge cell, before `from`
      { userId: alice.id, memoryId: memX.id, createdAt: old(6) }, // inside the from edge cell, after `from`
      { userId: alice.id, memoryId: memX.id, createdAt: old(62) }, // inside the to edge cell, before `to`
      { userId: alice.id, memoryId: memX.id, createdAt: old(67.2) }, // inside the to edge cell, after `to`
    ]);
    await apply();
    // OLD sits 7m33s into its cell, so old(5) and old(6) share the from cell and old(62), old(67) and old(67.2) the to cell.
    const w = { from: old(5), to: old(67), bucket: 'DAY' as const, timeZone: 'UTC' };
    // Raw rows are gone, so without the rule this read 0; with it both edge cells count whole: all four reads.
    expect(await getUsageActivity(db, { ...w, userId: alice.id })).toEqual([{ date: expect.any(String), reads: 4, writes: 0 }]);
    expect(await getUsageActivity(db, { ...w, memoryIds: [memX.id] })).toEqual([{ date: expect.any(String), reads: 4, writes: 0 }]);
  });

  it('in an edge cell only the folded reads count whole: writes and raw reads stay exact, adjacent windows split them', async () => {
    // OLD sits 7m33s into its cell: cell A is [old(-7.55), old(7.45)), cell B is [old(7.45), old(22.45)).
    await insert([
      { type: 'write', userId: alice.id, memoryId: memX.id, createdAt: old(1) }, // A, before the split
      { userId: alice.id, memoryId: memX.id, createdAt: old(2), tokensIn: 5 }, // A, metered: stays raw
      { userId: alice.id, memoryId: memX.id, createdAt: old(3) }, // A, folded
      { type: 'write', userId: alice.id, memoryId: memX.id, createdAt: old(6) }, // A, after the split
      { type: 'write', userId: alice.id, memoryId: memX.id, createdAt: old(10) }, // B: never holds a folded read
      { userId: alice.id, memoryId: memX.id, createdAt: old(12), tokensIn: 5 }, // B, metered: stays raw
    ]);
    const r = await apply();
    expect(r.rows).toBe(1);
    const at = (from: number, to: number) => ({ from: old(from), to: old(to), bucket: 'DAY' as const, timeZone: 'UTC' });
    for (const scope of [{ userId: alice.id }, { memoryIds: [memX.id] }]) {
      // Split inside A: each side counts its own write and raw read exactly; the folded read, with no time left, counts whole on both.
      expect(await getUsageActivity(db, { ...at(-60, 5), ...scope })).toEqual([{ date: expect.any(String), reads: 2, writes: 1 }]);
      expect(await getUsageActivity(db, { ...at(5, 9), ...scope })).toEqual([{ date: expect.any(String), reads: 1, writes: 1 }]);
      // Split inside B, a cell below the boundary that holds no folded read: both sides are exact and tile.
      expect(await getUsageActivity(db, { ...at(9, 11), ...scope })).toEqual([{ date: expect.any(String), reads: 0, writes: 1 }]);
      expect(await getUsageActivity(db, { ...at(11, 60), ...scope })).toEqual([{ date: expect.any(String), reads: 1, writes: 0 }]);
      // A window inside one cell counts the folded read once.
      expect(await getUsageActivity(db, { ...at(4, 5), ...scope })).toEqual([{ date: expect.any(String), reads: 1, writes: 0 }]);
    }
  });

  it('a window inside the last 90 days is exact (no whole-cell rounding)', async () => {
    const edge = Math.floor(RECENT / ROLLUP_CELL_MS) * ROLLUP_CELL_MS;
    await insert([{ userId: alice.id, memoryId: memX.id, createdAt: new Date(edge + MIN) }, { userId: alice.id, memoryId: memX.id, createdAt: new Date(edge + 9 * MIN) }]);
    await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(0) }]);
    await apply();
    const got = await getUsageActivity(db, { from: new Date(edge + 5 * MIN), to: new Date(edge + 20 * MIN), bucket: 'DAY', timeZone: 'UTC', userId: alice.id });
    expect(got).toEqual([{ date: expect.any(String), reads: 1, writes: 0 }]);
    // A recent edge cell is answered from the raw rows alone, never from its cell, so even a drifted cell changes nothing.
    await db.$executeRaw`UPDATE usage_activity_cells SET reads = reads + 5 WHERE cell = ${naive(new Date(edge))}::timestamp`;
    expect(await getUsageActivity(db, { from: new Date(edge + 5 * MIN), to: new Date(edge + 20 * MIN), bucket: 'DAY', timeZone: 'UTC', userId: alice.id }))
      .toEqual([{ date: expect.any(String), reads: 1, writes: 0 }]);
  });
});

describe('#5607 what is never folded (acceptance 2)', () => {
  it('writes, action runs, embeddings, app runs, metered or billed reads and recent reads survive untouched', async () => {
    const kept = await insert([
      { type: 'write', userId: alice.id, memoryId: memX.id, createdAt: old(0) },
      { type: 'action-run', userId: alice.id, memoryId: memX.id, createdAt: old(1) },
      { type: 'embedding', userId: alice.id, memoryId: memX.id, createdAt: old(2) },
      { type: 'app-run', userId: alice.id, memoryId: memX.id, createdAt: old(3) },
      { userId: alice.id, memoryId: memX.id, createdAt: new Date(RECENT) },
    ]);
    // One old read per cost or billing column, each column set ALONE, so each clause of the predicate is pinned by itself.
    // A price row (never updated or deleted, dated past the lead) and an App run back the two foreign keys.
    const priceRowId = generateId();
    await db.$executeRaw`INSERT INTO ai_model_prices (id, provider, model, tier, input_micro_cents_per_mtok, output_micro_cents_per_mtok, effective_at)
      VALUES (${priceRowId}, 'anthropic', ${`fold-5607-${priceRowId}`}, 1, 7, 9, (now() AT TIME ZONE 'UTC') + interval '1 day')`;
    const app = await db.app.create({ data: { name: 'fold app', urn: `fold-org:${generateId()}`, organizationId: org.id } });
    const appRunId = (await db.appRun.create({ data: {
      id: generateId(), organizationId: org.id, appId: app.id, agentId: await testRunAgentId(db, org.id, app.id), triggerKind: 'MANUAL',
      entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n,
    } })).id;
    const metered: Array<[string, (id: string) => Promise<number>]> = [
      ['tokens_in', (id) => db.$executeRaw`UPDATE usage_events SET tokens_in = 12 WHERE id = ${id}`],
      ['tokens_out', (id) => db.$executeRaw`UPDATE usage_events SET tokens_out = 7 WHERE id = ${id}`],
      ['model', (id) => db.$executeRaw`UPDATE usage_events SET model = 'm' WHERE id = ${id}`],
      ['provider', (id) => db.$executeRaw`UPDATE usage_events SET provider = 'p' WHERE id = ${id}`],
      ['key_owner_type', (id) => db.$executeRaw`UPDATE usage_events SET key_owner_type = 'HADRON_SERVER' WHERE id = ${id}`],
      ['cost_micro_cents', (id) => db.$executeRaw`UPDATE usage_events SET cost_micro_cents = 5 WHERE id = ${id}`],
      ['price_row_id', (id) => db.$executeRaw`UPDATE usage_events SET price_row_id = ${priceRowId} WHERE id = ${id}`],
      ['markup_basis_points', (id) => db.$executeRaw`UPDATE usage_events SET markup_basis_points = 2500 WHERE id = ${id}`],
      ['app_run_id', (id) => db.$executeRaw`UPDATE usage_events SET app_run_id = ${appRunId} WHERE id = ${id}`],
      ['organization_id', (id) => db.$executeRaw`UPDATE usage_events SET organization_id = ${org.id} WHERE id = ${id}`],
      ['billable_user_id', (id) => db.$executeRaw`UPDATE usage_events SET billable_user_id = ${alice.id} WHERE id = ${id}`],
    ];
    for (const [i, [, set]] of metered.entries()) {
      const [id] = await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(10 + i) }]);
      expect(await set(id)).toBe(1);
      kept.push(id);
    }
    const folded = await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(6) }]);
    const snapshot = () => db.usageEvent.findMany({ where: { id: { in: kept } }, orderBy: { id: 'asc' } });
    const before = await snapshot();
    expect((await apply()).rows).toBe(1);
    expect(await snapshot()).toEqual(before);
    expect(await db.usageEvent.count({ where: { id: { in: folded } } })).toBe(0);
  });
});

describe('#5607 reruns and a killed run (acceptance 3)', () => {
  it('a second run changes nothing', async () => {
    await seed();
    await apply();
    const after = { days: await db.usageNodeReadDay.findMany({ orderBy: { id: 'asc' } }), cells: await cells(), events: await db.usageEvent.count() };
    expect((await apply()).rows).toBe(0);
    expect({ days: await db.usageNodeReadDay.findMany({ orderBy: { id: 'asc' } }), cells: await cells(), events: await db.usageEvent.count() }).toEqual(after);
  });

  it('a batch that fails rolls back whole, and the rerun counts each read once', async () => {
    await seed();
    const oldReads = await count`SELECT count(*) AS n FROM usage_events WHERE type = 'read' AND created_at < now() - interval '90 days'`;
    const before = { events: await db.usageEvent.count(), cells: await cells() };
    // Fail the THIRD batch's day-row write, after two batches committed.
    await db.$executeRaw`CREATE TABLE fold_fail_5607 (n int)`;
    await db.$executeRaw`CREATE FUNCTION fold_fail_5607() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN UPDATE fold_fail_5607 SET n = n + 1; IF (SELECT n FROM fold_fail_5607) = 3 THEN RAISE EXCEPTION 'killed'; END IF; RETURN NULL; END $$`;
    await db.$executeRaw`INSERT INTO fold_fail_5607 VALUES (0)`;
    await db.$executeRaw`CREATE TRIGGER fold_fail_5607 AFTER INSERT ON usage_node_read_days FOR EACH STATEMENT EXECUTE FUNCTION fold_fail_5607()`;
    try {
      await expect(apply()).rejects.toThrow();
      // Two batches of 7 committed; the third left no trace.
      expect(await db.usageEvent.count()).toBe(before.events - 14);
      expect(await count`SELECT COALESCE(sum(reads), 0) AS n FROM usage_node_read_days`).toBe(14);
    } finally {
      await db.$executeRaw`DROP TRIGGER fold_fail_5607 ON usage_node_read_days`;
      await db.$executeRaw`DROP FUNCTION fold_fail_5607()`;
      await db.$executeRaw`DROP TABLE fold_fail_5607`;
    }
    await apply();
    expect(await count`SELECT COALESCE(sum(reads), 0) AS n FROM usage_node_read_days`).toBe(oldReads);
    expect(await db.usageEvent.count()).toBe(before.events - oldReads);
    expect(await cells()).toEqual(before.cells);
  });
});

describe('#5607 concurrent runs take disjoint rows', () => {
  it('a read locked by another run is skipped and folded by the next run; the boundary is already at the cutoff', async () => {
    const [lockedId] = await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(0) }]);
    await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(1) }, { userId: bob.id, memoryId: memY.id, createdAt: old(2) }]);
    let release!: () => void;
    let locked!: () => void;
    const released = new Promise<void>((r) => { release = r; });
    const isLocked = new Promise<void>((r) => { locked = r; });
    // Another run holding one foldable row, as a concurrent fold batch would (FOR UPDATE, uncommitted).
    const holder = db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM usage_events WHERE id = ${lockedId} FOR UPDATE`;
      locked();
      await released;
    }, { timeout: 60_000 });
    await isLocked;
    try {
      const r = await apply();
      expect(r.rows).toBe(2);
      // Raised in the batch that folded the two (blind P1): every committed fold lies below it.
      expect(r.foldedBefore).toBe(r.cutoff);
      expect(await db.usageEvent.count({ where: { id: lockedId } })).toBe(1);
    } finally {
      release();
      await holder;
    }
    const r = await apply();
    expect(r.rows).toBe(1);
    expect(r.foldedBefore).toBe(r.cutoff);
  });
});

describe('#5607 the delete trigger (acceptance 4)', () => {
  it('a plain DELETE of a read still nets the cells (erasure and hard deletes unchanged)', async () => {
    const [id] = await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(0) }, { type: 'write', userId: alice.id, memoryId: memX.id, createdAt: old(1) }]);
    await db.$executeRaw`DELETE FROM usage_events WHERE id = ${id}`;
    expect((await cells()).map((c) => Number(c.reads))).toEqual([0, 0]);
  });

  it('the fold setting has no effect on a deleted write', async () => {
    const [w] = await insert([{ type: 'write', userId: alice.id, memoryId: memX.id, createdAt: old(1) }, { userId: alice.id, memoryId: memX.id, createdAt: old(2) }]);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('hadron.usage_fold', 'on', true)`;
      await tx.$executeRaw`DELETE FROM usage_events WHERE id = ${w}`;
    });
    expect((await cells()).map((c) => [Number(c.reads), Number(c.writes)])).toEqual([[1, 0], [1, 0]]);
  });
});

describe('#5607 session liveness (acceptance 5)', () => {
  it('an open session keeps its newest activity row; an ended session is folded whole', async () => {
    const open = await db.session.create({ data: { id: generateId(), userId: alice.id } });
    const ended = await db.session.create({ data: { id: generateId(), userId: alice.id, endedAt: new Date(OLD + DAY), endReason: 'ended' } });
    const last = async (id: string) => (await db.$queryRaw<Array<{ at: Date | null }>>`
      SELECT max(created_at) AS at FROM usage_events WHERE session_id = ${id} AND counts_as_activity`)[0].at;
    const rows = (s: string) => [0, 1, 2].map((i) => ({ userId: alice.id, memoryId: memX.id, sessionId: s, countsAsActivity: true, createdAt: old(i) }));
    const openIds = await insert(rows(open.id));
    await insert(rows(ended.id));
    const before = await last(open.id);
    await apply();
    expect(await last(open.id)).toEqual(before);
    expect(await db.usageEvent.findMany({ where: { sessionId: open.id }, select: { id: true } })).toEqual([{ id: openIds[2] }]);
    expect(await db.usageEvent.count({ where: { sessionId: ended.id } })).toBe(0);
    // The kept row is folded once its session has ended.
    await db.session.update({ where: { id: open.id }, data: { endedAt: new Date(), endReason: 'ended' } });
    await apply();
    expect(await db.usageEvent.count({ where: { sessionId: open.id } })).toBe(0);
  });
});

describe('#5607 access (acceptance 6)', () => {
  it('a denied and a missing memory are the same MEMORY_NOT_FOUND, and B\'s folded counts never reach A', async () => {
    await insert([{ userId: alice.id, memoryId: memY.id, nodeLoc: 'only-in-y', createdAt: old(0) }, { userId: alice.id, memoryId: memX.id, createdAt: old(1) }]);
    await apply();
    expect((await summary(memX.id)).map((e) => e.nodeLoc)).toEqual(['guide']);
    const code = async (ref: string) => {
      try {
        await summary(ref, outsider.id);
        return 'none';
      } catch (e) {
        return e instanceof GraphQLError ? e.extensions?.code : `${(e as Error).name}: ${(e as Error).message}`;
      }
    };
    const denied = await code(memX.id);
    expect(denied).toMatch(/MEMORY_NOT_FOUND/);
    expect(await code(generateId())).toBe(denied);
  });
});

describe('#5607 switches and preconditions (acceptance 7)', () => {
  it('the loop is not started under NODE_ENV=test, and DISABLE_USAGE_READ_FOLD=true stops it elsewhere', () => {
    expect(startUsageReadFoldLoop(db)).toBeNull();
    const env = { NODE_ENV: process.env.NODE_ENV, DISABLE: process.env.DISABLE_USAGE_READ_FOLD };
    try {
      process.env.NODE_ENV = 'production';
      process.env.DISABLE_USAGE_READ_FOLD = 'true';
      expect(startUsageReadFoldLoop(db)).toBeNull();
    } finally {
      process.env.NODE_ENV = env.NODE_ENV;
      if (env.DISABLE === undefined) delete process.env.DISABLE_USAGE_READ_FOLD;
      else process.env.DISABLE_USAGE_READ_FOLD = env.DISABLE;
    }
  });

  it('a run is a dry run unless applied: it counts and writes nothing', async () => {
    await seed();
    const before = { events: await db.usageEvent.count(), cells: await cells() };
    const r = await foldReadUsageEvents(db);
    expect(r.dryRun).toBe(true);
    expect(r.rows).toBeGreaterThan(100);
    expect({ events: await db.usageEvent.count(), cells: await cells() }).toEqual(before);
    expect(await db.usageNodeReadDay.count()).toBe(0);
    expect(r.foldedBefore).toBeNull();
  });

  it('folds nothing while the rollup backfill is incomplete', async () => {
    await seed();
    await db.$executeRaw`UPDATE usage_activity_rollup_state SET complete = false WHERE id = 1`;
    const events = await db.usageEvent.count();
    expect(await apply()).toMatchObject({ refused: 'rollup_incomplete', rows: 0 });
    expect(await db.usageEvent.count()).toBe(events);
  });
});

describe('#5607 the rollup jobs leave folded cells alone', () => {
  it('the drift check reports no drift after a fold, and a backfill does not rebuild folded cells', async () => {
    await seed();
    await apply();
    expect((await findUsageActivityRollupDrift(db, { from: new Date(0), limit: 5 })).total).toBe(0);
    const before = await cells();
    // A backfill rerun (as if the flag were reset): cells before folded_before must not be recounted from raw rows.
    await db.$executeRaw`UPDATE usage_activity_rollup_state SET complete = false, applies_from = ${naive(new Date(RECENT))}::timestamp WHERE id = 1`;
    await backfillUsageActivityRollup(db);
    expect(await cells()).toEqual(before);
  });
});

describe('#5607 erasure and merge of a user with folded reads (scope addendum)', () => {
  it('a hard-deleted user with folded and live reads leaves no user cell, and no cell goes negative', async () => {
    const carol = await db.user.create({ data: { id: generateId(), githubId: 560704, githubUsername: 'fold-carol' } });
    await insert([
      { userId: carol.id, memoryId: memX.id, createdAt: old(0) },
      { userId: carol.id, memoryId: memX.id, createdAt: old(1) },
      { type: 'write', userId: carol.id, memoryId: memX.id, createdAt: old(2) },
      { userId: carol.id, memoryId: memX.id, createdAt: new Date(RECENT) },
      { userId: alice.id, memoryId: memX.id, createdAt: old(3) },
    ]);
    await apply();
    await db.user.delete({ where: { id: carol.id } });
    expect(await count`SELECT count(*) AS n FROM usage_activity_cells WHERE scope_kind = 'user' AND scope_id NOT IN (SELECT id FROM users)`).toBe(0);
    expect(await count`SELECT count(*) AS n FROM usage_activity_cells WHERE reads < 0 OR writes < 0`).toBe(0);
    // Memory history is volume and stays whole; alice's own cell stays.
    const memoryReads = await count`SELECT COALESCE(sum(reads), 0) AS n FROM usage_activity_cells WHERE scope_kind = 'memory'`;
    expect(memoryReads).toBe(4);
    expect(await count`SELECT count(*) AS n FROM usage_activity_cells WHERE scope_kind = 'user'`).toBe(1);
  });

  it('a merge gives the survivor the merged account\'s folded reads, and leaves the merged account no cell', async () => {
    const dave = await db.user.create({ data: { id: generateId(), githubId: 560705, githubUsername: 'fold-dave', roles: ['READER'] } });
    await insert([
      { userId: dave.id, memoryId: memX.id, createdAt: old(0) },
      { userId: dave.id, memoryId: memX.id, createdAt: old(16) },
      { type: 'write', userId: dave.id, memoryId: memX.id, createdAt: old(1) },
      { userId: dave.id, memoryId: memX.id, createdAt: new Date(RECENT) },
      { userId: alice.id, memoryId: memX.id, createdAt: old(2) },
      { userId: alice.id, memoryId: memX.id, createdAt: new Date(RECENT + MIN) },
    ]);
    await apply();
    const w = { from: new Date(OLD - DAY), to: new Date(Date.now()), bucket: 'MONTH' as const, timeZone: 'UTC' };
    const total = (rows: Array<{ reads: number; writes: number }>) => rows.reduce((a, r) => ({ reads: a.reads + r.reads, writes: a.writes + r.writes }), { reads: 0, writes: 0 });
    const sum = { reads: 0, writes: 0 };
    for (const id of [dave.id, alice.id]) {
      const t = total(await getUsageActivity(db, { ...w, userId: id }));
      sum.reads += t.reads;
      sum.writes += t.writes;
    }
    expect(sum).toEqual({ reads: 5, writes: 1 });
    await mergeUsers(db, { sourceUserId: dave.id, targetUserId: alice.id });
    expect(total(await getUsageActivity(db, { ...w, userId: alice.id }))).toEqual(sum);
    expect(await count`SELECT count(*) AS n FROM usage_activity_cells WHERE reads < 0 OR writes < 0`).toBe(0);
    expect(await db.usageActivityCell.count({ where: { scopeKind: 'user', scopeId: dave.id } })).toBe(0);
  });
});

/**
 * Blind seat at f1bf3951 (PR #5951, Dara): the boundary lagged committed folds. A run that stopped before draining (its
 * batch cap, a failure, a skipped locked row) left folded reads ABOVE folded_before, where the merge did not move them,
 * the backfill recounted them away and the drift check reported them. The boundary now rises in every batch's own
 * transaction, so every committed fold lies below it.
 */
describe('#5607 a fold that stops before draining (blind P1, P2)', () => {
  const capped = () => foldReadUsageEvents(db, { apply: true, batchSize: 3, maxBatches: 1 });

  it('a capped run already holds the boundary at the cutoff: each committed fold lies below it', async () => {
    await seed();
    const r = await capped();
    expect(r.rows).toBe(3);
    expect(r.foldedBefore).toBe(r.cutoff);
  });

  it('a merge after a capped run moves every folded read of the merged account', async () => {
    const dave = await db.user.create({ data: { id: generateId(), githubId: 560706, githubUsername: 'fold-dave2', roles: ['READER'] } });
    // Six folded-to-be reads in three cells; the cap folds only the first three.
    await insert([0, 1, 16, 17, 32, 33].map((m) => ({ userId: dave.id, memoryId: memX.id, createdAt: old(m) })));
    await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(50) }]);
    const w = { from: new Date(OLD - DAY), to: new Date(Date.now()), bucket: 'MONTH' as const, timeZone: 'UTC' };
    const total = async (id: string) => (await getUsageActivity(db, { ...w, userId: id })).reduce((a, r) => a + r.reads, 0);
    const r = await capped();
    expect(r.rows).toBe(3);
    expect((await total(dave.id)) + (await total(alice.id))).toBe(7);
    await mergeUsers(db, { sourceUserId: dave.id, targetUserId: alice.id });
    expect(await total(alice.id)).toBe(7);
    expect(await db.usageActivityCell.count({ where: { scopeKind: 'user', scopeId: dave.id } })).toBe(0);
    expect(await count`SELECT count(*) AS n FROM usage_activity_cells WHERE reads < 0 OR writes < 0`).toBe(0);
  });

  it('after a capped run the drift check reports nothing and a backfill rebuilds no folded cell', async () => {
    await seed();
    await capped();
    expect((await findUsageActivityRollupDrift(db, { from: new Date(0), limit: 5 })).total).toBe(0);
    const before = await cells();
    await db.$executeRaw`UPDATE usage_activity_rollup_state SET complete = false, applies_from = ${naive(new Date(RECENT))}::timestamp WHERE id = 1`;
    await backfillUsageActivityRollup(db);
    expect(await cells()).toEqual(before);
  });

  it('while a backfill is pending after a fold, usageActivity still answers the folded reads', async () => {
    await seed();
    const before = await activity();
    await apply();
    await db.$executeRaw`UPDATE usage_activity_rollup_state SET complete = false, applies_from = ${naive(new Date(RECENT))}::timestamp WHERE id = 1`;
    expect(await activity()).toEqual(before);
  });

  it('a read older than the cells the reader trusts (before 1990) is never folded', async () => {
    const [id] = await insert([{ userId: alice.id, memoryId: memX.id, createdAt: new Date(Date.UTC(1985, 5, 1, 12)) }]);
    await apply();
    expect(await db.usageEvent.count({ where: { id } })).toBe(1);
  });
});

describe('#5607 day-row keys and the summary snapshot (blind P2)', () => {
  it('a null and an empty node loc on the same memory and day fold into two rows in one batch', async () => {
    await insert([
      { userId: alice.id, memoryId: memX.id, nodeLoc: null, createdAt: old(0) },
      { userId: alice.id, memoryId: memX.id, nodeLoc: '', createdAt: old(1) },
      { userId: alice.id, memoryId: memX.id, nodeLoc: '', createdAt: old(2) },
    ]);
    expect((await apply()).rows).toBe(3);
    // A later run's null loc on the same memory and day adds to the null row (nulls equal), never a second row.
    await insert([{ userId: alice.id, memoryId: memX.id, nodeLoc: null, createdAt: old(3) }]);
    expect((await apply()).rows).toBe(1);
    const rows = await db.usageNodeReadDay.findMany({ where: { memoryId: memX.id }, orderBy: { reads: 'asc' } });
    expect(rows.map((r) => `${r.nodeLoc === null ? 'NULL' : `'${r.nodeLoc}'`}=${r.reads}`).sort()).toEqual(["''=2", 'NULL=2']);
  });

  it('memoryUsageSummary counts each read once when a fold commits while it reads', async () => {
    await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(0) }, { userId: alice.id, memoryId: memX.id, createdAt: old(1) }]);
    // A fold commits right after the resolver's FIRST read of usage data, by any API, as a concurrent run would. One
    // statement reads one snapshot, so the answer is the same; a resolver that read raw rows and day rows in two
    // statements would count the folded reads twice (the shape the blind seat found).
    let fold: Awaited<ReturnType<typeof apply>> | null = null;
    const foldOnce = async <T>(out: T): Promise<T> => {
      if (!fold) fold = await apply();
      return out;
    };
    const touchesUsage = (q: unknown) => /usage_events|usage_node_read_days/.test(
      Array.isArray(q) ? q.join(' ') : String((q as { strings?: string[] } | undefined)?.strings?.join(' ') ?? q));
    const wrapModel = (m: object) => new Proxy(m, {
      get(t, p, r) {
        const f = Reflect.get(t, p, r);
        return typeof f === 'function' ? async (...args: unknown[]) => foldOnce(await f.apply(t, args)) : f;
      },
    });
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (prop === 'usageEvent' || prop === 'usageNodeReadDay') return wrapModel(v as object);
        if (prop === '$queryRaw' || prop === '$queryRawUnsafe') {
          return async (q: unknown, ...rest: unknown[]) => {
            const out = await (v as (...a: unknown[]) => Promise<unknown>).call(target, q, ...rest);
            return touchesUsage(q) ? foldOnce(out) : out;
          };
        }
        return v;
      },
    });
    const rows = await resolvers.Query.memoryUsageSummary(null, { memoryRef: memX.id }, { db: racing, userId: alice.id, roles: ['READER'] } as unknown as Context) as Array<{ nodeLoc: string; type: string; count: number }>;
    expect(fold).toMatchObject({ dryRun: false, rows: 2 });
    expect(await count`SELECT count(*) AS n FROM usage_events WHERE type = 'read'`).toBe(0);
    expect(rows).toEqual([{ nodeLoc: 'guide', type: 'read', count: 2 }]);
  });
});

describe('#5607 the predicate guards the local seat found unpinned (P3-1 to P3-3)', () => {
  it('a soft-deleted old read is never folded', async () => {
    const [id] = await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(0) }]);
    await db.$executeRaw`UPDATE usage_events SET deleted_at = now() WHERE id = ${id}`;
    await apply();
    expect(await db.usageEvent.count({ where: { id } })).toBe(1);
  });

  it('a newer row that is not activity does not let an open session\'s newest activity row be folded', async () => {
    const open = await db.session.create({ data: { id: generateId(), userId: alice.id } });
    const [activityId] = await insert([{ userId: alice.id, memoryId: memX.id, sessionId: open.id, countsAsActivity: true, createdAt: old(0) }]);
    await insert([{ userId: alice.id, memoryId: memX.id, sessionId: open.id, countsAsActivity: false, createdAt: old(1) }]);
    await apply();
    expect(await db.usageEvent.count({ where: { id: activityId } })).toBe(1);
  });

  it('a merge with a soft-deleted read in a folded cell moves the folded reads whole and leaves the source no cell', async () => {
    const erin = await db.user.create({ data: { id: generateId(), githubId: 560707, githubUsername: 'fold-erin', roles: ['READER'] } });
    await insert([0, 1].map((m) => ({ userId: erin.id, memoryId: memX.id, createdAt: old(m) })));
    await apply();
    // A soft-deleted read in the same, now folded, cell: the rollup never counted it, so the recount must not either.
    const [gone] = await insert([{ userId: erin.id, memoryId: memX.id, createdAt: old(2) }]);
    await db.$executeRaw`UPDATE usage_events SET deleted_at = now() WHERE id = ${gone}`;
    const w = { from: new Date(OLD - DAY), to: new Date(Date.now()), bucket: 'MONTH' as const, timeZone: 'UTC' };
    const total = async (id: string) => (await getUsageActivity(db, { ...w, userId: id })).reduce((a, r) => a + r.reads, 0);
    const before = (await total(erin.id)) + (await total(alice.id));
    await mergeUsers(db, { sourceUserId: erin.id, targetUserId: alice.id });
    expect(await total(alice.id)).toBe(before);
    expect(await db.usageActivityCell.count({ where: { scopeKind: 'user', scopeId: erin.id } })).toBe(0);
  });
});

describe('#5607 the local seat delta P3s at 25b6626e (P3-A to P3-C)', () => {
  it('while a backfill is pending, the cells are read only up to the boundary: reads above it stay raw', async () => {
    await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(0) }]);
    await apply();
    // Above the boundary and below applies_from: a span the pending backfill has not rebuilt yet, so its cell is absent.
    const mid = new Date(Date.now() - 30 * DAY);
    await insert([{ userId: alice.id, memoryId: memX.id, createdAt: mid }]);
    await db.$executeRaw`DELETE FROM usage_activity_cells WHERE cell = hadron_usage_cell(${naive(mid)}::timestamp)`;
    await db.$executeRaw`UPDATE usage_activity_rollup_state SET complete = false, applies_from = ${naive(new Date(RECENT))}::timestamp WHERE id = 1`;
    const got = await getUsageActivity(db, { from: new Date(OLD - DAY), to: new Date(), bucket: 'MONTH', timeZone: 'UTC', userId: alice.id });
    expect(got.reduce((a, r) => a + r.reads, 0)).toBe(2);
  });

  it('a fold that raises the boundary while usageActivity reads leaves no folded read uncounted', async () => {
    await insert([1, 6, 30, 62, 67.2].map((m) => ({ userId: alice.id, memoryId: memX.id, createdAt: old(m) })));
    // The fold commits right after the reader has read the boundary (still null), before it counts.
    let folded = false;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver);
        if (prop !== '$queryRaw') return v;
        return async (q: TemplateStringsArray | { strings?: string[] }, ...rest: unknown[]) => {
          const out = await (v as (...a: unknown[]) => Promise<unknown>).call(target, q, ...rest);
          const text = Array.isArray(q) ? q.join(' ') : (q as { strings?: string[] }).strings?.join(' ') ?? '';
          if (!folded && text.includes('usage_read_fold_state')) {
            folded = true;
            expect((await apply()).rows).toBe(5);
          }
          return out;
        };
      },
    });
    const w = { from: old(5), to: old(67), bucket: 'DAY' as const, timeZone: 'UTC', userId: alice.id };
    const got = await getUsageActivity(racing as typeof db, w);
    expect(folded).toBe(true);
    // The answer a reader gives after the fold, never the short one the stale boundary would give.
    expect(got).toEqual(await getUsageActivity(db, w));
    expect(got).toEqual([{ date: expect.any(String), reads: 5, writes: 0 }]);
  });

  it('the hand-run CLI logs the error class only and exits 1', async () => {
    const { execFile } = await import('node:child_process');
    const res = await new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = execFile(
        'node_modules/.bin/tsx', ['src/modules/analytics/jobs/foldReadUsageEvents.ts'],
        { env: { ...process.env, DATABASE_URL: 'postgresql://fold5607:secretpw5607@127.0.0.1:1/none' }, timeout: 90_000 },
        (_err, stdout, stderr) => resolve({ code: child.exitCode, out: `${stdout}${stderr}` }),
      );
    });
    expect(res.code).toBe(1);
    expect(res.out).toMatch(/^usage_read_fold\.failed error=\w+$/m);
    expect(res.out).not.toContain('secretpw5607');
    expect(res.out).not.toContain('127.0.0.1');
  }, 120_000);
});

// #6010: the guards #5951's seats found unpinned. Each pin passes on main; its proof is the named mutant (recorded on the PR).
describe('#6010 usageActivity guards left unpinned by #5951', () => {
  /** A window cutting the cell [old(-7.55), old(7.45)) at old(5), and reaching old(67). */
  const w = () => ({ from: old(5), to: old(67), bucket: 'DAY' as const, timeZone: 'UTC' });
  const reads = (rows: Array<{ reads: number }>) => rows.reduce((a, r) => a + r.reads, 0);

  // SEC10 AT0.12390.1.11 F1 (M3: drop rawScope from the lateral count; M5: drop its deleted_at filter).
  it('another scope\'s raw read and a soft-deleted read of the caller\'s own in the folded edge cell do not change the folded count', async () => {
    await insert([1, 3].map((m) => ({ userId: alice.id, memoryId: memX.id, createdAt: old(m) })));
    await apply(); // two folded reads of alice in memX, in the from edge cell
    const base = { user: await getUsageActivity(db, { ...w(), userId: alice.id }), mem: await getUsageActivity(db, { ...w(), memoryIds: [memX.id] }) };
    expect(reads(base.user)).toBe(2);
    expect(reads(base.mem)).toBe(2);
    // Raw reads still in that cell: bob's in memX, bob's in memY, and a soft-deleted read of alice's own. Each is before `from`.
    await insert([
      { userId: bob.id, memoryId: memX.id, createdAt: old(2) },
      { userId: bob.id, memoryId: memY.id, createdAt: old(2) },
    ]);
    const [gone] = await insert([{ userId: alice.id, memoryId: memX.id, createdAt: old(4) }]);
    await db.$executeRaw`UPDATE usage_events SET deleted_at = now() WHERE id = ${gone}`;
    expect(reads(await getUsageActivity(db, { ...w(), userId: alice.id }))).toBe(2);
    // memX: the cell also holds bob's live read, which is raw (not folded), so the folded remainder is still alice's two.
    expect(reads(await getUsageActivity(db, { ...w(), memoryIds: [memX.id] }))).toBe(2);
    expect(reads(await getUsageActivity(db, { ...w(), memoryIds: [memY.id] }))).toBe(0);
  });

  // SEC10 AT0.12390.1.11 F2 (M2: drop the GREATEST floor).
  it('a drifted cell holding fewer reads than are still raw never shows a negative folded count', async () => {
    await insert([2, 3, 4].map((m) => ({ userId: alice.id, memoryId: memX.id, createdAt: old(m), tokensIn: 5 }))); // metered: stay raw
    // No read here is foldable (metered), so a run raises no boundary: set it, as a fold of other reads would have.
    expect(await db.$executeRaw`UPDATE usage_read_fold_state SET folded_before = ${naive(new Date(Date.now() - 90 * DAY))}::timestamp WHERE id = 1`).toBe(1);
    expect(await db.$executeRaw`UPDATE usage_activity_cells SET reads = 1 WHERE scope_kind = 'user' AND scope_id = ${alice.id}`).toBe(1); // the cell exists: a no-op here would make the pin vacuous
    const got = await getUsageActivity(db, { from: old(1), to: old(67), bucket: 'DAY', timeZone: 'UTC', userId: alice.id });
    expect(got).toEqual([{ date: expect.any(String), reads: 3, writes: 0 }]); // the three raw reads, and no negative remainder
  });

  // SEC10 F2 (M6: drop the ROLLUP_MIN_MS floor on the first whole cell) and LOCAL AT0.12390.1.9 F1 (MF: drop it from wholeBeforeFold).
  describe('a cell before 1990 is never answered from the cells', () => {
    const PRE = Math.floor(Date.UTC(1985, 5, 1, 12) / ROLLUP_CELL_MS) * ROLLUP_CELL_MS;
    it('the cell used is before the trusted floor', () => expect(PRE).toBeLessThan(ROLLUP_MIN_MS));
    const drift = async (userId: string) => {
      await insert([{ userId, memoryId: memX.id, createdAt: new Date(PRE + 2 * MIN) }]);
      expect(await db.$executeRaw`UPDATE usage_read_fold_state SET folded_before = ${naive(new Date(Date.now() - 90 * DAY))}::timestamp WHERE id = 1`).toBe(1);
      expect(await db.$executeRaw`UPDATE usage_activity_cells SET reads = reads + 5 WHERE scope_kind = 'user' AND scope_id = ${userId}`).toBe(1); // the pre-1990 cell exists and drifts
    };
    it('a window cutting the cell counts the raw read, not the drifted cell (MF)', async () => {
      await drift(alice.id);
      const got = await getUsageActivity(db, { from: new Date(PRE + MIN), to: new Date(PRE + 5 * MIN), bucket: 'DAY', timeZone: 'UTC', userId: alice.id });
      expect(got).toEqual([{ date: expect.any(String), reads: 1, writes: 0 }]);
    });
    it('a window over whole cells counts the raw read, not the drifted cell (M6)', async () => {
      await drift(alice.id);
      const got = await getUsageActivity(db, { from: new Date(PRE - ROLLUP_CELL_MS), to: new Date(PRE + 3 * ROLLUP_CELL_MS), bucket: 'DAY', timeZone: 'UTC', userId: alice.id });
      expect(got).toEqual([{ date: expect.any(String), reads: 1, writes: 0 }]);
    });
  });
});

// BLIND AT0.12390.1.13 F1 (Dara): the hand-run CLI's three failure points, each class only and exit 1.
describe('#6010 the hand-run CLI failure classes', () => {
  const run = async (env: Record<string, string>, preload?: string) => {
    const { execFile } = await import('node:child_process');
    return new Promise<{ code: number | null; out: string }>((resolve) => {
      const child = execFile(
        'node_modules/.bin/tsx', [...(preload ? ['--import', preload] : []), 'src/modules/analytics/jobs/foldReadUsageEvents.ts'],
        { env: { ...process.env, ...env }, timeout: 90_000 },
        (_err, stdout, stderr) => resolve({ code: child.exitCode, out: `${stdout}${stderr}` }),
      );
    });
  };

  it('a client import that throws logs the class only and exits 1, with no connection text', async () => {
    // An invalid pool setting makes loading the client throw (poolDatasourceUrl), before any connection.
    const res = await run({ DATABASE_URL: 'postgresql://fold6010:secretpw6010@127.0.0.1:1/none', DB_POOL_CONNECTION_LIMIT: 'bogus' });
    expect(res.code).toBe(1);
    expect(res.out.trim()).toBe('usage_read_fold.failed error=Error');
  }, 120_000);

  it('a disconnect that throws after a good run logs the class only and exits 1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fold6010-'));
    try {
      const pre = join(dir, 'pre.mjs');
      writeFileSync(pre, [
        "import { pathToFileURL } from 'node:url';",
        `const { PrismaClient } = await import(pathToFileURL(${JSON.stringify(process.cwd() + '/src/generated/prisma/index.js')}).href);`,
        "PrismaClient.prototype.$disconnect = async function () { throw new TypeError('secretpw6010 disconnect'); };",
      ].join('\n'));
      const res = await run({ DATABASE_URL: process.env.DATABASE_URL! }, pre);
      expect(res.code).toBe(1);
      const lines = res.out.trim().split('\n');
      expect(JSON.parse(lines[0])).toMatchObject({ dryRun: true }); // the fold itself ran
      expect(lines.slice(1)).toEqual(['usage_read_fold.failed error=TypeError']);
      expect(res.out).not.toContain('secretpw6010');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});
