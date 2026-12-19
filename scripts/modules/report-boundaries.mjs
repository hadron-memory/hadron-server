#!/usr/bin/env node
// Module boundary report (#6153, phase P0). REPORTING ONLY: it prints numbers and exits 0 whatever it finds.
//
// The folder move placed every file under `src/` in one folder: a module (`src/modules/<name>/`), `src/shared/`,
// `src/composition/` or `src/tools/gh/`. This script reads the tree and prints:
//
//   1. imports between folders, and how many break the allowed order (ALLOWED below);
//   2. source and test files per folder;
//   3. the files under `src/` that sit outside every one of those folders;
//   4. table access: which folder's source reads and writes the tables another folder owns, by
//      `scripts/modules/table-owners.tsv` (one PROPOSED owner per Prisma model until each row is ruled);
//   5. per folder, the test files that import a source file of `src/composition`, themselves or through a test helper
//      (#6867): the tests that cannot run without the whole server. The check holds it for `auth` and `core` only.
//
// A file's folder is taken from its path, and from nothing else (#6914).
//
// An import edge is one (importing file, imported file) pair between two source `.ts` files under the tree. Test
// files (`*.test.ts`, `*.test.mjs`) are left out on both ends: P3 of #6153 settles what a test may load. An edge is
// type-only when every statement that names the imported file is `import type` or `export type`. Test files are read
// for number 5 only, with the same scanner.
//
// Text scanning, not the TypeScript compiler, so the workflow needs no install. `report-boundaries.test.ts` holds this
// scanner against the compiler's own parser on every source file of the real tree, so a form it misreads fails there.
//
// Table access is counted from text as well: a Prisma client call (`<client>.<model>.<method>(`) and a table name after
// an upper-case SQL keyword (`INSERT INTO`, `UPDATE`, `DELETE FROM`, `FROM`, `JOIN`). Comment lines are left out, and so
// are test files and files under a `test`, `testdata`, `fixtures` or `__fixtures__` directory (seeds and factories
// write every table). Not seen: access through a helper another folder exports, a related table reached inside one
// call (`include`, `select`, a nested write), a table a database trigger writes, and a table name built at run time.
//
// Usage: node scripts/modules/report-boundaries.mjs [--json] [--root <dir>]
//   --json   print the numbers as one JSON object in place of the Markdown report
//   --root   the repository root to read (default: the root this script sits in); tests point it at a fixture tree
// Exit codes: 0 = report printed (also when imports break the order), 2 = the tree could not be read.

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
export const isSourceTs = (path) => path.endsWith('.ts') && !path.endsWith('.d.ts') && !isTest(path);

export function walk(root, rel, out) {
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

export const WRITE_METHODS = ['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete', 'deleteMany'];
export const READ_METHODS = ['findMany', 'findFirst', 'findUnique', 'findFirstOrThrow', 'findUniqueOrThrow', 'count', 'aggregate', 'groupBy'];
export const OWNER_BASES = ['listed', 'follows', 'ruled', 'open'];
export const HELPER_DIR_RE = /\/(?:test|testdata|fixtures|__fixtures__)\//;

/**
 * The folders whose tests the check holds against the composition, per file (#6867; decision D9 of #6153: one CI lane
 * runs `auth` and `core` alone, and the number of their tests that cannot run there may only fall). A test of any
 * other folder may import the composition: its number is reported and never fails.
 */
export const TEST_COMPOSITION_HELD = ['auth', 'core'];

/** A test helper: a source file under a `test`, `testdata`, `fixtures` or `__fixtures__` directory, in any folder. */
export const isTestHelper = (path) => isSourceTs(path) && HELPER_DIR_RE.test(path);
/** A file of `src/composition` that is the server and not its tests: a source file outside every test-helper directory. */
export const isCompositionSource = (path) => folderOf(path) === 'composition' && isSourceTs(path) && !HELPER_DIR_RE.test(path);

/**
 * The source files of the composition a test file reaches (#6867): the ones it imports itself, and the ones a test
 * helper it imports reaches, through any chain of test helpers. `[{ file, through }]`, sorted by file; `through` is
 * the shortest chain of helpers that leads to the file, empty for the test's own import.
 *
 * `importedBy(path)` gives the files `path` imports, resolved. The rule is here once and the reading is the caller's:
 * the report reads lines (`importsOf`), the check parses. Only a test helper is followed. A source file of a module
 * that imports the composition has that tie as its own `import` count and is not followed, and neither is another
 * test file. Each file is visited once, so helpers that import each other end the walk.
 */
export function compositionReachOf(test, importedBy) {
  const found = new Map();
  const seen = new Set([test]);
  const queue = [{ at: test, through: [] }];
  for (let i = 0; i < queue.length; i++) {
    const { at, through } = queue[i];
    for (const to of importedBy(at)) {
      if (seen.has(to)) continue;
      seen.add(to);
      if (isCompositionSource(to)) found.set(to, through);
      else if (isTestHelper(to)) queue.push({ at: to, through: [...through, to] });
    }
  }
  return [...found].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([file, through]) => ({ file, through }));
}

