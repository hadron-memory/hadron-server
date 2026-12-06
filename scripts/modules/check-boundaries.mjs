#!/usr/bin/env node
// Module boundary check (#6153): the counts may only fall.
//
// `report-boundaries.mjs` prints how many imports break the module order and never fails. This script holds the same
// counts PER FILE against `scripts/modules/boundary-baseline.tsv` and fails when one rises. It also fails when one has
// FALLEN and the stored number was not lowered, so that every improvement becomes the new limit. A file with no row
// has the limit 0. Nothing has to be fixed for its own sake: an old tie stays allowed for as long as its file keeps it.
//
// Three kinds of count, each per file:
//   import       a source file: the files it imports from a folder its own folder may not import (`ALLOWED` in
//                `report-boundaries.mjs`; one per importing and imported file, type-only imports included). It is the
//                report's "break the allowed order" rule, and today the sum is the report's number; the two
//                can differ, because the report reads lines and this check parses.
//   test-import  a test file (`*.test.ts`, `*.test.mjs`): the source files it imports from a folder its own folder may
//                not import. `composition` (the assembled server) and test helpers (a `test`, `testdata`, `fixtures` or
//                `__fixtures__` directory) are free, and so are other test files.
//   test-mock    a test file: the source files of ANOTHER MODULE it replaces with `vi.mock` or `vi.doMock`. `shared` and
//                `composition` are not modules and are not counted.
//
// A count is of imported FILES, not of import statements, and it says nothing about which ones: a file that drops one
// tie and gains another keeps its count. That is a known limit of a count.
//
// Usage: node scripts/modules/check-boundaries.mjs [--lower | --rebuild] [--json] [--root <dir>] [--baseline <file>]
//   (none)     check: exit 0 when every count equals its stored number, 1 when one rose or fell
//   --lower    rewrite the rows whose count FELL (a row that reaches 0, or whose file is gone, is removed), then check.
//              It never raises a number and never adds a row, so it cannot hide a rise
//   --rebuild  write every row from the tree as it is. This ACCEPTS RISES: it is for the first baseline and for a reset
//              that reviewers have agreed to. A rise that is right is otherwise a hand edit of the row, seen in the diff
//   --json     print `{ ok, totals, rises, falls }` instead of text
// Exit codes: 0 = holds, 1 = a count rose or a stored number is stale, 2 = the tree or the baseline could not be read.
//
// A file that MOVES takes its ties to a new path: move its row with it (a rise at the new path and a fall at the old
// one, with the same number, is that case).
//
// It needs the `typescript` package (`pnpm install`): files are read with the compiler's parser, not as text. Without
// it the script exits 2 and says so. The report beside it reads lines and needs no install.
//
// Not read (none exists today): a file outside every module folder or under a `generated` directory, `.tsx`, `.mts`
// and `.cts` files, and a file reached through a symlink. A path that is not a plain string (a template, a variable)
// names no file and is not counted.

import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWED, HELPER_DIR_RE, folderOf, isSourceTs, isTest, resolveImport, walk } from './report-boundaries.mjs';

export const KINDS = ['import', 'test-import', 'test-mock'];
/** Folders that are not modules: replacing one of their files in a test is not replacing another module. */
const NOT_A_MODULE = new Set(['shared', 'composition']);
const HEADER = 'kind\tfile\tcount';

// ── Reading a file ───────────────────────────────────────────────────────────────────────────────────────────────────
// A file is read with the compiler's own parser, so a tie is counted exactly where it is code: an import or a `vi.mock`
// written in a comment, a string, a template or a regular expression is not one, and a statement counts wherever on
// its line it starts. (A first version read text with a lexer of its own; telling a division from a regular expression
// and an object from a block cannot be done reliably without parsing.)

let ts = null;
try {
  ({ default: ts } = await import('typescript'));
} catch {
  // reported by `tiesOf`: the check must not pass because it could not read
}

const RELATIVE_RE = /^\.{1,2}\//;

/**
 * `{ imports, mocks }`: the relative specifiers a text imports, and those it replaces with `vi.mock` or `vi.doMock`,
 * each in source order. Imports: `import … from`, `export … from`, a bare `import`, `import x = require()`, the type
 * `import('…')`, and the calls `import('…')` and `require('…')` with one plain string. Mocks: `vi.mock` and
 * `vi.doMock` whose first argument is a plain string or `import('…')`; that inner `import` names a module to replace
 * and is not an import of it.
 */
