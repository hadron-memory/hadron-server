/** #5754: state capacity and crash controls. Tests use disposable state, never a real channel. */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { execPath } from 'node:process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { retainNeedsPerson, runEscalationCommand } from './ticker-wake.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'durable-5754-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const entry = (at: number) => ({ state: 'ambiguous' as const, coverage: ['T:1'], receiver: 'term#inc', at,
  detail: 'unconfirmed', text: 'old', handle: 'term', requestId: `r${at}` });

type Descendant = { pid: number; startTime: string };
const DECIMAL = /^\d+$/;
/**
 * #5863 item 7: is the validated descendant PID gone? ESRCH says gone. A PID that still answers is the descendant
 * unless /proc shows another start time (a reused PID). EPERM says the PID exists but the caller lacks permission to
 * signal it: with a recorded start time its identity is checked the same way, and an unreadable record is reported as
 * identity not established. If the reused process exits between the probe and the /proc read (ENOENT), the probe runs
 * again, a bounded number of times; when every read vanished, one last signal-0 probe decides: ESRCH is gone, success or
 * EPERM is reported as inconclusive, and any other error is rethrown as it came, never as a false failure or a false pass. Without a recorded start time
 * only ESRCH counts. A stat record whose start time is not a decimal string is reported as malformed, never read as
 * reuse. Any other error is thrown. `signalZero` must be an existence check only (signal 0): it leaves the process running.
 */
const probeDescendantGone = ({ pid, startTime }: Descendant,
  io: { signalZero: (pid: number) => void; readStat: (pid: number) => string }, attempts = 3): boolean => {
  if (startTime !== '' && !DECIMAL.test(startTime)) throw new Error(`malformed recorded start time for PID ${pid}`);
  const unestablished = (why: string) => new Error(`PID ${pid} answers EPERM and ${why}: identity could not be established`);
  for (let i = 0; i < attempts; i++) {
    let denied = false;
    try { io.signalZero(pid); } catch (e: any) {
      if (e?.code === 'ESRCH') return true;
      if (e?.code !== 'EPERM') throw e;
      denied = true; // the PID exists but we may not signal it: check its identity below
    }
    if (!startTime) { if (denied) throw unestablished('no start time was recorded'); return false; } // only ESRCH counts
    let stat: string;
    try { stat = io.readStat(pid); } catch (e: any) {
      if (e?.code === 'ENOENT') continue; // vanished: probe again
      if (denied) throw unestablished(`/proc/${pid}/stat is unreadable (${e?.code ?? e})`);
      throw e;
    }
    const close = stat.lastIndexOf(')');
    const now = close < 0 ? undefined : stat.slice(close + 2).split(' ')[19];
    if (now === undefined || !DECIMAL.test(now)) throw new Error(`malformed /proc/${pid}/stat record`);
    return now !== startTime; // another start time: a reused PID, so the descendant is gone
  }
  // Every /proc read vanished: one last probe. ESRCH is gone; success or EPERM (the PID exists) is inconclusive;
  // any other error is the original failure and propagates.
  try { io.signalZero(pid); } catch (e: any) { if (e?.code === 'ESRCH') return true; if (e?.code !== 'EPERM') throw e; }
  throw new Error(`PID ${pid} kept answering while its /proc record vanished ${attempts} times: inconclusive`);
};

