/** #4348 item 2: "is this file the process entry" must hold for a relative path and for a symlink to the file. */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { absDirsOf } from '../test/layout.js';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isProcessEntry } from './isProcessEntry.js';

const self = new URL('./isProcessEntry.ts', import.meta.url);
const selfPath = fileURLToPath(self);

describe('isProcessEntry (#4348)', () => {
  it('is true for the absolute path the jobs are started by today', () => {
    expect(isProcessEntry(self.href, selfPath)).toBe(true);
  });
  it('is true for a relative argv[1] naming the same file', () => {
    expect(isProcessEntry(self.href, relative(process.cwd(), selfPath))).toBe(true);
  });
  it('is true for a symlink whose real path is the file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'entry4348-'));
    try {
      const link = join(dir, 'link.ts');
      symlinkSync(selfPath, link);
      expect(isProcessEntry(self.href, link)).toBe(true);
      expect(isProcessEntry(pathToFileURL(link).href, selfPath)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('is false for another file, for no argv[1] and for a path that does not exist', () => {
    expect(isProcessEntry(self.href, fileURLToPath(new URL('../../modules/analytics/jobs/usageActivityRollup.ts', import.meta.url)))).toBe(false);
    expect(isProcessEntry(self.href, join(tmpdir(), 'entry4348-missing', 'x.ts'))).toBe(false);
  });
});

describe('isProcessEntry with no argv[1] (#4619)', () => {
  // Passing `undefined` as the second argument triggers the default parameter and reads the test runner's own argv[1],
  // so it never reaches the no-argument branch. These pins remove argv[1] for real, or use the empty string.
  it('is false when the process has no argv[1] (node -e, a REPL)', () => {
    const saved = process.argv[1];
    try {
      delete process.argv[1];
      expect(process.argv[1]).toBeUndefined();
      expect(isProcessEntry(self.href)).toBe(false);
    } finally { process.argv[1] = saved as string; }
  });
  it('is false for an empty argv[1], which realpath would resolve to the working directory', () => {
    // Without the early return, realpathSync('') is the cwd, so a module URL naming the cwd would be "the entry".
    expect(isProcessEntry(pathToFileURL(process.cwd()).href, '')).toBe(false);
  });
  it('does not mistake a checkout path with a space for the entry, and still matches it for itself', () => {
    const dir = mkdtempSync(join(tmpdir(), 'entry 4619 '));
    try {
      const link = join(dir, 'a b.ts');
      symlinkSync(selfPath, link);
      expect(isProcessEntry(pathToFileURL(link).href, link)).toBe(true);
      expect(isProcessEntry(pathToFileURL(link).href, undefined)).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// #6153: the entry of a hand-run job is a file under `scripts/jobs/`, which loads the composition first (the database
// client is used only in a composed process). The job's own file says where its entry went and stops, by the shared
// helper and never by an inline comparison (#4348 item 2).
describe('a hand-run job has its entry under scripts/jobs, and its own file refuses a direct run (#6153, #4348 item 2)', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');
  const jobs = [
    'foldReadUsageEvents', 'usageActivityRollup', 'usageGrowthReport', 'gcOauthClients', 'sendUserDeletionNotices',
    'sweepMergeConsents', 'expireCreditGrants', 'backfillNodeBytes', 'backfillSystemMemoryEmbeddings', 'janitorAssets',
    'promotePendingEdges', 'reapOrphanAssetObjects', 'scanPendingAssets', 'sweepAssetBytes', 'backfillChannels',
    'purgeRawChatVectors', 'reapSessions', 'secretSweep', 'sweepChatToolTeardown', 'sweepGrantLapse',
  ];
  const jobFile = (job: string) => absDirsOf('jobs').map((dir) => join(dir, `${job}.ts`)).find((file) => existsSync(file))!;

  it.each(jobs)('%s', (job) => {
    const src = readFileSync(jobFile(job), 'utf8');
    expect(src).toContain(`\nrefuseDirectRun(import.meta.url, 'scripts/jobs/${job}.ts');\n`);
    expect(src).not.toContain('process.argv[1]');
    expect(src).not.toContain('isProcessEntry(');
    expect(src).not.toMatch(/import\.meta\.url\s*===/);
    const entry = readFileSync(join(root, 'scripts/jobs', `${job}.ts`), 'utf8');
    // The composition is the entry's first import that loads a module of the server (the fold job's entry first
    // imports the file that reports a failure to load, which imports nothing).
    const imports = [...entry.matchAll(/^import .*?'([^']+)';$/gm)].map((m) => m[1]).filter((from) => !from.endsWith('.loadFailure.js'));
    expect(imports[0]).toBe('../../src/composition/hooks.js');
  });

  it('no other file under a jobs folder asks whether it is the entry', () => {
    const asking = absDirsOf('jobs').flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.includes('.test.')).map((f) => join(dir, f)))
      .filter((file) => !file.endsWith('isProcessEntry.ts'))
      .filter((file) => /isProcessEntry\(|import\.meta\.url\s*===|process\.argv\[1\]|refuseDirectRun\(/.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file).split('/').pop()!.replace(/\.ts$/, ''));
    expect(asking.sort()).toEqual([...jobs].sort());
  });

  it('the old command says where the entry went and exits 2, and runs nothing', () => {
    const r = spawnSync(join(root, 'node_modules/.bin/tsx'), [relative(root, jobFile('sweepMergeConsents'))], { cwd: root, env: process.env, encoding: 'utf8', timeout: 50_000 });
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr.trim()).toBe('This file is not run directly any more (hadron-server#6153). Run it as: pnpm tsx scripts/jobs/sweepMergeConsents.ts [the same arguments]');
    expect(r.stdout).toBe('');
  }, 60_000);
});
