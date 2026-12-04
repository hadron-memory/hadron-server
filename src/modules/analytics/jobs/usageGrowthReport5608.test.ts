import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';

const captureMock = vi.hoisted(() => vi.fn());
vi.mock('@sentry/node', () => ({ captureMessage: captureMock }));

import {
  readUsageGrowth,
  runUsageGrowthReport,
  newUsageGrowthState,
  usageGrowthAlarmThreshold,
  resetUsageGrowthWarningsForTests,
  startUsageGrowthReportLoop,
  USAGE_GROWTH_TAG,
} from './usageGrowthReport.js';

const NOW = new Date('2026-11-30T12:00:00Z');
const H = 60 * 60 * 1000;

async function seed(type: string, createdAt: Date, n = 1) {
  await db.usageEvent.createMany({ data: Array.from({ length: n }, () => ({ id: generateId(), type, createdAt })) });
}

const saved = { ...process.env };
beforeEach(async () => {
  await cleanDb(db);
  captureMock.mockReset();
  resetUsageGrowthWarningsForTests();
  delete process.env.USAGE_GROWTH_ALARM_DB_BYTES;
});
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
});

describe('readUsageGrowth (#5608 acceptance 1)', () => {
  it('returns sizes and per-type counts for 24 h and 7 days from created_at ranges', async () => {
    await seed('read', new Date(NOW.getTime() - 1 * H), 3);
    await seed('write', new Date(NOW.getTime() - 30 * H), 2);
    await seed('sync', new Date(NOW.getTime() - 5 * 24 * H), 4);
    await seed('read', new Date(NOW.getTime() - 10 * 24 * H), 5);
    const r = await readUsageGrowth(db, NOW);
    expect(r.tableBytes).toBeGreaterThan(0);
    expect(r.indexBytes).toBeGreaterThan(0);
    expect(r.databaseBytes).toBeGreaterThan(r.tableBytes);
    expect(r.activityCellsBytes).toBeGreaterThanOrEqual(0);
    expect(typeof r.estimatedRows).toBe('number');
    expect(r.rowsByType24h).toEqual({ read: 3 });
    expect(r.rowsByType7d).toEqual({ read: 3, sync: 4, write: 2 });
  });

  it('writes no rows and records no usage event', async () => {
    await seed('read', new Date(NOW.getTime() - H));
    const before = await db.usageEvent.count();
    await readUsageGrowth(db, NOW);
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    expect(await db.usageEvent.count()).toBe(before);
  });
});

describe('runUsageGrowthReport log line (#5608)', () => {
  it('logs usage_growth.report with numbers only and unknown change on the first run, then the change', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed('read', new Date(NOW.getTime() - H), 2);
    const state = newUsageGrowthState();
    await runUsageGrowthReport(db, state, NOW);
    const first = String(log.mock.calls.at(-1)?.[0]);
    expect(first).toMatch(/^usage_growth\.report /);
    expect(first).toMatch(/table_bytes=\d+/);
    expect(first).toMatch(/db_bytes=\d+/);
    expect(first).toMatch(/rows_7d=2/);
    expect(first).toMatch(/ table_bytes_since_last=unknown /);
    await runUsageGrowthReport(db, state, new Date(NOW.getTime() + 24 * H));
    const second = String(log.mock.calls.at(-1)?.[0]);
    expect(second).toMatch(/ table_bytes_since_last=-?\d+ /);
  });
});

describe('the size alarm (#5608 acceptance 2)', () => {
  it('never fires when the threshold is unset', async () => {
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('fires once per UTC day above the threshold, with numbers only and the usage.growth tag', async () => {
    process.env.USAGE_GROWTH_ALARM_DB_BYTES = '1';
    const state = newUsageGrowthState();
    const a = await runUsageGrowthReport(db, state, NOW);
    expect(a.alarmSent).toBe(true);
    const b = await runUsageGrowthReport(db, state, new Date(NOW.getTime() + H));
    expect(b.alarmSent).toBe(false);
    expect(captureMock).toHaveBeenCalledTimes(1);
    const [, ctx] = captureMock.mock.calls[0];
    expect(ctx.level).toBe('warning');
    expect(ctx.tags[USAGE_GROWTH_TAG]).toBe('true');
    for (const v of Object.values(ctx.extra)) expect(typeof v).toBe('number');
    const c = await runUsageGrowthReport(db, state, new Date(NOW.getTime() + 13 * H));
    expect(c.alarmSent).toBe(true);
  });

  it('does not fire below the threshold', async () => {
    process.env.USAGE_GROWTH_ALARM_DB_BYTES = '999999999999999';
    const r = await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    expect(r.alarmSent).toBe(false);
    expect(captureMock).not.toHaveBeenCalled();
  });

  it('an invalid value means no alarm and warns once, never echoing the value', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const bad of ['abc', '0', '-5', '1.5', '1e9', '0x10', '']) {
      process.env.USAGE_GROWTH_ALARM_DB_BYTES = bad;
      expect(usageGrowthAlarmThreshold()).toBeNull();
    }
    process.env.USAGE_GROWTH_ALARM_DB_BYTES = ' 500 ';
    expect(usageGrowthAlarmThreshold()).toBe(500);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('USAGE_GROWTH_ALARM_DB_BYTES');
    expect(lines[0]).not.toMatch(/abc/);
  });
});

describe('the loop (#5608 acceptance 4)', () => {
  it('does not start under test or with the flag set', () => {
    expect(startUsageGrowthReportLoop(db)).toBeNull();
    process.env.NODE_ENV = 'production';
    process.env.DISABLE_USAGE_GROWTH_REPORT = 'true';
    expect(startUsageGrowthReportLoop(db)).toBeNull();
  });
});