/** The models of a Prisma schema text: `[{ model, table }]` in schema order. `table` is the `@@map` name, else the model's. */
export function modelsOf(schemaText) {
  const models = [];
  for (const m of schemaText.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const mapped = /^\s*@@map\("([^"]+)"\)/m.exec(m[2]);
    models.push({ model: m[1], table: mapped ? mapped[1] : m[1] });
  }
  return models;
}

/** Blank out comment lines (`// …` and blocks that open at the start of a line), keeping every line break. */
export function withoutCommentLines(text) {
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  return text.replace(/^[ \t]*\/\*[\s\S]*?\*\//gm, blank).replace(/^[ \t]*\/\/[^\n]*/gm, blank);
}

/** Build the scanner for a model list: `(text) => [{ model, kind }]`, one entry per model and kind (`read` | `write`). */
export function tableAccessScanner(models) {
  const byClientName = new Map(models.map(({ model }) => [model[0].toLowerCase() + model.slice(1), model]));
  const byTable = new Map(models.map(({ model, table }) => [table, model]));
  if (!models.length) return () => [];
  const writes = new Set(WRITE_METHODS);
  const callRe = new RegExp(`\\.\\s*(${[...byClientName.keys()].join('|')})\\s*\\.\\s*(${[...WRITE_METHODS, ...READ_METHODS].join('|')})\\s*\\(`, 'g');
  const sqlWriteRe = /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:public\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/g;
  const sqlReadRe = /\b(?:FROM|JOIN)\s+(?:ONLY\s+)?(?:public\.)?"?([A-Za-z_][A-Za-z0-9_]*)"?/g;
  return (raw) => {
    const text = withoutCommentLines(raw);
    const seen = new Set();
    for (const m of text.matchAll(callRe)) seen.add(`${byClientName.get(m[1])}\t${writes.has(m[2]) ? 'write' : 'read'}`);
    // `DELETE FROM x` is a write: take the writes first and do not count the same position as a read
    const writeAt = new Set();
    for (const m of text.matchAll(sqlWriteRe)) {
      if (!byTable.has(m[1])) continue;
      seen.add(`${byTable.get(m[1])}\twrite`);
      writeAt.add(m.index + m[0].length);
    }
    for (const m of text.matchAll(sqlReadRe)) if (byTable.has(m[1]) && !writeAt.has(m.index + m[0].length)) seen.add(`${byTable.get(m[1])}\tread`);
    return [...seen].sort().map((k) => ({ model: k.split('\t')[0], kind: k.split('\t')[1] }));
  };
}

function readOwners(root) {
  const path = join(root, 'scripts', 'modules', 'table-owners.tsv');
  if (!existsSync(path)) return null;
  const rows = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n').slice(1)) {
    if (!line.trim()) continue;
    const [model, table, owner, basis] = line.split('\t');
    rows.set(model, { table, owner, basis });
  }
  return rows;
}

