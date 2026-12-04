#!/usr/bin/env node
// Module boundary report (#6153, phase P0). REPORTING ONLY: it prints numbers and exits 0 whatever it finds.
//
// The folder move placed every file under `src/` in one folder: a module (`src/modules/<name>/`), `src/shared/`,
// `src/composition/` or `src/tools/gh/`. This script reads the tree and `scripts/modules/map.tsv` and prints:
//
//   1. imports between folders, and how many break the allowed order (ALLOWED below);
//   2. source and test files per folder;
//   3. where the map and the tree disagree (a file with no row, a row with no file, a row naming another folder).
//
// A file's folder is taken from its path. The map is compared against that, never used in its place, so a file added
// after the move is counted even when its author forgot the row.
//
// An import edge is one (importing file, imported file) pair between two source `.ts` files under the tree. Test
// files (`*.test.ts`, `*.test.mjs`) are left out on both ends: P3 of #6153 settles what a test may load. An edge is
// type-only when every statement that names the imported file is `import type` or `export type`.
//
// Text scanning, not the TypeScript compiler, so the workflow needs no install. `report-boundaries.test.ts` holds this
// scanner against the compiler's own parser on every source file of the real tree, so a form it misreads fails there.
//
// Usage: node scripts/modules/report-boundaries.mjs [--json] [--root <dir>]
//   --json   print the numbers as one JSON object in place of the Markdown report
//   --root   the repository root to read (default: the root this script sits in); tests point it at a fixture tree
// Exit codes: 0 = report printed (also when imports break the order), 2 = the tree or the map could not be read.

import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FOLDERS = ['shared', 'auth', 'core', 'specs', 'platform', 'proj', 'team', 'chatbot', 'analytics', 'fed', 'billing', 'tools/gh', 'composition'];

/**
 * What each folder may import besides itself (#6153, "Target shape"). `composition` mounts the modules, so it may
 * import all of them and nothing may import it. ASSUMED, not ruled: the rows of `analytics`, `fed`, `billing` and
 * `tools/gh`.
 */
export const ALLOWED = {
  shared: [],
  auth: ['shared'],
  core: ['auth', 'shared'],
  specs: ['core', 'auth', 'shared'],
  platform: ['core', 'auth', 'shared'],
  proj: ['platform', 'core', 'auth', 'shared'],
  team: ['proj', 'platform', 'core', 'auth', 'shared'],
  chatbot: ['platform', 'core', 'auth', 'shared'],
  analytics: ['core', 'auth', 'shared'],
  fed: ['auth', 'shared'],
  billing: ['platform', 'core', 'auth', 'shared'],
  'tools/gh': ['core', 'auth', 'shared'],
  composition: FOLDERS.filter((f) => f !== 'composition'),
};
export const ASSUMED_ROWS = ['analytics', 'fed', 'billing', 'tools/gh'];

const FWD = (p) => p.split(sep).join('/');
const IGNORED_DIRS = new Set(['generated', 'node_modules']);

/** The folder a repo-relative path under `src/` belongs to, or null when it sits outside every folder. */
export function folderOf(path) {
  const m = /^src\/(?:modules\/([^/]+)|(shared|composition)|(tools\/gh))\//.exec(path);
  if (!m) return null;
  return m[1] ?? m[2] ?? m[3];
}

export const isTest = (path) => /\.test\.(?:ts|mjs)$/.test(path);
const isSourceTs = (path) => path.endsWith('.ts') && !path.endsWith('.d.ts') && !isTest(path);

function walk(root, rel, out) {
  let entries;
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch (err) {
    throw new Error(`cannot read directory ${rel}: ${err.code ?? err.message}`);
  }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (!IGNORED_DIRS.has(e.name)) walk(root, child, out);
    } else if (e.isFile()) out.push(child);
  }
}

