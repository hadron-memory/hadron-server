/**
 * #5024 (Billing A15, hrn:node:hadronmemory.com:specs:cor:dmo:170:06): "cost histories show the original cost and the correction
 * side by side". The reads behind `UsageEvent.correctedCostMicroCents` and `AppRun.correctedCostMicroCents`.
 *
 * A list page resolves one field per row, so a query per row would be an N+1 (the repo has no DataLoader, see SESSION_INCLUDE).
 * Every row of a page asks inside one tick of the event loop; the first ask schedules one query for the ids asked so far, and
 * the rest wait on it. The batch is keyed on the request's context object, so one request never reads another's, and is dropped
 * when it fires, so a later field starts a new one. Read-only; no gate of its own: the parent read has already authorized the
 * row, and a corrected cost is a volume figure that names no person.
 */
import type { PrismaClient } from '../../../../generated/prisma/index.js';

type Db = Pick<PrismaClient, '$queryRaw'>;
type Batch<T> = { ids: Set<string>; result: Promise<Map<string, T>> };

function batcher<T>(fetch: (db: Db, ids: string[]) => Promise<Map<string, T>>) {
  const open = new WeakMap<object, Batch<T>>();
  return (key: object, db: Db, id: string): Promise<T | null> => {
    let batch = open.get(key);
    if (!batch) {
      const ids = new Set<string>();
      const created: Batch<T> = {
        ids,
        result: Promise.resolve().then(() => {
          open.delete(key);
          return fetch(db, [...ids]);
        }),
      };
      open.set(key, created);
      batch = created;
    }
    batch.ids.add(id);
    return batch.result.then((m) => m.get(id) ?? null);
  };
}

/** A unit's newest correction's cost, if it has one. */
export const newestCorrectedCost = batcher<bigint>(async (db, ids) => {
  const rows = await db.$queryRaw<{ usage_event_id: string; cost: string }[]>`
    SELECT DISTINCT ON (usage_event_id) usage_event_id, corrected_cost_micro_cents::text AS cost
    FROM usage_cost_corrections WHERE usage_event_id = ANY(${ids}::text[])
    ORDER BY usage_event_id, seq DESC`;
  return new Map(rows.map((r) => [r.usage_event_id, BigInt(r.cost)]));
});

/**
 * What a run's units' corrections add to its recorded cost: per unit, the newest corrected cost minus the original cost, summed
 * (gate ruling 1: the run's corrected cost is its counter plus this). A run none of whose units was corrected has no entry.
 */
export const runCorrectionDelta = batcher<bigint>(async (db, ids) => {
  const rows = await db.$queryRaw<{ run_id: string; delta: string }[]>`
    SELECT ue.app_run_id AS run_id, sum(nc.corrected_cost_micro_cents - coalesce(ue.cost_micro_cents, 0))::text AS delta
    FROM usage_events ue
    JOIN LATERAL (
      SELECT k.corrected_cost_micro_cents FROM usage_cost_corrections k WHERE k.usage_event_id = ue.id ORDER BY k.seq DESC LIMIT 1
    ) nc ON true
    WHERE ue.app_run_id = ANY(${ids}::text[])
    GROUP BY ue.app_run_id`;
  return new Map(rows.map((r) => [r.run_id, BigInt(r.delta)]));
});