/** Table access by folder against the owner list. `null` when the tree has no Prisma schema. */
function buildTableReport(root, sourceFiles) {
  const schemaPath = join(root, 'prisma', 'schema.prisma');
  if (!existsSync(schemaPath)) return null;
  const models = modelsOf(readFileSync(schemaPath, 'utf8'));
  const owners = readOwners(root);
  const t = {
    models: models.length,
    ownersPresent: owners !== null,
    byBasis: Object.fromEntries(OWNER_BASES.map((b) => [b, 0])),
    perOwner: {},
    noOwnerRow: [],
    noModel: [],
    otherTable: [],
    unknownOwner: [],
    unknownBasis: [],
    access: {},
    crossWritePairs: 0,
    crossReadPairs: 0,
    writingFiles: 0,
    filesWritingSeveralOwners: 0,
    widest: [],
  };
  const ownerOf = new Map();
  if (owners) {
    const known = new Set(models.map((m) => m.model));
    for (const { model, table } of models) {
      const row = owners.get(model);
      if (!row) {
        t.noOwnerRow.push(model);
        continue;
      }
      if (row.table !== table) t.otherTable.push({ model, list: row.table, schema: table });
      if (!FOLDERS.includes(row.owner)) {
        t.unknownOwner.push({ model, owner: row.owner });
        continue;
      }
      if (OWNER_BASES.includes(row.basis)) t.byBasis[row.basis]++;
      else t.unknownBasis.push({ model, basis: row.basis ?? '' });
      ownerOf.set(model, row.owner);
      t.perOwner[row.owner] = (t.perOwner[row.owner] ?? 0) + 1;
    }
    for (const model of owners.keys()) if (!known.has(model)) t.noModel.push(model);
  }

  const scan = tableAccessScanner(models);
  const cells = new Map(); // `${folder}|${owner}|${kind}` -> { files: Set, models: Set }
  const writersOf = new Map(); // model -> Set of writing folders
  for (const path of sourceFiles) {
    if (HELPER_DIR_RE.test(path)) continue;
    const folder = folderOf(path);
    const found = scan(readFileSync(join(root, path), 'utf8'));
    const ownersWritten = new Set();
    let writes = false;
    for (const { model, kind } of found) {
      if (kind === 'write') {
        writes = true;
        (writersOf.get(model) ?? writersOf.set(model, new Set()).get(model)).add(folder);
      }
      const owner = ownerOf.get(model);
      if (!owner) continue;
      if (kind === 'write') ownersWritten.add(owner);
      const key = `${folder}|${owner}|${kind}`;
      const cell = cells.get(key) ?? cells.set(key, { files: new Set(), models: new Set() }).get(key);
      cell.files.add(path);
      cell.models.add(model);
      if (owner !== folder) t[kind === 'write' ? 'crossWritePairs' : 'crossReadPairs']++;
    }
    if (writes) t.writingFiles++;
    if (ownersWritten.size > 1) t.filesWritingSeveralOwners++;
  }
  for (const [key, cell] of cells) {
    const [folder, owner, kind] = key.split('|');
    const entry = (t.access[`${folder}|${owner}`] ??= { own: folder === owner, write: { files: 0, models: 0 }, read: { files: 0, models: 0 } });
    entry[kind] = { files: cell.files.size, models: cell.models.size };
  }
  t.widest = [...writersOf]
    .map(([model, folders]) => ({ model, owner: ownerOf.get(model) ?? null, writingFolders: [...folders].sort() }))
    .filter((x) => x.writingFolders.length > 1)
    .sort((x, y) => y.writingFolders.length - x.writingFolders.length || (x.model < y.model ? -1 : 1));
  return t;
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

  const tables = buildTableReport(root, all.filter((p) => isSourceTs(p) && folderOf(p) && perFolder[folderOf(p)]));

  // #6867: the test files of every folder but the composition that import a source file of it, themselves or through
  // a test helper. Read with the line scanner, like the edges above; the check counts the same rule with the parser.
  const scanned = new Map();
  const importedBy = (path) => {
    if (!scanned.has(path)) {
      const found = new Set();
      for (const { spec } of importsOf(readFileSync(join(root, path), 'utf8'))) {
        const to = resolveImport(path, spec, files);
        if (to) found.add(to);
      }
      scanned.set(path, [...found]);
    }
    return scanned.get(path);
  };
  const testComposition = { total: 0, held: TEST_COMPOSITION_HELD, perFolder: Object.fromEntries(FOLDERS.filter((f) => f !== 'composition').map((f) => [f, 0])) };
  for (const path of all) {
    const folder = folderOf(path);
    if (!isTest(path) || testComposition.perFolder[folder] === undefined) continue;
    if (!compositionReachOf(path, importedBy).length) continue;
    testComposition.perFolder[folder]++;
    testComposition.total++;
  }

  return { files: all.length, perFolder, unplaced, crossFolder, notAllowed, notAllowedTypeOnly, matrix, topTargets, tables, testComposition };
}

const code = (s) => `\`${s}\``;
const list = (items, max = 20) => items.slice(0, max).map((p) => `- ${code(p)}`).join('\n') + (items.length > max ? `\n- … and ${items.length - max} more` : '');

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

  if (r.unplaced.length) out.push('### Files outside every folder', '', `**${r.unplaced.length} file(s) under \`src/\` sit outside every folder:**`, list(r.unplaced), '');
  if (r.tables) out.push(...renderTables(r.tables));
  out.push(...renderTestComposition(r));
  return out.join('\n') + '\n';
}

