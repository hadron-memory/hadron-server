import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const baseline = readFileSync(new URL('../../.github/scripts/migration-baseline.sh', import.meta.url), 'utf8');

function run(t, baseRef) {
  const root = mkdtempSync(join(tmpdir(), 'hadron-migration-base-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'); mkdirSync(repo);
  const bin = join(root, 'bin'); mkdirSync(bin);
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.name', 'Synthetic fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  git('config', 'core.hooksPath', join(root, 'no-hooks'));
  mkdirSync(join(repo, 'prisma', 'migrations', 'seed'), { recursive: true });
  writeFileSync(join(repo, 'prisma', 'migrations', 'seed', 'migration.sql'), '-- fixture\n');
  writeFileSync(join(repo, 'prisma', 'post-push.sql'), '-- fixture\n');
  const schema = join(repo, 'prisma', 'schema.prisma');
  for (const [label, ref] of [['main', 'main'], ['pinned', 'pinned-fixture'], ['candidate', null]]) {
    writeFileSync(schema, label);
    git('add', '.'); git('commit', '-qm', `${label} fixture`);
    if (ref) git('update-ref', `refs/remotes/origin/${ref}`, 'HEAD');
  }
  // Redirect only the fixed stash directory; run the actual baseline selection,
  // Git checkout, copies, migration checksum loop and candidate restoration.
  assert.ok(baseline.includes('/tmp/pr-prisma'));
  const script = join(root, 'baseline.sh');
  writeFileSync(script, baseline.replaceAll('/tmp/pr-prisma', join(root, 'stash')));
  const observed = join(root, 'observed');
  writeFileSync(join(bin, 'pnpm'), '#!/bin/sh\ncat prisma/schema.prisma > "$BASELINE_OBSERVED"\n', { mode: 0o755 });
  writeFileSync(join(bin, 'psql'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, DATABASE_URL: 'synthetic-unused', BASELINE_OBSERVED: observed };
  delete env.GITHUB_BASE_REF;
  if (baseRef !== undefined) env.GITHUB_BASE_REF = baseRef;
  const result = spawnSync('bash', [script], { cwd: repo, env, encoding: 'utf8' });
  assert.ifError(result.error);
  return { ...result, observed: existsSync(observed) ? readFileSync(observed, 'utf8') : null, restored: readFileSync(schema, 'utf8') };
}

test('migration baseline uses the fetched PR base and restores the candidate tree', (t) => {
  const result = run(t, 'pinned-fixture');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.observed, 'pinned');
  assert.equal(result.restored, 'candidate');
});

for (const baseRef of [undefined, '']) {
  test(`migration baseline falls back to main with ${baseRef === undefined ? 'no' : 'empty'} PR base`, (t) => {
    const result = run(t, baseRef);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.observed, 'main');
    assert.equal(result.restored, 'candidate');
  });
}

test('a missing PR base refuses before baseline execution and preserves the candidate', (t) => {
  const result = run(t, 'missing-fixture');
  assert.notEqual(result.status, 0);
  assert.equal(result.observed, null);
  assert.equal(result.restored, 'candidate');
});