describe('#5754 durable retention', () => {
  it('rejects an invalid worker ID before creating a queue-bearing record', () => {
    const state: Record<string, any> = {};
    expect(() => retainNeedsPerson(dir, state, entry(1), 'worker invalid', 'term#inc', 100, 'Worker')).toThrow();
    expect(state).toEqual({});
    expect(existsSync(join(dir, 'needs-person.json'))).toBe(false);
  });

  it('records pending in the same file write as a new retention', () => {
    const state: Record<string, any> = {};
    retainNeedsPerson(dir, state, entry(1), 'worker', 'term#inc', 100, 'Worker');
    const disk = JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8'));
    const row = Object.values(disk)[0] as any;
    expect(row).toMatchObject({ workerId: 'worker', workerName: 'Worker', postState: 'pending', enqueueSeq: 1 });
    expect(statSync(join(dir, 'needs-person.json')).mode & 0o777).toBe(0o600);
  });

  it('retires only archived unprotected attempted rows, preserving active and pending evidence', () => {
    const state: Record<string, any> = {};
    for (let i = 0; i < 1000; i++) {
      const old = { ...entry(i), receiver: i === 2 ? 'term#inc' : `old-${i}#inc` };
      state[JSON.stringify(['worker', old.receiver, old.at, old.requestId])] = { ...old, workerId: 'worker',
        workerName: 'Worker', postState: i === 1 ? 'pending' : 'attempted', enqueueSeq: i + 1 };
    }
    const active = { ...entry(0), receiver: 'old-0#inc' };
    retainNeedsPerson(dir, state, entry(-1), 'worker', 'term#inc', 200, 'Worker', { worker: active });
    const rows = Object.values(JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8'))) as any[];
    expect(rows.find((row) => row.at === 0)).toMatchObject({ postState: 'attempted' });
    expect(rows.find((row) => row.at === 1)).toMatchObject({ postState: 'pending' });
    expect(rows.find((row) => row.at === 2)).toMatchObject({ postState: 'attempted', receiver: 'term#inc' });
    expect(rows.find((row) => row.at === 999)).toMatchObject({ postState: 'attempted' });
    expect(rows.find((row) => row.at === -1)).toMatchObject({ postState: 'pending' });
    expect(rows.length).toBeLessThan(1001);
    expect(readFileSync(join(dir, 'needs-person-evicted.log'), 'utf8')).toContain('old-3#inc');
    // #5863 item 6: the exact split. Kept: the active receipt's row (0), the pending row (1), the current-receiver row (2),
    // the new pending case (-1) and the newest rows up to the cap of 20 (984..999). Evicted, oldest first: 3..983.
    const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
    expect(rows.map((row) => row.at).sort((a, b) => a - b)).toEqual([-1, 0, 1, 2, ...range(984, 999)]);
    const archive = readFileSync(join(dir, 'needs-person-evicted.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(archive).toEqual(range(3, 983).map((i) => ({
      evictedAt: new Date(200).toISOString(), workerId: 'worker', receiver: `old-${i}#inc`, at: i, requestId: `r${i}`,
    })));
  });

  it('reclaims the oldest proven-safe attempted row at global capacity even below the per-worker cap', () => {
    const state: Record<string, any> = {};
    for (let i = 0; i < 998; i++) state[JSON.stringify([`other-${i}`, 'keep#inc', i, `r${i}`])] = {
      ...entry(i), receiver: 'keep#inc', workerId: `other-${i}`, workerName: `Other${i}`, postState: 'pending', enqueueSeq: i + 1,
    };
    for (let i = 0; i < 2; i++) {
      const old = { ...entry(2000 + i), receiver: `old-${i}#inc` };
      state[JSON.stringify(['worker', old.receiver, old.at, old.requestId])] = {
        ...old, workerId: 'worker', workerName: 'Worker', postState: 'attempted', enqueueSeq: 999 + i,
      };
    }
    retainNeedsPerson(dir, state, entry(3000), 'worker', 'term#inc', 4000, 'Worker', {});
    const rows = Object.values(JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8'))) as any[];
    expect(rows.find((row) => row.at === 3000)).toMatchObject({ postState: 'pending' });
    expect(rows.find((row) => row.at === 2000)).toBeUndefined();
    expect(rows.find((row) => row.at === 2001)).toMatchObject({ postState: 'attempted' });
    expect(readFileSync(join(dir, 'needs-person-evicted.log'), 'utf8')).toContain('old-0#inc');
  });

  it('retains a terminal skipped case at queue capacity without evicting pending entries', () => {
    const state: Record<string, any> = {};
    for (let i = 0; i < 1000; i++) state[JSON.stringify([`w-${i}`, 'term#inc', i, `r${i}`])] = { ...entry(i), workerId: `w-${i}`,
      workerName: `W${i}`, postState: 'pending', enqueueSeq: i + 1 };
    const result = retainNeedsPerson(dir, state, entry(1001), 'new-worker', 'term#inc', 200, 'New worker');
    expect(result.first).toBe(true);
    const disk = JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8')) as Record<string, any>;
    expect(Object.values(disk).filter((row) => row.postState === 'pending')).toHaveLength(1000);
    expect(Object.values(disk).find((row) => row.workerId === 'new-worker')).toMatchObject({ postState: 'capacity-skipped' });
  });
});

