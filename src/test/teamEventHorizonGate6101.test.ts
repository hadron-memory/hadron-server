/**
 * #6101: the horizon gate (src/test/teamEventHorizon.ts). A large move held one transaction open for about a minute
 * and, because the horizon is instance-wide, stalled other workers' horizon waits past their 20 s budget. These pins
 * hold the gate's contract without depending on the instance being quiet: they assert lock ordering and the guarded
 * transaction's commit status, never the horizon itself.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  acquireTeamEventHorizonGate,
  HORIZON_GATE_WAIT_MS,
  useTeamEventHorizonGate,
  withLongTransactionGate,
} from './teamEventHorizon.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A transaction in this worker's database that stays open for `holdMs`, as the large moves' does. */
async function longTransaction(events: string[], holdMs: number, opened?: () => void): Promise<string> {
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  await pg.connect();
  try {
    await pg.query('BEGIN');
    const { rows } = await pg.query<{ x: string }>('SELECT pg_current_xact_id()::text AS x');
    events.push('long transaction open');
    opened?.();
    await sleep(holdMs);
    await pg.query('COMMIT');
    events.push('long transaction committed');
    return rows[0].x;
  } finally {
    await pg.end();
  }
}

describe('#6101 the horizon gate', () => {
  it('a horizon file asking while a long transaction runs gets the gate only after that transaction committed', async () => {
    const events: string[] = [];
    let opened!: () => void;
    const isOpen = new Promise<void>((resolve) => { opened = resolve; });
    const mover = withLongTransactionGate(() => longTransaction(events, 1500, opened));
    await isOpen;
    const release = await acquireTeamEventHorizonGate('shared');
    try {
      events.push('horizon file in');
      const xid = await mover;
      const probe = new Client({ connectionString: process.env.DATABASE_URL });
      await probe.connect();
      try {
        const { rows } = await probe.query<{ s: string }>('SELECT pg_xact_status($1::xid8) AS s', [xid]);
        expect(rows[0].s).toBe('committed');
      } finally {
        await probe.end();
      }
    } finally {
      await release();
    }
    expect(events).toEqual(['long transaction open', 'long transaction committed', 'horizon file in']);
  }, HORIZON_GATE_WAIT_MS);

  it('a long transaction does not start while a horizon file holds the gate', async () => {
    const events: string[] = [];
    const release = await acquireTeamEventHorizonGate('shared');
    let mover: Promise<string>;
    try {
      mover = withLongTransactionGate(() => longTransaction(events, 10));
      await sleep(500);
      expect(events).toEqual([]);
      events.push('horizon file out');
    } finally {
      await release();
    }
    await mover;
    expect(events).toEqual(['horizon file out', 'long transaction open', 'long transaction committed']);
  }, HORIZON_GATE_WAIT_MS);

  describe('inside a file that holds the gate shared', () => {
    useTeamEventHorizonGate();
    it('refuses a long transaction, which would wait on the file itself', async () => {
      let ran = false;
      await expect(withLongTransactionGate(async () => { ran = true; })).rejects.toThrow(/holds the horizon gate shared/);
      expect(ran).toBe(false);
    });
  });
});

describe('#6101 every file that waits on the horizon holds the gate', () => {
  const root = join(import.meta.dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.test.ts')) files.push(path);
    }
  };
  walk(root);
  /** Stub clients and a zero budget: it never waits on the instance's horizon (its header says why). */
  const EXEMPT = new Set(['test/teamEventHorizon5165.test.ts', 'test/teamEventHorizonGate6101.test.ts']);
  const read = (path: string) => readFileSync(path, 'utf8');
  const waits = (text: string) => /\b(settleTeamEventHorizon|settledTeamEventQueries)\(/.test(text);

  it('finds the horizon files (the scan is not empty)', () => {
    expect(files.filter((f) => waits(read(f))).length).toBeGreaterThan(20);
  });

  it('calls useTeamEventHorizonTimeout() in each of them', () => {
    const missing = files
      .filter((f) => !EXEMPT.has(relative(root, f)))
      .filter((f) => { const t = read(f); return waits(t) && !/\buseTeamEventHorizon(Timeout|Gate)\(\)/.test(t); })
      .map((f) => relative(root, f));
    expect(missing).toEqual([]);
  });

  it('never opens a long transaction under the gate in one of them', () => {
    const both = files
      .filter((f) => !EXEMPT.has(relative(root, f)))
      .filter((f) => { const t = read(f); return /\bwithLongTransactionGate\(/.test(t) && /\buseTeamEventHorizon(Timeout|Gate)\(\)/.test(t); })
      .map((f) => relative(root, f));
    expect(both).toEqual([]);
  });
});
