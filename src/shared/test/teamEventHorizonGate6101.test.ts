/**
 * #6101: the horizon gate (src/test/teamEventHorizon.ts). A large move held one transaction open for about a minute
 * and, because the horizon is instance-wide, stalled other workers' horizon waits past their 20 s budget. These pins
 * hold the gate's contract without depending on the instance being quiet: they assert lock ordering and the guarded
 * transaction's commit status, never the horizon itself.
 *
 * Each pin runs the gate's code on a key of its own (`pinGate`): on the real key, the horizon files running in
 * parallel hold the gate shared for 25-30 s each, and a pin's short exclusive wait lost to them (Babaya on #6119).
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  acquireTeamEventHorizonGate,
  HORIZON_GATE_WAIT_MS,
  LONG_TRANSACTION_GATE_WAIT_MS,
  useTeamEventHorizonGate,
  withLongTransactionGate,
} from './teamEventHorizon.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** A lock of this test's own, on the same instance-wide `postgres` database as the real gate. */
const pinGate = () => ({ key: `hadron-test:team-event-horizon-gate-pin:${randomUUID()}` });

/** Requests for the gate under `key` that wait in Postgres's lock queue (a bigint advisory key, objsubid 1). */
async function queuedRequests(key: string): Promise<number> {
  const pg = new Client({ connectionString: process.env.DATABASE_URL });
  await pg.connect();
  try {
    const { rows } = await pg.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_locks l, (SELECT hashtextextended($1, 0) AS h) k
        WHERE l.locktype = 'advisory' AND NOT l.granted AND l.objsubid = 1
          AND l.classid::bigint = ((k.h >> 32) & 4294967295) AND l.objid::bigint = (k.h & 4294967295)`,
      [key],
    );
    return rows[0].n;
  } finally {
    await pg.end();
  }
}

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
    const pin = pinGate();
    const mover = withLongTransactionGate(() => longTransaction(events, 1500, opened), undefined, pin);
    // A mover that fails before it opens ends the wait with its own error, not the test timeout.
    await Promise.race([isOpen, mover]);
    const gate = await acquireTeamEventHorizonGate('shared', HORIZON_GATE_WAIT_MS, undefined, pin);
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
      await gate.release();
    }
    expect(events).toEqual(['long transaction open', 'long transaction committed', 'horizon file in']);
  }, HORIZON_GATE_WAIT_MS);

  it('a long transaction does not start while a horizon file holds the gate', async () => {
    const events: string[] = [];
    const pin = pinGate();
    const gate = await acquireTeamEventHorizonGate('shared', HORIZON_GATE_WAIT_MS, undefined, pin);
    let mover: Promise<string>;
    try {
      mover = withLongTransactionGate(() => longTransaction(events, 10), undefined, pin);
      // A negative timing check: it can only catch a gate granted too early, which is what it pins.
      await sleep(500);
      expect(events).toEqual([]);
      events.push('horizon file out');
    } finally {
      await gate.release();
    }
    await mover;
    expect(events).toEqual(['horizon file out', 'long transaction open', 'long transaction committed']);
  }, HORIZON_GATE_WAIT_MS);

  it('a wait that runs past its budget ends with the gate error, and the request leaves the queue', async () => {
    const pin = pinGate();
    const gate = await acquireTeamEventHorizonGate('shared', HORIZON_GATE_WAIT_MS, undefined, pin);
    try {
      const started = Date.now();
      await expect(acquireTeamEventHorizonGate('exclusive', 300, undefined, pin)).rejects.toThrow(/no exclusive hold within/);
      expect(Date.now() - started).toBeLessThan(LONG_TRANSACTION_GATE_WAIT_MS);
      // Had the timed-out request stayed queued, this second shared request would queue behind it.
      const second = await acquireTeamEventHorizonGate('shared', 5_000, undefined, pin);
      await second.release();
    } finally {
      await gate.release();
    }
  }, HORIZON_GATE_WAIT_MS);

  it('a test that times out while it waits leaves the queue, and its work never starts after the gate frees (LOCAL P2 at 8bdc128b)', async () => {
    const pin = pinGate();
    const gate = await acquireTeamEventHorizonGate('shared', HORIZON_GATE_WAIT_MS, undefined, pin);
    let ran = false;
    const aborted = new AbortController();
    let outcome: Promise<string>;
    try {
      outcome = withLongTransactionGate(async () => { ran = true; }, aborted.signal, pin).then(() => 'ran', (e: Error) => e.message);
      await sleep(300);
      const abortedAt = Date.now();
      aborted.abort();
      expect(await outcome).toMatch(/exclusive request was aborted while it waited/);
      // The abort itself ends the wait, not the wait budget running out later.
      expect(Date.now() - abortedAt).toBeLessThan(5_000);
      // And it takes the request off the lock while the gate is still held: a backend blocked on a lock does not
      // read its client's goodbye, so a request left queued would hold every later shared request behind it until
      // its lock_timeout (Gravitus, blind delta at 848be183).
      expect(await queuedRequests(pin.key)).toBe(0);
    } finally {
      await gate.release();
    }
    await sleep(500);
    expect(ran).toBe(false);
    const second = await acquireTeamEventHorizonGate('exclusive', 5_000, undefined, pin);
    await second.release();
  }, HORIZON_GATE_WAIT_MS);

  it('a gate session lost while held fails its release instead of passing silently', async () => {
    const gate = await acquireTeamEventHorizonGate('shared', HORIZON_GATE_WAIT_MS, undefined, pinGate());
    const killer = new Client({ connectionString: process.env.DATABASE_URL });
    await killer.connect();
    try {
      await killer.query('SELECT pg_terminate_backend($1)', [gate.pid]);
    } finally {
      await killer.end();
    }
    const deadline = Date.now() + 10_000;
    let message = '';
    // The client notices the dropped connection asynchronously; poll release until it reports it.
    while (!message && Date.now() < deadline) {
      await sleep(100);
      message = await gate.release().then(() => '', (e: Error) => e.message);
    }
    expect(message).toMatch(/shared session was lost while held/);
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
  const root = join(import.meta.dirname, '..', '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (name.endsWith('.test.ts')) files.push(path);
    }
  };
  walk(root);
  /**
   * A guard rail, not a proof: it reads source text, so it sees only the two helpers' names (a mention in a comment
   * would satisfy it), and it cannot find a long transaction that nobody wrapped in withLongTransactionGate.
   * Stub clients and a zero budget: teamEventHorizon5165 never waits on the instance's horizon (its header says why).
   */
  const EXEMPT = new Set(['shared/test/teamEventHorizon5165.test.ts', 'shared/test/teamEventHorizonGate6101.test.ts']);
  const read = (path: string) => readFileSync(path, 'utf8');
  const waits = (text: string) => /\b(settleTeamEventHorizon|settledTeamEventQueries)\(/.test(text);

  /** About 28 at #6101; a floor well under that, so a broken scan (no files read) fails here rather than passing. */
  const AT_LEAST_HORIZON_FILES = 20;
  it('finds the horizon files (the scan is not empty)', () => {
    expect(files.filter((f) => waits(read(f))).length).toBeGreaterThan(AT_LEAST_HORIZON_FILES);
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
