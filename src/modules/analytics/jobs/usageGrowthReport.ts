/**
 * usageGrowthReport — the daily usage-event table size and growth report, with one optional size alarm
 * (#5608, refs #1443; Holger's option-3 ruling, 2026-11-29).
 *
 * Nobody saw `usage_events` growth until the disk was tight. Once a day (first run after 5 minutes) this logs ONE
 * line, `usage_growth.report`, of numbers only: the table's total and index bytes, the database's bytes, the
 * estimated row count (`reltuples`, never COUNT), the rows by event type for the last 24 hours and 7 days (a
 * `created_at` index range), the size of `usage_activity_cells`, and the change in table bytes since the previous
 * run (`table_bytes_since_last`, `unknown` on the first run after a boot). The per-type counts are platform-level
 * aggregates: no memory, user or node appears in them.
 *
 * The type labels are caller-written (`UsageEventInput.type` is a free string, cor:dmo:080:02), so the line lists only
 * the known kinds (KNOWN_USAGE_TYPES) and counts every other row in one `other` bucket: no caller-written text reaches
 * the line, so a label can neither forge a field or a second line nor carry an id or token, and the totals stay
 * exact (#5699).
 *
 * Read-only: three plain SELECTs, nothing above ACCESS SHARE, no row written, no usage event recorded. Deliberately
 * NOT on `/health` or `/ready` (cor:api:270:01: a failing check would pull containers from routing); remaining disk
 * stays host monitoring.
 *
 * The alarm: `USAGE_GROWTH_ALARM_DB_BYTES`, a positive plain integer. Unset means no alarm; an invalid value also
 * means none, with one warn line per process that never echoes it. Above it, one Sentry warning per UTC day
 * (tag `usage.growth`, numbers only). The day is spent only by a capture that returned; a capture that throws logs
 * `usage_growth.alarm_failed error=<class>` (the error's class name, never its message) and the next run tries again
 * (#5699). The day lives in the process, so each server process alarms on its own, and a restart alarms again.
 * `DISABLE_USAGE_GROWTH_REPORT=true` disables the loop; it is skipped under `NODE_ENV=test`.
 *
 * Run one report by hand (Sentry is initialised only through `src/composition/instrument.ts`, so a bare hand run logs the line
 * and sends no alarm):
 *   tsx src/jobs/usageGrowthReport.ts
 */

import * as Sentry from '@sentry/node';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { isProcessEntry } from '../../../shared/jobs/isProcessEntry.js';

export const USAGE_GROWTH_TAG = 'usage.growth';
export const USAGE_GROWTH_ALARM_ENV = 'USAGE_GROWTH_ALARM_DB_BYTES';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface UsageGrowthReport {
  tableBytes: number;
  indexBytes: number;
  databaseBytes: number;
  estimatedRows: number;
  activityCellsBytes: number;
  rowsByType24h: Record<string, number>;
  rowsByType7d: Record<string, number>;
}

/** What a process remembers between runs: the last table size, and the UTC day of the last alarm. */
export interface UsageGrowthState {
  lastTableBytes: number | null;
  alarmDay: string | null;
}

export const newUsageGrowthState = (): UsageGrowthState => ({ lastTableBytes: null, alarmDay: null });

let warned = false;

/** Test seam: forget that the invalid-threshold warning was given. */
export function resetUsageGrowthWarningsForTests(): void {
  warned = false;
}

/** The alarm threshold in bytes, or null for no alarm. See the module comment for the fallback rule. */
export function usageGrowthAlarmThreshold(): number | null {
  const raw = process.env[USAGE_GROWTH_ALARM_ENV];
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (/^[0-9]{1,15}$/.test(trimmed)) {
    const n = Number(trimmed);
    if (n >= 1) return n;
  }
  if (!warned) {
    warned = true;
    console.warn(`usage_growth_alarm_env_invalid: ${USAGE_GROWTH_ALARM_ENV} must be a positive integer; no alarm`);
  }
  return null;
}

const num = (v: unknown): number => Number(v ?? 0);

async function countsByType(db: PrismaClient, since: Date): Promise<Record<string, number>> {
  const rows = await db.$queryRaw<{ type: string; n: bigint }[]>`
    SELECT type, COUNT(*)::bigint AS n FROM usage_events WHERE created_at >= ${since} GROUP BY type ORDER BY type`;
  return Object.fromEntries(rows.map((r) => [r.type, num(r.n)]));
}

/** Read the sizes and counts. Plain SELECTs only. */
export async function readUsageGrowth(db: PrismaClient, now: Date = new Date()): Promise<UsageGrowthReport> {
  const sizes = await db.$queryRaw<
    { table_bytes: bigint; index_bytes: bigint; db_bytes: bigint; est_rows: number; cells_bytes: bigint }[]
  >`SELECT pg_total_relation_size('usage_events')::bigint AS table_bytes,
           pg_indexes_size('usage_events')::bigint AS index_bytes,
           pg_database_size(current_database())::bigint AS db_bytes,
           (SELECT reltuples::float8 FROM pg_class WHERE oid = 'usage_events'::regclass) AS est_rows,
           pg_total_relation_size('usage_activity_cells')::bigint AS cells_bytes`;
  const s = sizes[0];
  return {
    tableBytes: num(s?.table_bytes),
    indexBytes: num(s?.index_bytes),
    databaseBytes: num(s?.db_bytes),
    // reltuples is -1 before the first VACUUM/ANALYZE of a table; report 0 rather than a negative count.
    estimatedRows: Math.max(0, Math.round(num(s?.est_rows))),
    activityCellsBytes: num(s?.cells_bytes),
    rowsByType24h: await countsByType(db, new Date(now.getTime() - DAY_MS)),
    rowsByType7d: await countsByType(db, new Date(now.getTime() - 7 * DAY_MS)),
  };
}

