import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { classify, shardList } from './unit-test-scope.mjs';

describe('unit test scope (#5787)', () => {
  it('always runs full for merge groups, even with no changes', () => {
    expect(classify('merge_group', [], [])).toBe('full');
  });
  it.each([
    'prisma/schema.prisma', 'prisma/a.sql', 'prisma.config.ts', 'vitest.config.ts', 'vite.config.ts',
    'tsconfig.json', 'tsconfig.scripts.json', 'src/shared/test/helpers.ts', 'src/shared/test/fixtures/a.json',
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.nvmrc',
    '.github/workflows/test.yml', 'scripts/ci/watchdog.sh',
    'packages/foo/package.json', 'packages/foo/tsconfig.app.json', '.github/workflows/other.yml',
    '.github/actions/setup/action.yml', '.env.example', 'Dockerfile', 'patches/fix.patch',
    'codegen.yml', 'vitest.setup.ts',
  ])('forces the full suite for %s', (path) => {
    expect(classify('pull_request', [{ status: 'M', path }], [])).toBe('full');
  });
  it('runs full when a non-test source is deleted', () => {
    expect(classify('pull_request', [{ status: 'D', path: 'src/lib/a.ts' }], [])).toBe('full');
    expect(classify('pull_request', [{ status: 'D', path: 'docs/removed.md' }], [])).toBe('full');
  });
  it('allows harness test files through related selection', () => {
    expect(classify('pull_request', [{ status: 'M', path: 'src/shared/test/a.test.ts' }], ['src/shared/test/a.test.ts'])).toBe('related');
  });
  it('reports none when no tests are selected', () => {
    expect(classify('pull_request', [{ status: 'M', path: 'docs/a.md' }], [])).toBe('none');
  });
  it('sizes shards by the selection relative to the whole suite', () => {
    expect(shardList(1, 2000, 4)).toEqual([1]);
    expect(shardList(2000, 2000, 4)).toEqual([1, 2, 3, 4]);
    expect(shardList(2, 2, 4)).toEqual([1, 2]);
    expect(shardList(5, 5, 4)).toEqual([1, 2, 3, 4]);
    expect(shardList(1001, 2000, 4)).toEqual([1, 2, 3]);
  });
});

it('runs the selector over a real PR diff and includes non-import readers and scanners', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'scope-5787-'));
  const script = resolve('scripts/ci/unit-test-scope.mjs');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  try {
    mkdirSync(join(dir, 'bin'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'src', 'reader.test.ts'), "readFileSync('source.ts')");
    writeFileSync(join(dir, 'src', 'scan.test.ts'), "execFileSync('git', ['ls-files', 'src'])");
    writeFileSync(join(dir, 'source.ts'), 'before');
    git('init', '-q'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'test');
    git('add', '.'); git('commit', '-qm', 'base');
    writeFileSync(join(dir, 'source.ts'), 'after'); git('add', '.'); git('commit', '-qm', 'change');
    const fake = join(dir, 'bin', 'pnpm');
    writeFileSync(fake, `#!/bin/sh\n[ "$1" = --silent ] || exit 18\ncase "$*" in *--changed*) printf '[]';; *) printf '[{"file":"%s/src/reader.test.ts"},{"file":"%s/src/scan.test.ts"}]' "$PWD" "$PWD";; esac\n`);
    chmodSync(fake, 0o755);
    const output = join(dir, 'outputs'); writeFileSync(output, '');
    const log = execFileSync(process.execPath, [script, 'pull_request'], { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}`, GITHUB_OUTPUT: output, SHARD_TOTAL: '4' } });
    expect(log).toContain('selected src/reader.test.ts: text mentions source.ts');
    expect(log).toContain('selected src/scan.test.ts: tree scanner');
    expect(readFileSync(output, 'utf8')).toContain('mode=related\n');
    expect(readFileSync(join(dir, 'selected-tests.txt'), 'utf8').split('\0').filter(Boolean)).toEqual(['src/reader.test.ts', 'src/scan.test.ts']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});


it('pnpm list emits parseable JSON when called silently', { timeout: 30000 }, async () => {
  const { execFileSync } = await import('node:child_process');
  const output = execFileSync('pnpm', ['--silent', 'exec', 'vitest', 'list', '--filesOnly', 'scripts/ci/run-related-tests.test.ts', '--json'], { encoding: 'utf8' });
  expect(JSON.parse(output)).toEqual(expect.arrayContaining([expect.objectContaining({ file: expect.stringContaining('run-related-tests.test.ts') })]));
});

it('Vitest distributes five files over four nonempty shards', async () => {
  const { BaseSequencer } = await import('vitest/node');
  const sequencer = new BaseSequencer({} as never);
  expect([1, 2, 3, 4].map((i) => (sequencer as any).calculateShardRange(5, i, 4))).toEqual([[0, 2], [2, 3], [3, 4], [4, 5]]);
});

it('explains why a merge-group runs the full suite', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'scope-full-5787-'));
  try {
    const output = execFileSync(process.execPath, [resolve('scripts/ci/unit-test-scope.mjs'), 'merge_group'], { cwd: dir, encoding: 'utf8' });
    expect(output).toContain('scope: full, 0 selected');
    expect(output).toContain('full suite reason: merge_group event');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// #5947: read the actual public-repository setting, including the old privacy conditional,
// so the regression fails on the 4-way workflow for capacity, not an expression spelling.
it.each(['scope', 'test-shard'])('#5947 %s leaves file-count headroom for the incident load', (job) => {
  const workflow = parse(readFileSync('.github/workflows/test.yml', 'utf8'));
  const setting = String(workflow.jobs[job].env.SHARD_TOTAL);
  const publicMaximum = /^\d+$/.test(setting) ? Number(setting) : Number(setting.match(/\|\|\s*'(\d+)'/)?.[1]);
  expect(Number.isInteger(publicMaximum)).toBe(true);
  const total = 2400; // representative whole-suite size; incident selected 1646 files
  const count = job === 'scope' ? 1646 : total;
  const shards = job === 'scope' ? shardList(count, total, publicMaximum).length : publicMaximum;
  expect(Math.ceil(count / shards)).toBeLessThanOrEqual(250);
});

it('#5947 never gives a related shard more files than a full shard', () => {
  const workflow = parse(readFileSync('.github/workflows/test.yml', 'utf8'));
  const fullMaximum = workflow.jobs['test-shard'].strategy.matrix.shard.length;
  const relatedMaximum = Number(workflow.jobs.scope.env.SHARD_TOTAL);
  for (const total of [17, 2400, 2455]) {
    const fullCeiling = Math.ceil(total / fullMaximum);
    for (let count = 1; count <= total; count++) {
      const shards = shardList(count, total, relatedMaximum).length;
      expect(Math.ceil(count / shards), `${count}/${total} selected over ${shards} shards`).toBeLessThanOrEqual(fullCeiling);
    }
  }
});