export function tiesOf(text, path = 'file.ts') {
  if (!ts) throw new Error('the `typescript` package is not installed (run `pnpm install`): the check reads files with its parser');
  const imports = [];
  const mocks = [];
  const mockArgument = new Set();
  const literal = (node) => (node && ts.isStringLiteral(node) && RELATIVE_RE.test(node.text) ? node.text : null);
  const isLoad = (node) =>
    ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'));
  const visit = (node) => {
    let spec = null;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'vi') {
      const method = node.expression.name.text;
      const first = node.arguments[0];
      if ((method === 'mock' || method === 'doMock') && first) {
        let mocked = literal(first);
        if (mocked === null && isLoad(first) && first.expression.kind === ts.SyntaxKind.ImportKeyword) {
          mockArgument.add(first);
          mocked = literal(first.arguments[0]);
        }
        if (mocked !== null) mocks.push(mocked);
      }
    }
    if (ts.isImportDeclaration(node)) spec = literal(node.moduleSpecifier);
    else if (ts.isExportDeclaration(node)) spec = literal(node.moduleSpecifier);
    else if (ts.isExternalModuleReference(node)) spec = literal(node.expression);
    else if (ts.isImportTypeNode(node)) spec = ts.isLiteralTypeNode(node.argument) ? literal(node.argument.literal) : null;
    else if (isLoad(node) && !mockArgument.has(node) && node.arguments.length === 1) spec = literal(node.arguments[0]);
    if (spec !== null) imports.push(spec);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, path.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS));
  return { imports, mocks };
}

/** The relative specifiers a test text replaces with `vi.mock` or `vi.doMock`. */
export const mocksOf = (text) => tiesOf(text).mocks;

/** `{ counts: Map<'kind\tfile', number>, why: Map<'kind\tfile', string[]> }` for the tree under `root`. */
export function countTree(root) {
  if (!existsSync(join(root, 'src')) || !statSync(join(root, 'src')).isDirectory()) throw new Error('no src directory');
  const all = [];
  walk(root, 'src', all);
  const files = new Set(all);
  const targets = new Map(); // 'kind\tfile' -> Set of offending files
  const add = (kind, file, to) => {
    const key = `${kind}\t${file}`;
    if (!targets.has(key)) targets.set(key, new Set());
    targets.get(key).add(to);
  };
  for (const from of all) {
    const a = folderOf(from);
    if (!a) continue;
    const source = isSourceTs(from);
    const test = isTest(from);
    if (!source && !test) continue;
    const { imports, mocks } = tiesOf(readFileSync(join(root, from), 'utf8'), from);
    for (const spec of imports) {
      const to = resolveImport(from, spec, files);
      if (!to || !isSourceTs(to)) continue;
      const b = folderOf(to);
      if (!b || b === a || (ALLOWED[a] ?? []).includes(b)) continue;
      if (source) add('import', from, to);
      else if (b !== 'composition' && !HELPER_DIR_RE.test(to)) add('test-import', from, to);
    }
    if (!test) continue;
    for (const spec of mocks) {
      const to = resolveImport(from, spec, files);
      if (!to || !isSourceTs(to)) continue;
      const b = folderOf(to);
      if (!b || b === a || NOT_A_MODULE.has(b)) continue;
      add('test-mock', from, to);
    }
  }
  const counts = new Map();
  const why = new Map();
  for (const [key, set] of targets) {
    counts.set(key, set.size);
    why.set(key, [...set].sort());
  }
  return { counts, why };
}

/** Parse the baseline text into `Map<'kind\tfile', number>`. Throws on a row it cannot read: a typo must not read as 0. */
export function parseBaseline(text) {
  const rows = new Map();
  const lines = text.split('\n');
  if (lines[0] !== HEADER) throw new Error(`the baseline's first line must be "${HEADER.replace(/\t/g, '<tab>')}"`);
  lines.slice(1).forEach((line, i) => {
    if (line === '') return;
    const [kind, file, count, ...rest] = line.split('\t');
    const n = Number(count);
    if (rest.length || !KINDS.includes(kind) || !file || !/^[1-9]\d*$/.test(count ?? '')) throw new Error(`baseline line ${i + 2} is not "kind<tab>file<tab>count" with a count of 1 or more`);
    const key = `${kind}\t${file}`;
    if (rows.has(key)) throw new Error(`baseline line ${i + 2} repeats ${kind} ${file}`);
    rows.set(key, n);
  });
  return rows;
}

const byKindThenFile = (x, y) => {
  const [xk, xf] = x.split('\t');
  const [yk, yf] = y.split('\t');
  return KINDS.indexOf(xk) - KINDS.indexOf(yk) || (xf < yf ? -1 : xf > yf ? 1 : 0);
};

export function renderBaseline(rows) {
  const keys = [...rows.keys()].filter((k) => rows.get(k) > 0).sort(byKindThenFile);
  return [HEADER, ...keys.map((k) => `${k}\t${rows.get(k)}`)].join('\n') + '\n';
}