const total = (m: Record<string, number>): number => Object.values(m).reduce((a, b) => a + b, 0);

/**
 * The usage-event kinds the report line names (#5699). The five kinds cor:dmo:080:02 documents, and the four the
 * server writes itself (`app-run`, `ai-config-test`, `ai-config-test-chat` and `embedding`, through `recordLlmUsage`).
 * `type` stays a free string; a kind missing here is still counted, in `other`. Add a kind here when the server
 * starts writing it.
 */
export const KNOWN_USAGE_TYPES: ReadonlySet<string> = new Set([
  'read',
  'write',
  'action-run',
  'edge-traversal',
  'session-summary',
  'app-run',
  'ai-config-test',
  'ai-config-test-chat',
  'embedding',
]);
const OTHER_TYPE = 'other';

/**
 * The `types_*` field of the line: the known kinds present, sorted by name, then `other` with every remaining row.
 * A caller-written label never reaches the line (#5699, cor:dmo:080:02).
 */
const typesText = (m: Record<string, number>): string => {
  let other = 0;
  const known: [string, number][] = [];
  for (const [t, n] of Object.entries(m)) {
    if (KNOWN_USAGE_TYPES.has(t)) known.push([t, n]);
    else other += n;
  }
  known.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const parts = known.map(([t, n]) => `${t}:${n}`);
  if (other > 0) parts.push(`${OTHER_TYPE}:${other}`);
  return parts.join(',') || 'none';
};

/** The class name of a thrown value for a log line: a plain identifier, else `unknown`. Never the message (#5699). */
const errorClass = (err: unknown): string => {
  const name = err instanceof Error ? err.constructor.name : '';
  return /^[A-Za-z0-9_]{1,40}$/.test(name) ? name : 'unknown';
};

/** One run: read, log the line, raise the alarm when due. Never writes. */
export async function runUsageGrowthReport(
  db: PrismaClient,
  state: UsageGrowthState,
  now: Date = new Date(),
): Promise<{ report: UsageGrowthReport; line: string; alarmSent: boolean }> {
  const report = await readUsageGrowth(db, now);
  const rows7d = total(report.rowsByType7d);
  const since = state.lastTableBytes === null ? 'unknown' : String(report.tableBytes - state.lastTableBytes);
  state.lastTableBytes = report.tableBytes;
  const line =
    `usage_growth.report table_bytes=${report.tableBytes} index_bytes=${report.indexBytes} ` +
    `db_bytes=${report.databaseBytes} est_rows=${report.estimatedRows} cells_bytes=${report.activityCellsBytes} ` +
    `rows_24h=${total(report.rowsByType24h)} rows_7d=${rows7d} rows_per_day_7d=${Math.round(rows7d / 7)} ` +
    `table_bytes_since_last=${since} types_24h=${typesText(report.rowsByType24h)} types_7d=${typesText(report.rowsByType7d)}`;
  console.log(line);

  let alarmSent = false;
  const threshold = usageGrowthAlarmThreshold();
  const day = now.toISOString().slice(0, 10);
  if (threshold !== null && report.databaseBytes >= threshold && state.alarmDay !== day) {
    try {
      Sentry.captureMessage('Database size is over the usage growth alarm threshold', {
        level: 'warning',
        tags: { [USAGE_GROWTH_TAG]: 'true' },
        fingerprint: [USAGE_GROWTH_TAG],
        extra: {
          thresholdBytes: threshold,
          databaseBytes: report.databaseBytes,
          tableBytes: report.tableBytes,
          indexBytes: report.indexBytes,
          rows7d,
        },
      });
      // Spend the day only on a capture that returned, so a failed one is retried by the next run (#5699).
      state.alarmDay = day;
      alarmSent = true;
    } catch (err) {
      // An alarm must not break the report. The class name only: a message can carry a DSN, URL or path.
      console.warn(`usage_growth.alarm_failed error=${errorClass(err)}`);
    }
  }
  return { report, line, alarmSent };
}

/**
 * Start the recurring report (first run after 5 minutes, then daily). Returns the initial timer, or null when
 * it does not start (NODE_ENV=test, DISABLE_USAGE_GROWTH_REPORT=true).
 */
export function startUsageGrowthReportLoop(
  db: PrismaClient,
  options: { intervalMs?: number; initialDelayMs?: number } = {},
): NodeJS.Timeout | null {
  if (process.env.NODE_ENV === 'test') return null;
  if (process.env.DISABLE_USAGE_GROWTH_REPORT === 'true') {
    console.warn('usage_growth_report.disabled');
    return null;
  }
  const intervalMs = options.intervalMs ?? DAY_MS;
  const initialDelayMs = options.initialDelayMs ?? 5 * 60 * 1000;
  const state = newUsageGrowthState();
  const run = async () => {
    try {
      await runUsageGrowthReport(db, state);
    } catch (err) {
      // The class name only: a database error's message can carry connection or query text (#5699).
      console.error(`usage_growth.report_failed error=${errorClass(err)}`);
    }
  };
  return setTimeout(() => {
    void run();
    setInterval(run, intervalMs).unref();
  }, initialDelayMs).unref();
}

if (isProcessEntry(import.meta.url)) {
  const { db } = await import('../../../shared/integrations/db/client.js');
  try {
    await runUsageGrowthReport(db, newUsageGrowthState());
  } finally {
    // Deliver a queued alarm before exit (a no-op when Sentry is not initialised), then release the pool (#5699).
    await Sentry.flush(2000).catch(() => false);
    await db.$disconnect();
  }
}
