import { pathToFileURL } from 'node:url';
export function passes(mode, scope, shard, related, node) {
  return scope === 'success' && node === 'success' && (
    (mode === 'full' && shard === 'success' && related === 'skipped') ||
    (mode === 'related' && shard === 'skipped' && related === 'success') ||
    (mode === 'none' && shard === 'skipped' && related === 'skipped')
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  console.log(`test verdict: ${args.join(' ')}`);
  if (args[0] === 'none' && passes(...args)) console.log('no related tests: nothing to run');
  if (!passes(...args)) process.exitCode = 1;
}
