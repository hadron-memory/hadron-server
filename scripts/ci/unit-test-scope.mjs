import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { basename, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

const isTest = (p) => /\.test\.(?:[cm]?[jt]sx?)$/.test(p);
export function classify(event, changes, selected) {
  if (event !== 'pull_request') return 'full';
  for (const { status, path: p } of changes) {
    if (p.startsWith('prisma/') || p === 'prisma.config.ts' || /(?:^|\/)(?:vitest|vite)\.(?:config|setup|workspace)\./.test(p) || /(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(p) ||
      (/^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(p) && !isTest(p)) || /(?:^|\/)package\.json$/.test(p) ||
      ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.nvmrc'].includes(p) ||
      /(?:^|\/)\.env(?:\.|$)/.test(p) || /(?:^|\/)Dockerfile(?:\.|$)/.test(p) ||
      /(?:^|\/)codegen(?:\.|$)/.test(p) || p.startsWith('patches/') ||
      p.startsWith('.github/workflows/') || p.startsWith('.github/actions/') || p.startsWith('scripts/ci/') ||
      (status === 'D' && !isTest(p))) return 'full';
  }
  return selected.length ? 'related' : 'none';
}
export function shardList(count, total, maximum) {
  if (!Number.isInteger(maximum) || maximum < 1 || total < 1 || count < 1) throw new Error('invalid shard counts');
  const n = Math.min(maximum, count, Math.max(1, Math.ceil(count * maximum / total)));
  return Array.from({ length: n }, (_, i) => i + 1);
}
function run(command, args) { return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }); }
function main() {
  const event = process.argv[2];
  if (!event) throw new Error('event required');
  let changes = [], selected = [], shards = [];
  const reasons = new Map();
  const add = (file, reason) => {
    if (!reasons.has(file)) reasons.set(file, new Set());
    reasons.get(file).add(reason);
  };
  let mode = classify(event, [], []);
  if (event === 'pull_request') {
    const parts = run('git', ['diff', '--name-status', '-z', '--no-renames', 'HEAD^1', 'HEAD']).split('\0');
    for (let i = 0; i + 1 < parts.length && parts[i]; i += 2) changes.push({ status: parts[i], path: parts[i + 1] });
    mode = classify(event, changes, []);
    if (mode !== 'full') {
      const list = (args) => JSON.parse(run('pnpm', ['--silent', 'exec', 'vitest', 'list', '--filesOnly', ...args, '--json'])).map((x) => relative(process.cwd(), x.file));
      const all = list([]);
      const related = list(['--changed', 'HEAD^1']);
      for (const file of related) add(file, 'Vitest dependency graph');
      const names = changes.map(({path}) => basename(path));
      for (const file of all) {
        const body = readFileSync(file, 'utf8');
        if (/\b(?:readdir(?:Sync)?|opendir(?:Sync)?|glob(?:Sync)?|walk(?:Sync)?)\s*\(|\bls-files\b|['"](?:find|grep|git grep)['"]/.test(body)) add(file, 'tree scanner');
        for (const name of names) if (body.includes(name)) add(file, `text mentions ${name}`);
      }
      for (const {path} of changes) if (isTest(path) && all.includes(path)) add(path, 'changed test');
      selected = [...reasons.keys()].sort();
      mode = classify(event, changes, selected);
      if (mode === 'related') shards = shardList(selected.length, all.length, Number(process.env.SHARD_TOTAL));
    }
  }
  for (const {status, path} of changes) console.log(`changed ${status} ${path}`);
  console.log(`scope: ${mode}, ${selected.length} selected`);
  if (mode === 'full') {
    const trigger = changes.find((change) => classify(event, [change], []) === 'full');
    console.log(trigger ? `full suite reason: ${trigger.status} ${trigger.path}` : `full suite reason: ${event} event`);
  }
  for (const path of selected) console.log(`selected ${path}: ${[...reasons.get(path)].join(', ')}`);
  writeFileSync('selected-tests.txt', selected.map((x) => `${x}\0`).join(''));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\nshards=${JSON.stringify(shards)}\nshard_count=${shards.length}\ncount=${selected.length}\n`);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