describe('#5754 escalation child deadline', () => {
  /**
   * #5863 item 7: the descendant publishes its own PID at start (the started-child handshake) ATOMICALLY: it writes
   * `<pid> <starttime>` to a temporary name and renames it into place, so the parent and the test never see an empty or
   * half-written file. The PID must be a positive safe integer. Once the runner has returned, the descendant must be
   * gone, ESRCH at once: the runner releases only after `kill(-pgid, 0)` answers ESRCH, and a zombie keeps its process
   * group until it is reaped, so a correct runner has already waited out the reaper. A zombie is therefore NOT accepted
   * (that would let a kill-without-reap runner pass) and nothing is polled. The one residual is PID reuse: if the PID
   * answers but /proc shows another start time, the number names a different process and the descendant is gone.
   * Without /proc only ESRCH counts; the probe itself is probeDescendantGone above. Only this validated PID is ever probed (signal 0), never a group.
   */
  const handshake = (started: string): string => {
    const tmp = `${started}.tmp`;
    return `const fs=require('fs'); let st=''; try { const s=fs.readFileSync('/proc/self/stat','utf8'); st=s.slice(s.lastIndexOf(')')+2).split(' ')[19]; } catch {} ` +
      `fs.writeFileSync(${JSON.stringify(tmp)}, process.pid+' '+st); fs.renameSync(${JSON.stringify(tmp)}, ${JSON.stringify(started)});`;
  };
  const descendantOf = (started: string): Descendant => {
    const [pidText, startTime = ''] = readFileSync(started, 'utf8').split(' ');
    const pid = Number(pidText);
    expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
    expect(startTime === '' || DECIMAL.test(startTime)).toBe(true); // empty only where the child had no /proc
    return { pid, startTime };
  };
  const descendantGone = (d: Descendant): boolean => probeDescendantGone(d, {
    signalZero: (pid) => process.kill(pid, 0), readStat: (pid) => readFileSync(`/proc/${pid}/stat`, 'utf8'),
  });

  it('does not leave a background descendant after the CLI parent exits', async () => {
    const marker = join(dir, 'background-ran'), started = join(dir, 'background-started');
    const descendant = `${handshake(started)} setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 1400)`;
    const parent = `const fs=require('fs'); require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio:'ignore'}).unref(); const timer=setInterval(() => { if(fs.existsSync(${JSON.stringify(started)})) { clearInterval(timer); process.exit(0); } },10)`;
    const start = performance.now();
    const result = await runEscalationCommand([execPath, '-e', parent], dir, start + 1000, () => performance.now());
    expect(result.code).toBe(0);
    expect(existsSync(started)).toBe(true);
    expect(descendantGone(descendantOf(started))).toBe(true);
    expect(performance.now() - start).toBeLessThan(2000); // bounded completion
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(existsSync(marker)).toBe(false);
  }, 15000);

  it('kills the process group and reaps it before returning on timeout', async () => {
    const marker = join(dir, 'late-child-ran');
    const started = join(dir, 'descendant-started');
    const descendant = `${handshake(started)} setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 1200)`;
    const parent = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], {stdio:'inherit'}); setInterval(() => {}, 1000)`;
    const start = performance.now();
    const result = await runEscalationCommand([execPath, '-e', parent], dir, start + 600, () => performance.now());
    expect(result.code).toBe(1);
    expect(performance.now() - start).toBeLessThan(2000);
    expect(existsSync(started)).toBe(true); // proves the descendant was alive before timeout
    expect(descendantGone(descendantOf(started))).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1300));
    expect(existsSync(marker)).toBe(false);
  }, 15000);
});

describe('#5863 descendant probe (deterministic)', () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  const stat = (start: string) => `123 (node) S ${Array.from({ length: 18 }, (_, i) => String(i + 1)).join(' ')} ${start} 0 0`;
  const d = { pid: 123, startTime: '500' };

  it('reads ESRCH as gone', () => {
    expect(probeDescendantGone(d, { signalZero: () => { throw err('ESRCH'); }, readStat: () => { throw new Error('unread'); } })).toBe(true);
  });

  it('re-probes when a reused PID exits between the probe and the /proc read (probe ok, stat ENOENT, re-probe ESRCH)', () => {
    const probes: number[] = [];
    const io = {
      signalZero: (pid: number) => { probes.push(pid); if (probes.length > 1) throw err('ESRCH'); },
      readStat: () => { throw err('ENOENT'); },
    };
    expect(probeDescendantGone(d, io)).toBe(true);
    expect(probes).toEqual([123, 123]);
  });

  it('gives a /proc read that vanishes on the last allowed attempt one more probe (ESRCH there is gone)', () => {
    const probes: number[] = [];
    const reads: number[] = [];
    const io = {
      signalZero: (pid: number) => { probes.push(pid); if (probes.length > 3) throw err('ESRCH'); },
      readStat: (pid: number) => { reads.push(pid); throw err('ENOENT'); },
    };
    expect(probeDescendantGone(d, io)).toBe(true);
    expect(probes).toHaveLength(4);
    expect(reads).toHaveLength(3);
  });

  it('reports exhaustion as inconclusive when the PID keeps answering and its /proc record keeps vanishing', () => {
    const probes: number[] = [];
    const io = { signalZero: (pid: number) => { probes.push(pid); }, readStat: () => { throw err('ENOENT'); } };
    expect(() => probeDescendantGone(d, io)).toThrow(/inconclusive/);
    expect(probes).toHaveLength(4);
  });

  it('on the last probe after every read vanished, EPERM is inconclusive and any other error propagates unchanged', () => {
    const vanished = () => { throw err('ENOENT'); };
    const lastThrows = (e: Error) => { let n = 0; return (pid: number) => { if (++n > 3) throw e; void pid; }; };
    expect(() => probeDescendantGone(d, { signalZero: lastThrows(err('EPERM')), readStat: vanished })).toThrow(/inconclusive/);
    const sentinel = err('EINVAL');
    let thrown: unknown;
    try { probeDescendantGone(d, { signalZero: lastThrows(sentinel), readStat: vanished }); } catch (e) { thrown = e; }
    expect(thrown).toBe(sentinel);
  });

  it('accepts another start time as a reused PID, and the same start time is the descendant still alive', () => {
    expect(probeDescendantGone(d, { signalZero: () => {}, readStat: () => stat('501') })).toBe(true);
    expect(probeDescendantGone(d, { signalZero: () => {}, readStat: () => stat('500') })).toBe(false);
  });

  it('checks identity after EPERM: another start time is gone, an unreadable record or no recorded start time is reported', () => {
    const eperm = () => { throw err('EPERM'); };
    expect(probeDescendantGone(d, { signalZero: eperm, readStat: () => stat('501') })).toBe(true);
    expect(probeDescendantGone(d, { signalZero: eperm, readStat: () => stat('500') })).toBe(false);
    expect(() => probeDescendantGone(d, { signalZero: eperm, readStat: () => { throw err('EACCES'); } }))
      .toThrow(/EPERM and \/proc\/123\/stat is unreadable \(EACCES\): identity could not be established/);
    expect(() => probeDescendantGone({ pid: 123, startTime: '' }, { signalZero: eperm, readStat: () => stat('9') }))
      .toThrow(/no start time was recorded: identity could not be established/);
  });

  it('reports a malformed stat record or recorded start time instead of reading it as reuse', () => {
    expect(() => probeDescendantGone(d, { signalZero: () => {}, readStat: () => '123 (node) S 1 2' })).toThrow(/malformed/);
    expect(() => probeDescendantGone(d, { signalZero: () => {}, readStat: () => 'garbage' })).toThrow(/malformed/);
    expect(() => probeDescendantGone(d, { signalZero: () => {}, readStat: () => stat('x1') })).toThrow(/malformed/);
    expect(() => probeDescendantGone({ pid: 123, startTime: 'abc' }, { signalZero: () => {}, readStat: () => stat('1') })).toThrow(/malformed/);
  });

  it('without a recorded start time only ESRCH counts; any other probe error is thrown', () => {
    expect(probeDescendantGone({ pid: 123, startTime: '' }, { signalZero: () => {}, readStat: () => stat('9') })).toBe(false);
    expect(() => probeDescendantGone(d, { signalZero: () => { throw err('EINVAL'); }, readStat: () => stat('1') })).toThrow(/EINVAL/);
    expect(() => probeDescendantGone(d, { signalZero: () => {}, readStat: () => { throw err('EIO'); } })).toThrow(/EIO/);
  });
});