/** Compare the tree's counts with the stored ones. A missing row is 0 on either side. */
export function compare(counts, baseline) {
  const rises = [];
  const falls = [];
  for (const key of new Set([...counts.keys(), ...baseline.keys()])) {
    const now = counts.get(key) ?? 0;
    const stored = baseline.get(key) ?? 0;
    const [kind, file] = key.split('\t');
    if (now > stored) rises.push({ kind, file, stored, now });
    else if (now < stored) falls.push({ kind, file, stored, now });
  }
  const order = (x, y) => byKindThenFile(`${x.kind}\t${x.file}`, `${y.kind}\t${y.file}`);
  return { rises: rises.sort(order), falls: falls.sort(order) };
}

const totalsOf = (rows) => Object.fromEntries(KINDS.map((k) => [k, [...rows].filter(([key]) => key.startsWith(`${k}\t`)).reduce((n, [, c]) => n + c, 0)]));

const WHAT = {
  import: 'imports of a folder its own folder may not import',
  'test-import': 'imports, in a test, of a folder its own folder may not import',
  'test-mock': 'files of another module replaced with vi.mock',
};

function renderText({ rises, falls }, why, totals) {
  const out = [];
  if (rises.length) {
    out.push(`Module boundaries: ${rises.length} count${rises.length === 1 ? '' : 's'} ROSE. A count may only fall (#6153).`, '');
    for (const r of rises) {
      out.push(`  ${r.file}`, `    ${WHAT[r.kind]}: ${r.stored} stored, ${r.now} now. It reaches:`);
      for (const to of why.get(`${r.kind}\t${r.file}`) ?? []) out.push(`      ${to}`);
    }
    out.push(
      '',
      'What to do instead of the new tie (scripts/modules/README.md, "The boundary check"): move the code to the module its',
      'idea belongs to; call a module BELOW through an ordinary import; let a module ABOVE take part through a hook the',
      'lower module declares (src/composition/hooks.ts) or announce with an event, never through an import. In a test: put',
      'the file in the folder of the highest module it needs, and do not replace another module with vi.mock.',
      'If the file was moved or split, move its row in scripts/modules/boundary-baseline.tsv with it. If the rise is',
      'right, raise the number in that file by hand: the reviewers then see it in the diff.',
      '',
    );
  }
  if (falls.length) {
    out.push(`Module boundaries: ${falls.length} stored number${falls.length === 1 ? ' is' : 's are'} higher than the tree. Lower ${falls.length === 1 ? 'it' : 'them'} so the gain is kept:`, '');
    for (const f of falls.slice(0, 40)) out.push(`  ${f.kind}\t${f.file}\t${f.stored} -> ${f.now}`);
    if (falls.length > 40) out.push(`  ... and ${falls.length - 40} more`);
    out.push('', '  node scripts/modules/check-boundaries.mjs --lower', '');
  }
  if (!rises.length && !falls.length) out.push('Module boundaries hold: no count rose and no stored number is stale.');
  out.push(`Totals: ${KINDS.map((k) => `${k} ${totals[k]}`).join(', ')}.`);
  return out.join('\n') + '\n';
}

function main(argv) {
  const flag = (name) => argv.includes(name);
  const value = (name) => (argv.indexOf(name) >= 0 ? argv[argv.indexOf(name) + 1] : undefined);
  const root = resolve(value('--root') ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const baselinePath = resolve(value('--baseline') ?? join(root, 'scripts', 'modules', 'boundary-baseline.tsv'));
  let counts, why, baseline;
  try {
    ({ counts, why } = countTree(root));
    if (flag('--rebuild')) {
      writeFileSync(baselinePath, renderBaseline(counts));
      console.error(`check-boundaries: wrote ${counts.size} rows from the tree as it is. This accepts every rise; review the diff.`);
    }
    if (!existsSync(baselinePath)) throw new Error(`no baseline at ${baselinePath}`);
    baseline = parseBaseline(readFileSync(baselinePath, 'utf8'));
    if (flag('--lower')) {
      let lowered = 0;
      for (const [key, stored] of [...baseline]) {
        const now = counts.get(key) ?? 0;
        if (now >= stored) continue;
        lowered++;
        if (now === 0) baseline.delete(key);
        else baseline.set(key, now);
      }
      writeFileSync(baselinePath, renderBaseline(baseline));
      console.error(`check-boundaries: lowered ${lowered} row${lowered === 1 ? '' : 's'}; no number was raised and no row added.`);
    }
  } catch (err) {
    console.error(`check-boundaries: ${err.message}`);
    process.exit(2);
  }
  const result = compare(counts, baseline);
  const totals = totalsOf(counts);
  const ok = result.rises.length === 0 && result.falls.length === 0;
  process.stdout.write(flag('--json') ? JSON.stringify({ ok, totals, ...result }, null, 2) + '\n' : renderText(result, why, totals));
  process.exit(ok ? 0 : 1);
}

// Run as a script, also when it was started through a symlink: compare the real paths, or a symlinked start would
// load the module, run nothing and exit 0.
const realOf = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
