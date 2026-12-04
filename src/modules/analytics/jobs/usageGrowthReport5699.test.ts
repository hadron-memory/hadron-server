import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';

const captureMock = vi.hoisted(() => vi.fn());
vi.mock('@sentry/node', () => ({ captureMessage: captureMock, flush: vi.fn(async () => true) }));

import {
  readUsageGrowth,
  runUsageGrowthReport,
  newUsageGrowthState,
  resetUsageGrowthWarningsForTests,
  startUsageGrowthReportLoop,
  KNOWN_USAGE_TYPES,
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

  it('a well-formed but unknown label (an id, a token) is folded into other; only known kinds are named', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const at = new Date(NOW.getTime() - H);
    const sensitive = ['usr_01a2b3c4d5e6f7a8b9c0', 'hdr_user_abcdef0123456789', 'node-01a23172768074fb', 'x'.repeat(40)];
    for (const t of sensitive) await seed(t, at, 1);
    await seed('write', at, 2);
    await seed('embedding', at, 1);
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    const line = lastLine(log);
    for (const t of sensitive) expect(line).not.toContain(t);
    expect(line).toMatch(/ types_24h=embedding:1,write:2,other:4 /);
    expect(line).toMatch(/ rows_24h=7 /);
  });

  it('every known kind is named, sorted by name, and the list cannot grow past them', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const at = new Date(NOW.getTime() - H);
    const known = [...KNOWN_USAGE_TYPES];
    for (const t of known) await seed(t, at, 1);
    for (let i = 0; i < 30; i++) await seed(`k${i}`, at, 1);
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    const listed = /types_24h=(\S+)/.exec(lastLine(log))?.[1].split(',') ?? [];
    expect(listed).toEqual([...[...known].sort().map((t) => `${t}:1`), 'other:30']);
    expect(known).toEqual(
      expect.arrayContaining(['read', 'write', 'action-run', 'edge-traversal', 'session-summary', 'app-run', 'embedding']),
    );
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

describe('nothing caller-written or error text reaches Sentry or the failure lines', () => {
  it('the Sentry message is the fixed string, whatever the type labels are', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seed('a b\nforged', new Date(NOW.getTime() - H), 1);
    process.env.USAGE_GROWTH_ALARM_DB_BYTES = '1';
    await runUsageGrowthReport(db, newUsageGrowthState(), NOW);
    expect(captureMock).toHaveBeenCalledTimes(1);
    expect(captureMock.mock.calls[0][0]).toBe('Database size is over the usage growth alarm threshold');
  });

  it('a failed run logs the error class only, never the message', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.env.NODE_ENV = 'production';
    delete process.env.DISABLE_USAGE_GROWTH_REPORT;
    const failing = {
      $queryRaw: vi.fn(async () => {
        throw new RangeError('connect postgres://holger:pw@db.internal:5432/hadron SELECT secret');
      }),
    } as unknown as typeof db;
    vi.useFakeTimers();
    try {
      expect(startUsageGrowthReportLoop(failing, { initialDelayMs: 1, intervalMs: 60_000 })).not.toBeNull();
      await vi.advanceTimersByTimeAsync(5);
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
    const lines = err.mock.calls.map((c) => c.map(String).join(' '));
    expect(lines).toEqual(['usage_growth.report_failed error=RangeError']);
  });
});
