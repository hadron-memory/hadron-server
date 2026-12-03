/** #5754: fsync and hostile temporary-name pins, in a disposable directory. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NEEDS_PERSON_CAP_PER_WORKER, retainNeedsPerson, saveReceipts } from './ticker-wake.js';

const fault = vi.hoisted(() => ({ directoryFsync: false }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs, fsyncSync: (fd: number) => {
    if (fault.directoryFsync && fs.fstatSync(fd).isDirectory()) { fault.directoryFsync = false; throw new Error('injected directory fsync failure'); }
    return fs.fsyncSync(fd);
  } };
});
let dir: string;
const old = { state: 'ambiguous' as const, coverage: ['T:1'], receiver: 'term#inc', at: 1,
  detail: 'unconfirmed', text: 'old', handle: 'term', requestId: 'r1' };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'durable-io-5754-')); fault.directoryFsync = false; });
afterEach(() => { fault.directoryFsync = false; rmSync(dir, { recursive: true, force: true }); });

describe('#5754 state-write safety', () => {
  it('does not overwrite uncertain committed state after directory fsync fails', () => {
    const state: Record<string, any> = {};
    fault.directoryFsync = true;
    expect(() => retainNeedsPerson(dir, state, old, 'worker', 'term#inc', 2, 'Worker')).toThrow();
    const disk = JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8'));
    expect(Object.values(disk)[0]).toMatchObject({ postState: 'pending', workerId: 'worker' });
    expect(() => retainNeedsPerson(dir, state, { ...old, at: 2 }, 'worker', 'term#inc', 3, 'Worker')).toThrow();
    expect(JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8'))).toEqual(disk);
  });

  it('a marker rename followed by uncertain directory sync remains attempted on disk', () => {
    const state: Record<string, any> = {};
    retainNeedsPerson(dir, state, old, 'worker', 'term#inc', 2, 'Worker');
    const key = Object.keys(state)[0];
    state[key].postState = 'attempted';
    fault.directoryFsync = true;
    expect(() => saveReceipts(dir, state, 'needs-person.json')).toThrow();
    const disk = JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8'));
    expect(disk[key].postState).toBe('attempted');
  });

  it('does not follow an archive symlink or evict when the archive is unsafe', () => {
    const state: Record<string, any> = {};
    for (let i = 0; i < NEEDS_PERSON_CAP_PER_WORKER; i++) {
      retainNeedsPerson(dir, state, { ...old, at: i, receiver: `old-${i}#inc`, requestId: `r${i}` }, 'worker', 'current#inc', i);
    }
    const target = join(dir, 'unrelated-archive-target');
    writeFileSync(target, 'untouched');
    symlinkSync(target, join(dir, 'needs-person-evicted.log'));
    const result = retainNeedsPerson(dir, state, { ...old, at: 100, receiver: 'current#inc', requestId: 'new' }, 'worker', 'current#inc', 100);
    expect(result.evictionHeld).toBe(true);
    expect(Object.values(state)).toHaveLength(NEEDS_PERSON_CAP_PER_WORKER + 1);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
  });

  it('does not append to an archive hard-linked to another file', () => {
    const state: Record<string, any> = {};
    for (let i = 0; i < NEEDS_PERSON_CAP_PER_WORKER; i++) {
      retainNeedsPerson(dir, state, { ...old, at: i, receiver: `old-${i}#inc`, requestId: `r${i}` }, 'worker', 'current#inc', i);
    }
    const target = join(dir, 'unrelated-hardlink-target');
    writeFileSync(target, 'untouched');
    linkSync(target, join(dir, 'needs-person-evicted.log'));
    const result = retainNeedsPerson(dir, state, { ...old, at: 100, receiver: 'current#inc', requestId: 'new' }, 'worker', 'current#inc', 100);
    expect(result.evictionHeld).toBe(true);
    expect(readFileSync(target, 'utf8')).toBe('untouched');
  });

  // #5863 item 5. Mutant: drop `fchmodSync(archive, 0o600)` (an existing 0644 archive then stays 0644). Tests the current
  // implementation only: no host mode, owner or access policy is read or changed.
  it.each([['an existing regular single-link 0644 archive', true], ['a new archive (positive control)', false]])(
    '#5863 eligible retirement leaves %s at mode 0600 with the retired record, keeping protected rows', (_label, existing) => {
      const archive = join(dir, 'needs-person-evicted.log');
      if (existing) {
        writeFileSync(archive, '');
        chmodSync(archive, 0o644);
        expect(statSync(archive)).toMatchObject({ nlink: 1 });
        expect(statSync(archive).isFile()).toBe(true);
        expect(statSync(archive).mode & 0o777).toBe(0o644);
      }
      const state: Record<string, any> = {};
      // A protected old row (the current receiver's), then 19 unprotected rows: 20, the per-worker cap.
      retainNeedsPerson(dir, state, { ...old, at: -5, receiver: 'current#inc', requestId: 'protected' }, 'worker', 'current#inc', -5);
      for (let i = 0; i < NEEDS_PERSON_CAP_PER_WORKER - 1; i++) {
        retainNeedsPerson(dir, state, { ...old, at: i, receiver: `old-${i}#inc`, requestId: `r${i}` }, 'worker', 'current#inc', i);
      }
      const result = retainNeedsPerson(dir, state, { ...old, at: 100, receiver: 'current#inc', requestId: 'new' }, 'worker', 'current#inc', 100);
      expect(result).toMatchObject({ first: true, evicted: 1, evictionHeld: false });
      expect(statSync(archive).mode & 0o777).toBe(0o600);
      expect(readFileSync(archive, 'utf8').trim().split('\n').map((l) => JSON.parse(l))).toEqual([
        { evictedAt: new Date(100).toISOString(), workerId: 'worker', receiver: 'old-0#inc', at: 0, requestId: 'r0' },
      ]);
      const kept = Object.values(JSON.parse(readFileSync(join(dir, 'needs-person.json'), 'utf8'))) as any[];
      expect(kept.map((row) => row.at).sort((a, b) => a - b)).toEqual([-5, ...Array.from({ length: NEEDS_PERSON_CAP_PER_WORKER - 2 }, (_, i) => i + 1), 100]);
    });

  it('does not follow a hostile temporary-name symlink', () => {
    const target = join(dir, 'unrelated');
    writeFileSync(target, 'untouched');
    symlinkSync(target, join(dir, `needs-person.json.${process.pid}.tmp`));
    retainNeedsPerson(dir, {}, old, 'worker', 'term#inc', 2, 'Worker');
    expect(readFileSync(target, 'utf8')).toBe('untouched');
  });
});
