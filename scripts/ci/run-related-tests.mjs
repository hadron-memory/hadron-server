import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const [shard, total, ...timeoutArgs] = process.argv.slice(2);
const files = readFileSync('selected-tests.txt', 'utf8').split('\0').filter(Boolean);
if (!files.length || !/^\d+$/.test(shard ?? '') || !/^\d+$/.test(total ?? '')) throw new Error('missing related test list or shard');
const child = spawnSync('scripts/ci/vitest-watchdog.sh', ['--', process.execPath, 'node_modules/vitest/vitest.mjs', 'run', `--shard=${shard}/${total}`, ...timeoutArgs, ...files], { stdio: 'inherit' });
if (child.error) console.error(`[related] failed to start watchdog: ${child.error.message}`);
process.exitCode = child.status ?? 1;
