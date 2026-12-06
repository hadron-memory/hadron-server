import { it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

it('passes the entire NUL-delimited list and shard to one watchdog invocation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'related-5787-'));
  try {
    mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
    const watchdog = join(dir, 'scripts/ci/vitest-watchdog.sh');
    writeFileSync(watchdog, '#!/bin/sh\nprintf "%s\\0" "$@" > "$ARG_LOG"\n');
    chmodSync(watchdog, 0o755);
    writeFileSync(join(dir, 'selected-tests.txt'), 'src/one.test.ts\0src/space name.test.ts\0');
    const script = resolve('scripts/ci/run-related-tests.mjs');
    const log = join(dir, 'args');
    execFileSync(process.execPath, [script, '2', '4', '--testTimeout=30000'], { cwd: dir, env: { ...process.env, ARG_LOG: log } });
    expect(readFileSync(log, 'utf8').split('\0').filter(Boolean)).toEqual([
      '--', process.execPath, 'node_modules/vitest/vitest.mjs', 'run', '--shard=2/4', '--testTimeout=30000', 'src/one.test.ts', 'src/space name.test.ts',
    ]);
    writeFileSync(join(dir, 'selected-tests.txt'), '');
    expect(spawnSync(process.execPath, [script, '1', '1'], { cwd: dir }).status).not.toBe(0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// The direct related-mode entry point must track the package test script.
it('keeps direct vitest invocation aligned with the package test script', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  expect(pkg.scripts.test).toBe('vitest run');
});