// A static statement starts its line: `import … from '…'`, `export … from '…'` or a bare `import '…'`. Anchoring at the
// line start is what keeps a statement quoted in a comment or a string out (a JSDoc line starts with `*`).
const STATEMENT_RE = /^[ \t]*(?:import|export)\s+(type\s+(?=[\w{*]))?(?:[\w*{}\s,$]+?\s+from\s+)?(['"])(\.{1,2}\/[^'"\n]+)\2/gm;
// `import('…')` and `require('…')` anywhere in a line. Followed by `.Name` it is a type (`import('./a.js').Row`), as it
// is after `typeof`; anything else loads the module.
const CALL_RE = /\b(?:import|require)\s*\(\s*(['"])(\.{1,2}\/[^'"\n]+)\1\s*\)(\s*\.\s*[A-Z_$])?/g;
const IN_COMMENT_RE = /^\s*(?:\/\/|\/?\*)|(?:^|[^:'"`])\/\/|\/\*(?:(?!\*\/).)*$/;

/** The relative specifiers a source text imports: `[{ spec, typeOnly }]`, one entry per statement, in source order. */
export function importsOf(text) {
  const found = [];
  for (const m of text.matchAll(STATEMENT_RE)) found.push({ at: m.index, spec: m[3], typeOnly: m[1] !== undefined });
  for (const m of text.matchAll(CALL_RE)) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const before = text.slice(lineStart, m.index);
    if (IN_COMMENT_RE.test(before)) continue;
    found.push({ at: m.index, spec: m[2], typeOnly: m[3] !== undefined || /\btypeof\s*$/.test(before) });
  }
  return found.sort((x, y) => x.at - y.at).map(({ spec, typeOnly }) => ({ spec, typeOnly }));
}

/** Resolve a relative specifier written in `from` to a file of `files`, or null. `.js` names the `.ts` source. */
export function resolveImport(from, spec, files) {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  const candidates = [base, base.replace(/\.js$/, '.ts'), base.replace(/\.mjs$/, '.mts'), `${base}.ts`, `${base}/index.ts`];
  for (const c of candidates) if (files.has(c)) return c;
  return null;
}

function readMap(root) {
  const mapPath = join(root, 'scripts', 'modules', 'map.tsv');
  if (!existsSync(mapPath)) return null;
  const rows = new Map();
  const lines = readFileSync(mapPath, 'utf8').split('\n');
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const [path, folder] = line.split('\t');
    rows.set(path, folder);
  }
  return rows;
}

/** Read the tree under `root` and return the numbers. Throws when `src/` cannot be read. */
export function buildReport(root) {
  if (!existsSync(join(root, 'src')) || !statSync(join(root, 'src')).isDirectory()) throw new Error('no src directory');
  const all = [];
  walk(root, 'src', all);
  const files = new Set(all);

  const perFolder = Object.fromEntries(FOLDERS.map((f) => [f, { source: 0, tests: 0, other: 0 }]));
  const unplaced = [];
  for (const path of all) {
    const folder = folderOf(path);
    if (!folder || !perFolder[folder]) {
      unplaced.push(path);
      continue;
    }
    if (isTest(path)) perFolder[folder].tests++;
    else if (isSourceTs(path)) perFolder[folder].source++;
    else perFolder[folder].other++;
  }

  // edges: `${from}\t${to}` -> typeOnly (true only while every statement naming `to` is type-only)
  const edges = new Map();
  for (const from of all) {
    if (!isSourceTs(from) || !folderOf(from)) continue;
    for (const { spec, typeOnly } of importsOf(readFileSync(join(root, from), 'utf8'))) {
      const to = resolveImport(from, spec, files);
      if (!to || !isSourceTs(to) || !folderOf(to)) continue;
      const key = `${from}\t${to}`;
      edges.set(key, (edges.get(key) ?? true) && typeOnly);
    }
  }

  const matrix = {};
  const offenders = new Map(); // `${to}\t${fromFolder}` -> importing files
  let crossFolder = 0;
  let notAllowed = 0;
  let notAllowedTypeOnly = 0;
  for (const [key, typeOnly] of edges) {
    const [from, to] = key.split('\t');
    const a = folderOf(from);
    const b = folderOf(to);
    if (a === b) continue;
    crossFolder++;
    const cell = (matrix[`${a}|${b}`] ??= { edges: 0, typeOnly: 0, allowed: (ALLOWED[a] ?? []).includes(b) });
    cell.edges++;
    if (typeOnly) cell.typeOnly++;
    if (!cell.allowed) {
      notAllowed++;
      if (typeOnly) notAllowedTypeOnly++;
      const k = `${to}\t${a}`;
      offenders.set(k, (offenders.get(k) ?? 0) + 1);
    }
  }
  const topTargets = [...offenders]
    .map(([k, n]) => ({ file: k.split('\t')[0], placedIn: folderOf(k.split('\t')[0]), importingFolder: k.split('\t')[1], importingFiles: n }))
    .sort((x, y) => y.importingFiles - x.importingFiles || (x.file < y.file ? -1 : x.file > y.file ? 1 : 0) || (x.importingFolder < y.importingFolder ? -1 : 1));

  const map = readMap(root);
  const drift = { mapPresent: map !== null, noRow: [], noFile: [], otherFolder: [] };
  if (map) {
    for (const path of all) {
      const folder = folderOf(path);
      if (!map.has(path)) drift.noRow.push(path);
      else if (map.get(path) !== folder) drift.otherFolder.push({ path, map: map.get(path), tree: folder });
    }
    for (const path of map.keys()) if (!files.has(path)) drift.noFile.push(path);
  }

  return { files: all.length, perFolder, unplaced, crossFolder, notAllowed, notAllowedTypeOnly, matrix, topTargets, drift };
}

const code = (s) => `\`${s}\``;
const list = (items, max = 20) => items.slice(0, max).map((p) => `- ${code(typeof p === 'string' ? p : `${p.path} (map: ${p.map}, tree: ${p.tree})`)}`).join('\n') + (items.length > max ? `\n- … and ${items.length - max} more` : '');

export function renderMarkdown(r) {
  const out = [];
  out.push('## Module boundaries (reporting only, #6153)', '');
  out.push(`${r.crossFolder.toLocaleString('en-US')} imports cross a folder; **${r.notAllowed.toLocaleString('en-US')} break the allowed order** (${r.notAllowedTypeOnly} of those are type-only). Test files are left out. This check never fails a run.`, '');
  out.push('Rows import, columns are imported. **Bold** cells are not allowed.', '');
  out.push(`| imports → | ${FOLDERS.map(code).join(' | ')} | not allowed |`);
  out.push(`|---|${FOLDERS.map(() => '---').join('|')}|---|`);
  for (const a of FOLDERS) {
    let bad = 0;
    const cells = FOLDERS.map((b) => {
      if (a === b) return '·';
      const cell = r.matrix[`${a}|${b}`];
      if (!cell) return '0';
      if (!cell.allowed) bad += cell.edges;
      return cell.allowed ? String(cell.edges) : `**${cell.edges}**`;
    });
    out.push(`| ${code(a)} | ${cells.join(' | ')} | ${bad} |`);
  }
  out.push('', `Allowed, per #6153: ${FOLDERS.map((f) => `${code(f)} ${f === 'composition' ? 'everything' : ALLOWED[f].length ? ALLOWED[f].join(', ') : 'nothing'}`).join('; ')}. Assumed, not ruled: the rows of ${ASSUMED_ROWS.map(code).join(', ')}.`, '');

  out.push('### Files per folder', '', '| Folder | Source files | Test files | Other files |', '|---|---|---|---|');
  let s = 0;
  let t = 0;
  let o = 0;
  for (const f of FOLDERS) {
    const c = r.perFolder[f];
    s += c.source;
    t += c.tests;
    o += c.other;
    out.push(`| ${code(f)} | ${c.source} | ${c.tests} | ${c.other} |`);
  }
  out.push(`| **Total** | ${s} | ${t} | ${o} |`, '');

  if (r.topTargets.length) {
    out.push('### The 20 most-imported files that may not be imported from where they are', '', '| Imported file | Placed in | Importing folder | Importing files |', '|---|---|---|---|');
    for (const x of r.topTargets.slice(0, 20)) out.push(`| ${code(x.file)} | ${code(x.placedIn)} | ${code(x.importingFolder)} | ${x.importingFiles} |`);
    out.push('');
  }

  out.push('### The map and the tree', '');
  if (!r.drift.mapPresent) out.push('`scripts/modules/map.tsv` is missing.', '');
  else if (!r.drift.noRow.length && !r.drift.noFile.length && !r.drift.otherFolder.length && !r.unplaced.length) out.push(`\`scripts/modules/map.tsv\` and the tree agree on all ${r.files.toLocaleString('en-US')} files.`, '');
  else {
    if (r.unplaced.length) out.push(`**${r.unplaced.length} file(s) under \`src/\` sit outside every folder:**`, list(r.unplaced), '');
    if (r.drift.noRow.length) out.push(`**${r.drift.noRow.length} file(s) have no row in the map:**`, list(r.drift.noRow), '');
    if (r.drift.noFile.length) out.push(`**${r.drift.noFile.length} map row(s) name a file that does not exist:**`, list(r.drift.noFile), '');
    if (r.drift.otherFolder.length) out.push(`**${r.drift.otherFolder.length} map row(s) name another folder than the file's path:**`, list(r.drift.otherFolder), '');
  }
  return out.join('\n') + '\n';
}

function main(argv) {
  const json = argv.includes('--json');
  const rootAt = argv.indexOf('--root');
  const root = resolve(rootAt >= 0 && argv[rootAt + 1] ? argv[rootAt + 1] : join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  let report;
  try {
    report = buildReport(root);
  } catch (err) {
    console.error(`report-boundaries: ${err.message}`);
    process.exit(2);
  }
  process.stdout.write(json ? JSON.stringify(report, null, 2) + '\n' : renderMarkdown(report));
}

if (process.argv[1] && FWD(resolve(process.argv[1])) === FWD(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
