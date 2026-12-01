import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb } from '../test/helpers.js';
import { generateId } from '../lib/id.js';

const captureMock = vi.hoisted(() => vi.fn());
vi.mock('@sentry/node', () => ({ captureMessage: captureMock, flush: vi.fn(async () => true) }));

import {
  readUsageGrowth,
  runUsageGrowthReport,
  newUsageGrowthState,
  resetUsageGrowthWarningsForTests,
} from './usageGrowthReport.js';

// #5699: follow-ups to the #5608 report from #5677's seats (items 1, 2, 6, 7 and 9 in part are pinned here).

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

const lastLine = (spy: { mock: { calls: unknown[][] } }): string => String(spy.mock.calls.at(-1)?.[0]);

describe('item 1: the alarm compares the database size, not the table size', () => {
  it('fires for a threshold between the table bytes and the database bytes', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed('read', new Date(NOW.getTime() - H), 3);
    const probe = await readUsageGrowth(db, NOW);
    expect(probe.databaseBytes).toBeGreaterThan(probe.tableBytes + 2);
    const between = Math.floor((probe.tableBytes + probe.databaseBytes) / 2);
    process.env.USAGE_GROWTH_ALARM_DB_BYTES = String(between);
    const r = await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    expect(r.alarmSent).toBe(true);
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][1].extra.databaseBytes).toBeGreaterThanOrEqual(between);
  });
});

describe('item 2: a failed capture does not spend the day, and is logged by error class only', () => {
  it('a throwing capture leaves the day unspent: the next run the same UTC day alarms', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.USAGE_GROWTH_ALARM_DB_BYTES = '1';
    captureMock.mockImplementationOnce(() => {
      throw new TypeError('secret https://user:pw@sentry.example/1 /var/lib/private');
    });
    const state = newUsageGrowthState();
    const first = await runUsageGrowthReport(db, state, NOW);
    expect(first.alarmSent).toBe(false);
    expect(state.alarmDay).toBeNull();
    const second = await runUsageGrowthReport(db, state, new Date(NOW.getTime() + H));
    expect(second.alarmSent).toBe(true);
    expect(state.alarmDay).toBe('2026-11-30');
    expect(captureMock).toHaveBeenCalledTimes(2);

    const lines = warn.mock.calls.map((c) => c.map(String).join(' '));
    const failed = lines.filter((l) => l.includes('usage_growth.alarm_failed'));
    expect(failed).toEqual(['usage_growth.alarm_failed error=TypeError']);
    for (const l of lines) {
      expect(l).not.toMatch(/secret|sentry\.example|private|pw@/);
    }
  });

  it('a thrown non-Error, or an error class name outside the plain charset, logs a fixed class', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.USAGE_GROWTH_ALARM_DB_BYTES = '1';
    class Forged extends Error {}
    Object.defineProperty(Forged, 'name', { value: 'x y\nusage_growth.report table_bytes=1' });
    captureMock.mockImplementationOnce(() => {
      throw 'a string value';
    });
    captureMock.mockImplementationOnce(() => {
      throw new Forged('m');
    });
    const state = newUsageGrowthState();
    await runUsageGrowthReport(db, state, NOW);
    await runUsageGrowthReport(db, state, NOW);
    const failed = warn.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('alarm_failed'));
    expect(failed).toEqual(['usage_growth.alarm_failed error=unknown', 'usage_growth.alarm_failed error=unknown']);
  });
});

describe('item 6: the growth field names what it measures', () => {
  it('logs table_bytes_since_last, not the bare bytes_since_last', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const state = newUsageGrowthState();
    await runUsageGrowthReport(db, state, NOW);
    expect(lastLine(log)).toMatch(/ table_bytes_since_last=unknown /);
    expect(lastLine(log)).not.toMatch(/ bytes_since_last=/);
    await runUsageGrowthReport(db, state, new Date(NOW.getTime() + 24 * H));
    expect(lastLine(log)).toMatch(/ table_bytes_since_last=-?\d+ /);
  });
});

describe('item 7: caller-written type labels cannot forge the report line', () => {
  it('a label with a space or newline is folded into other, and the line stays one line', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const forged = 'a b\nusage_growth.report table_bytes=1';
    await seed(forged, new Date(NOW.getTime() - H), 2);
    await seed('read', new Date(NOW.getTime() - H), 3);
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    const line = lastLine(log);
    expect(line).not.toContain('\n');
    expect(line).not.toContain('a b');
    expect(line.match(/usage_growth\.report/g)).toHaveLength(1);
    expect(line.match(/table_bytes=/g)).toHaveLength(1);
    expect(line).toMatch(/ types_24h=read:3,other:2 /);
    expect(line).toMatch(/ rows_24h=5 /);
  });

  it('labels over 40 characters or outside [A-Za-z0-9._-] go to other; allowed ones are logged as is', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const at = new Date(NOW.getTime() - H);
    await seed('x'.repeat(40), at, 1);
    await seed('y'.repeat(41), at, 1);
    await seed('a.b_c-D9', at, 1);
    for (const bad of ['a=b', 'a,b', 'a:b', 'é', '', 'a\tb']) await seed(bad, at, 1);
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    const line = lastLine(log);
    expect(line).toMatch(new RegExp(` types_24h=a\\.b_c-D9:1,${'x'.repeat(40)}:1,other:7 `));
    expect(line).toMatch(/ rows_24h=9 /);
  });

  it('at most 20 labels are listed, the most frequent first chosen; the rest fold into other with exact totals', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const at = new Date(NOW.getTime() - H);
    // 22 allowed labels: t00 and t01 get 1 row each, t02..t21 get 2 rows each. By name t00 and t01 sort first, so
    // listing by name instead of by frequency would keep them and drop t20 and t21.
    for (let i = 0; i < 22; i++) await seed(`t${String(i).padStart(2, '0')}`, at, i < 2 ? 1 : 2);
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    const line = lastLine(log);
    const listed = /types_24h=(\S+)/.exec(line)?.[1].split(',') ?? [];
    expect(listed).toHaveLength(21);
    expect(listed.at(-1)).toBe('other:2');
    expect(listed.slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, i) => `t${String(i + 2).padStart(2, '0')}:2`));
    expect(line).toMatch(/ rows_24h=42 /);
  });

  it('a valid label spelled other adds to the bucket rather than appearing twice', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const at = new Date(NOW.getTime() - H);
    await seed('other', at, 2);
    await seed('a b', at, 1);
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    expect(lastLine(log)).toMatch(/ types_24h=other:3 /);
  });
});