function renderTestComposition(r) {
  const folders = FOLDERS.filter((f) => f !== 'composition');
  const tests = folders.reduce((sum, f) => sum + r.perFolder[f].tests, 0);
  const out = [
    '### Tests that import the composition',
    '',
    `**${n(r.testComposition.total)} of the ${n(tests)} test files outside \`src/composition\` import a source file of it**, themselves or through a test helper: these tests cannot run without the whole server (#6867). Counted from text; a type-only import counts. The boundary check holds the number of ${r.testComposition.held.map(code).join(' and ')} per file, read with the parser, as \`test-composition\` (decision D9: it may only fall). A test of another folder may import the composition; its number is reported here and held nowhere.`,
    '',
    '| Folder | Test files | Import the composition | Held by the check |',
    '|---|---|---|---|',
  ];
  for (const f of folders) out.push(`| ${code(f)} | ${r.perFolder[f].tests} | ${r.testComposition.perFolder[f]} | ${r.testComposition.held.includes(f) ? 'yes' : 'no'} |`);
  out.push(`| **Total** | ${tests} | ${r.testComposition.total} | |`, '');
  return out;
}

const n = (x) => x.toLocaleString('en-US');

function renderTables(t) {
  const out = ['### Table access', ''];
  if (!t.ownersPresent) {
    out.push(`\`scripts/modules/table-owners.tsv\` is missing, so no table has an owner (${t.models} models).`, '');
    return out;
  }
  const open = t.byBasis.open;
  out.push(
    `${t.models} models. ${t.byBasis.listed} owners follow the module list of #6153, ${t.byBasis.follows} follow the code that writes the table, ${t.byBasis.ruled} were ruled one by one${open ? `, and **${open} wait for a choice**` : ''} (\`basis\` in \`scripts/modules/table-owners.tsv\`).`,
    '',
    `${n(t.writingFiles)} source files write a table; **${n(t.filesWritingSeveralOwners)} write tables of two or more owners**. A file and a model another folder owns: ${n(t.crossWritePairs)} such pairs write, ${n(t.crossReadPairs)} read. Counted from text (Prisma client calls and upper-case SQL); test files and test helpers are left out.`,
    '',
  );
  const cross = Object.entries(t.access)
    .filter(([, c]) => !c.own)
    .map(([k, c]) => ({ folder: k.split('|')[0], owner: k.split('|')[1], ...c }));
  const rows = (kind) =>
    cross
      .filter((c) => c[kind].files)
      .sort((x, y) => y[kind].files - x[kind].files || y[kind].models - x[kind].models || (`${x.folder}|${x.owner}` < `${y.folder}|${y.owner}` ? -1 : 1))
      .slice(0, 15);
  for (const [kind, verb] of [
    ['write', 'Writes'],
    ['read', 'Reads'],
  ]) {
    const list = rows(kind);
    if (!list.length) continue;
    out.push(`| ${verb} a table another folder owns | Owner | Files | Models |`, '|---|---|---|---|');
    for (const c of list) out.push(`| ${code(c.folder)} | ${code(c.owner)} | ${c[kind].files} | ${c[kind].models} |`);
    out.push('');
  }
  if (t.widest.length) {
    out.push(`${t.widest.length} models are written from more than one folder. The widest:`, '', '| Model | Owner | Written from |', '|---|---|---|');
    for (const x of t.widest.slice(0, 10)) out.push(`| ${code(x.model)} | ${x.owner ? code(x.owner) : 'none'} | ${x.writingFolders.map(code).join(', ')} |`);
    out.push('');
  }
  const names = (items, f) => items.slice(0, 20).map(f).join(', ') + (items.length > 20 ? `, … and ${items.length - 20} more` : '');
  if (t.noOwnerRow.length) out.push(`**${t.noOwnerRow.length} model(s) have no row in the owner list:** ${names(t.noOwnerRow, code)}`, '');
  if (t.noModel.length) out.push(`**${t.noModel.length} owner row(s) name a model the schema does not have:** ${names(t.noModel, code)}`, '');
  if (t.otherTable.length) out.push(`**${t.otherTable.length} owner row(s) name another table than the schema:** ${names(t.otherTable, (x) => `${code(x.model)} (list: ${x.list}, schema: ${x.schema})`)}`, '');
  if (t.unknownOwner.length) out.push(`**${t.unknownOwner.length} owner row(s) name a folder that does not exist:** ${names(t.unknownOwner, (x) => `${code(x.model)} (${x.owner})`)}`, '');
  if (t.unknownBasis.length) out.push(`**${t.unknownBasis.length} owner row(s) have an unknown basis:** ${names(t.unknownBasis, (x) => `${code(x.model)} (${x.basis})`)}`, '');
  return out;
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
