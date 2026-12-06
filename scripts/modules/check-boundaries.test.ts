/**
 * #6153: the module boundary check. The counts per file may only fall. A fixture tree pins the counting rules and the
 * three verdicts (holds, rose, stale), and fixture texts pin what is a tie and what is not.
 *
 * NO TEST HERE READS THE REAL TREE'S COUNTS. The check is not a required check, and this suite runs in the required
 * `test` job, so it must not compare the tree with the stored numbers (that is the workflow step's work) nor with the
 * report's number. The check reads files with the compiler's parser, so there is no reading of its own to hold
 * against one either.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, compare, countTree, mocksOf, parseBaseline, renderBaseline, tiesOf } from './check-boundaries.mjs';
import { buildReport } from './report-boundaries.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const SCRIPT = join(HERE, 'check-boundaries.mjs');

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'boundary-check-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const run = (root: string, ...args: string[]) => spawnSync('node', [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
const baselineOf = (root: string) => readFileSync(join(root, 'scripts/modules/boundary-baseline.tsv'), 'utf8');
const rows = (counts: Map<string, number>) => Object.fromEntries([...counts].sort());

const TREE: Record<string, string> = {
  'src/shared/lib/db.ts': 'export const db = 1;\n',
  'src/modules/auth/lib/user.ts': "import { db } from '../../../shared/lib/db.js';\nexport const user = db;\n",
  // core -> auth is allowed. core -> platform is not: two files, one of them type-only, and one named twice.
  'src/modules/core/lib/node.ts':
    "import { user } from '../../auth/lib/user.js';\nimport { app } from '../../platform/lib/app.js';\nimport { app as again } from '../../platform/lib/app.js';\n" +
    "import type { Run } from '../../platform/lib/run.js';\nexport const node = [user, app, again] as unknown as Run;\n",
  'src/modules/platform/lib/app.ts': "import { node } from '../../core/lib/node.js';\nexport const app = node;\n",
  'src/modules/platform/lib/run.ts': 'export type Run = { id: string };\n',
  'src/modules/platform/test/factory.ts': 'export const makeApp = () => 1;\n',
  'src/modules/team/lib/host.ts': "export const load = () => import('../../core/lib/node.js');\n",
  'src/composition/server.ts': "import { app } from '../modules/platform/lib/app.js';\nexport const server = app;\n",
  // A core test: platform's source file counts; composition, a test helper and another test file do not.
  'src/modules/core/lib/node.test.ts':
    "import { server } from '../../../composition/server.js';\nimport { makeApp } from '../../platform/test/factory.js';\n" +
    "import { app } from '../../platform/lib/app.js';\nimport { user } from '../../auth/lib/user.js';\nimport './other.test.js';\n" +
    "vi.mock('../../platform/lib/run.js', () => ({}));\nvi.doMock(\"../../auth/lib/user.js\");\nvi.mock(import('../../team/lib/host.js'));\n" +
    "vi.mock('../../../shared/lib/db.js');\nvi.mock('../../../composition/server.js');\nvi.mock('./node.js');\n" +
    "// vi.mock('../../platform/lib/app.js');\nexport const t = [server, makeApp, app, user];\n",
  'src/modules/core/lib/other.test.ts': 'export const o = 1;\n',
  // A platform test may import core (below it) and mocks it: the import is free, the mock of another module counts.
  'src/modules/platform/lib/app.test.ts': "import { node } from '../../core/lib/node.js';\nvi.mock('../../core/lib/node.js');\nexport const t = node;\n",
};

describe('#6153 module boundary check', () => {
  it('counts imported files per file, by the three rules', () => {
    const root = fixture(TREE);
    try {
      expect(rows(countTree(root).counts)).toEqual({
        'import\tsrc/modules/core/lib/node.ts': 2,
        'test-import\tsrc/modules/core/lib/node.test.ts': 1,
        'test-mock\tsrc/modules/core/lib/node.test.ts': 3,
        'test-mock\tsrc/modules/platform/lib/app.test.ts': 1,
      });
      expect(countTree(root).why.get('test-mock\tsrc/modules/core/lib/node.test.ts')).toEqual([
        'src/modules/auth/lib/user.ts',
        'src/modules/platform/lib/run.ts',
        'src/modules/team/lib/host.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads vi.mock and vi.doMock in their three forms and leaves a commented one out', () => {
    expect(mocksOf("vi.mock('./a.js');\n  vi.doMock(\"../b.js\", () => ({}));\nvi.mock(import('./c.js'));\n// vi.mock('./d.js');\n/**\n * vi.mock('./e.js')\n */\nvi.mock('pkg');\n")).toEqual(['./a.js', '../b.js', './c.js']);
    // `vi.mock(import('…'))` names a module to replace; it is not an import of it. A plain `import('…')` beside it is one.
    expect(tiesOf("vi.mock(import('./c.js'));\nconst m = await import('./d.js');\n")).toEqual({ imports: ['./d.js'], mocks: ['./c.js'] });
    // only `vi`'s own method, with a literal argument
    expect(tiesOf("other.vi.mock('./a.js');\nhelper.mock('./c.js');\nvi.mocked(fn);\nvi.mock(name);\nvi\n  .mock('./b.js');\n")).toEqual({ imports: [], mocks: ['./b.js'] });
  });

  it('counts a tie only where it is code: not in a comment, a string, a template or a regular expression', () => {
    // These were the cases of a text lexer the check had first. The parser reads them all; they stay as pins.
    // a block comment whose lines carry no leading star, and a line comment after code
    expect(tiesOf("/*\nvi.mock('./a.js');\nimport { x } from './b.js';\n  require('./c.js')\n*/\nconst y = 1; // import './d.js'\n")).toEqual({ imports: [], mocks: [] });
    // a string and a template that quote code, with an escaped quote and an escaped backtick on the way
    expect(tiesOf("const a = 'vi.mock(\"./a.js\")';\nconst b = \"it\\'s import('./b.js')\";\nconst c = `\nimport { x } from './c.js';\nvi.mock('./d.js');\n\\` still text: require('./e.js')\n`;\n")).toEqual({ imports: [], mocks: [] });
    // inside `${ … }` it is code again, and after it text again; a template nested in the expression is text
    expect(tiesOf("const t = `a ${await import('./real.js')} import('./text.js') ${fn(`require('./inner.js') ${{ k: require('./deep.js') }.k}`)} vi.mock('./t.js')`;\nvi.mock('./after.js');\n")).toEqual({
      imports: ['./real.js', './deep.js'],
      mocks: ['./after.js'],
    });
    // a regular expression holding a quote does not open a string; a division does not open a regular expression
    expect(tiesOf("const re = /['\"`]/g;\nimport './a.js';\nconst q = total / count; const p = (a + b) / 2; import './b.js';\nconst r = x.replace(/\\/\\*[^/]*'/, ''); import './c.js';\n")).toEqual({
      imports: ['./a.js', './b.js', './c.js'],
      mocks: [],
    });
    // a division before a string that holds a slash: read as a regular expression it would swallow the quote
    expect(tiesOf("const q = a / b; const s = '/'; import './a.js';\n")).toEqual({ imports: ['./a.js'], mocks: [] });
    // a brace inside `${ … }` does not end it: what follows the object is still code
    expect(tiesOf("const t = `${[{ a: 1 }, await import('./a.js')]} import('./text.js')`;\n")).toEqual({ imports: ['./a.js'], mocks: [] });
    // after the head of `if`, `while`, `for` or `with` a statement follows, so `/` opens a regular expression there;
    // after any other `)` it divides
    expect(tiesOf("if (x) /'/.test(s); import './a.js';\nwhile (y) /\"/.exec(s); import './b.js';\nfor (const z of zs) /`/.test(z); import './c.js';\n").imports).toEqual(['./a.js', './b.js', './c.js']);
    expect(tiesOf("const r = fn(a) / 2; const s = '/'; import './a.js';\nconst t = (await get()) / n; const u = \"/\"; import './b.js';\n").imports).toEqual(['./a.js', './b.js']);
    // a property named like a head keyword is not one, and a comment between the keyword and its `(` changes nothing
    expect(tiesOf("const r = obj.if(a) / 2; const s = '/'; import './a.js';\nif /* c */ (x) /'/.test(s); import './b.js';\n").imports).toEqual(['./a.js', './b.js']);
    // a postfix `++`, `--` or `!` leaves a value, so `/` divides; a keyword that is a property name is a value too
    expect(tiesOf("const a = n++ / 2; const s = '/'; import './a.js';\nconst b = m-- / 2; const t = '/'; import './b.js';\nconst c = total! / 2; const u = '/'; import './c.js';\nconst d = gen.return / 2; const v = '/'; import './d.js';\n").imports).toEqual([
      './a.js',
      './b.js',
      './c.js',
      './d.js',
    ]);
    // `}` leaves a value when its `{` opened an object, so `/` divides; after a block or a body it opens a regular expression
    expect(
      tiesOf(
        "const v = <any>{} / 2; import './a.js';\nconst w = ({ a: 1 }) / 2; const s = '/'; import './b.js';\nconst x = [{ a: 1 }.a / 2, '/']; import './c.js';\n" +
          "const y = fn({ a: { b: 1 } }.a.b / 2, '/'); import './d.js';\nconst z = `${{ a: 1 }.a / 2} ${'/'}`; import './e.js';\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js']);
    expect(
      tiesOf(
        "if (x) { y(); } /'/.test(s); import './a.js';\nfunction f() { return 1; } /'/.test(s); import './b.js';\nconst g = () => { h(); }; /'/.test(s); import './c.js';\n" +
          "try { a(); } finally { b(); } /'/.test(s); import './d.js';\nif (x) { y(); } else { z(); } /'/.test(s); import './e.js';\nclass K { m() { return 1; } } /'/.test(s); import './f.js';\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js', './f.js']);
    // and the operator forms still open a regular expression
    expect(tiesOf("const a = x !== /'/.test(s); import './a.js';\nconst b = !/'/.test(s); import './b.js';\nconst c = () => { return /'/.test(s); }; import './c.js';\n").imports).toEqual(['./a.js', './b.js', './c.js']);
    // `//` inside a string is not a comment
    expect(tiesOf("const u = 'http://host/x'; import './a.js';\n")).toEqual({ imports: ['./a.js'], mocks: [] });
    // a type literal is not an object and a labelled or a `case` block is not one either: a regular expression that
    // starts the next statement is read as one (three forms a text lexer gets wrong)
    expect(
      tiesOf(
        "async function f(p: { a: number }): Promise<{ b: number }> { return g(p); }\n/'/.test(s); import './a.js';\n" +
          "const n = (v as { k: number }).k / 2; const s = '/'; import './b.js';\nouter: { break outer; }\n/'/.test(s); import './c.js';\n" +
          "switch (x) { case 1: { y(); } }\n/'/.test(s); import './d.js';\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js']);
  });

  it('counts a statement wherever on its line it starts, in every static and dynamic form', () => {
    expect(tiesOf("export const x = 1; import '../../platform/lib/app.js';\n").imports).toEqual(['../../platform/lib/app.js']);
    expect(
      tiesOf(
        "import a from './a.js'; import * as b from './b.js'; import type { C } from './c.js';\nimport {\n  d,\n  type E,\n} from './d.js';\n" +
          "export * from './e.js'; export * as f from './f.js'; export { g } from './g.js'; export type { H } from './h.js';\n" +
          "type I = import('./i.js').I; const j = typeof import('./j.js'); const k = require('./k.js'); const l = await import('./l.js');\n",
      ).imports,
    ).toEqual(['./a.js', './b.js', './c.js', './d.js', './e.js', './f.js', './g.js', './h.js', './i.js', './j.js', './k.js', './l.js']);
    expect(tiesOf("import legacy = require('./m.js');\n").imports).toEqual(['./m.js']);
    // a `.test.mjs` file is read as JavaScript
    expect(tiesOf("import { a } from './a.js';\nvi.mock('./b.js');\nconst r = /'/.test(a); const s = require('./c.js');\n", 'x.test.mjs')).toEqual({ imports: ['./a.js', './c.js'], mocks: ['./b.js'] });
    // not imports: a method of that name, an export that is no re-export, a package, a non-literal argument
    expect(tiesOf("x.require('./a.js'); obj.import('./b.js'); export const from = './c.js'; import pkg from 'pkg'; import(name); import('./d.js', opts);\n").imports).toEqual([]);
    const root = fixture({ ...TREE, 'src/modules/core/lib/late.ts': "export const x = 1; import '../../platform/lib/app.js';\n" });
    try {
      expect(countTree(root).counts.get('import\tsrc/modules/core/lib/late.ts')).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a mock or an import written in a comment or a string of a test is not a rise', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      writeFileSync(
        join(root, 'src/modules/core/lib/doc.test.ts'),
        "/*\nvi.mock('../../platform/lib/run.js');\nimport { app } from '../../platform/lib/app.js';\n*/\nconst sample = `vi.mock('../../platform/lib/run.js')`;\nexport const s = \"import '../../platform/lib/app.js'\" + sample;\n",
      );
      const r = run(root);
      expect(r.stdout).toContain('Module boundaries hold');
      expect(r.status).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('holds when every count equals its stored number, and --rebuild writes exactly that', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(run(root).status, 'no baseline is an error, not a pass').toBe(2);
      expect(run(root, '--rebuild').status).toBe(0);
      expect(baselineOf(root)).toBe(
        'kind\tfile\tcount\nimport\tsrc/modules/core/lib/node.ts\t2\ntest-import\tsrc/modules/core/lib/node.test.ts\t1\n' +
          'test-mock\tsrc/modules/core/lib/node.test.ts\t3\ntest-mock\tsrc/modules/platform/lib/app.test.ts\t1\n',
      );
      const again = run(root);
      expect(again.status).toBe(0);
      expect(again.stdout).toContain('Module boundaries hold');
      expect(again.stdout).toContain('Totals: import 2, test-import 1, test-mock 4.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when a count rises, for an old file and for a file with no row, and names what it reaches', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      // an old file gains a tie
      writeFileSync(join(root, 'src/modules/core/lib/node.ts'), TREE['src/modules/core/lib/node.ts'] + "import '../../team/lib/host.js';\n");
      // a new file starts with one
      writeFileSync(join(root, 'src/modules/auth/lib/fresh.ts'), "import { node } from '../../core/lib/node.js';\nexport const f = node;\n");
      const r = run(root);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('2 counts ROSE');
      expect(r.stdout).toContain('src/modules/core/lib/node.ts\n    imports of a folder its own folder may not import: 2 stored, 3 now.');
      expect(r.stdout).toContain('      src/modules/team/lib/host.ts');
      expect(r.stdout).toContain('src/modules/auth/lib/fresh.ts\n    imports of a folder its own folder may not import: 0 stored, 1 now.');
      const json = JSON.parse(run(root, '--json').stdout);
      expect(json.ok).toBe(false);
      expect(json.rises.map((x: { file: string }) => x.file)).toEqual(['src/modules/auth/lib/fresh.ts', 'src/modules/core/lib/node.ts']);
      // --lower cannot hide a rise: it changes nothing here and the check still fails
      const before = baselineOf(root);
      expect(run(root, '--lower').status).toBe(1);
      expect(baselineOf(root)).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on a stored number the tree no longer reaches, and --lower keeps the gain without raising anything', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      // one tie leaves node.ts; the platform test is deleted; the core test gains a mock (a rise that --lower must not accept)
      writeFileSync(join(root, 'src/modules/core/lib/node.ts'), "import { app } from '../../platform/lib/app.js';\nexport const node = app;\n");
      rmSync(join(root, 'src/modules/platform/lib/app.test.ts'));
      const stale = run(root);
      expect(stale.status).toBe(1);
      expect(stale.stdout).toContain('2 stored numbers are higher than the tree');
      expect(stale.stdout).toContain('import\tsrc/modules/core/lib/node.ts\t2 -> 1');
      expect(stale.stdout).toContain('test-mock\tsrc/modules/platform/lib/app.test.ts\t1 -> 0');
      expect(stale.stdout).toContain('node scripts/modules/check-boundaries.mjs --lower');
      expect(run(root, '--lower').status).toBe(0);
      expect(baselineOf(root)).toBe(
        'kind\tfile\tcount\nimport\tsrc/modules/core/lib/node.ts\t1\ntest-import\tsrc/modules/core/lib/node.test.ts\t1\ntest-mock\tsrc/modules/core/lib/node.test.ts\t3\n',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a baseline it cannot read instead of reading a typo as zero', () => {
    expect(() => parseBaseline('file\tcount\n')).toThrow(/first line/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\t0\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimports\tsrc/a.ts\t1\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\t1\nimport\tsrc/a.ts\t2\n')).toThrow(/repeats/);
    const rowsIn = parseBaseline('kind\tfile\tcount\ntest-mock\tsrc/b.test.ts\t2\nimport\tsrc/a.ts\t1\n');
    expect(renderBaseline(rowsIn)).toBe('kind\tfile\tcount\nimport\tsrc/a.ts\t1\ntest-mock\tsrc/b.test.ts\t2\n');
    expect(compare(new Map([['import\tsrc/a.ts', 1]]), rowsIn)).toEqual({ rises: [], falls: [{ kind: 'test-mock', file: 'src/b.test.ts', stored: 2, now: 0 }] });
  });

  it('runs when it is started through a symlink, and does not exit 0 without checking', () => {
    const root = fixture(TREE);
    try {
      const link = join(root, 'linked-check.mjs');
      symlinkSync(SCRIPT, link);
      // no baseline in the fixture: a run that checks exits 2 and says so; a run that did nothing would exit 0 in silence
      const r = spawnSync('node', [link, '--root', root], { encoding: 'utf8' });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('no baseline');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses to run without the parser instead of reading every file as holding no tie', () => {
    // the two scripts alone, in a directory from which no `typescript` package can be found
    const bare = mkdtempSync(join(tmpdir(), 'boundary-bare-'));
    const root = fixture(TREE);
    try {
      mkdirSync(join(bare, 'scripts/modules'), { recursive: true });
      for (const name of ['check-boundaries.mjs', 'report-boundaries.mjs']) writeFileSync(join(bare, 'scripts/modules', name), readFileSync(join(HERE, name)));
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      const r = spawnSync('node', [join(bare, 'scripts/modules/check-boundaries.mjs'), '--root', root], { encoding: 'utf8', cwd: bare });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain('`typescript` package is not installed');
      expect(r.stdout).not.toContain('Module boundaries hold');
    } finally {
      rmSync(bare, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('the workflow runs the check as its own step, with nothing that swallows its exit code', () => {
    const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/module-boundaries.yml'), 'utf8');
    const code = workflow
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n');
    expect(code).toMatch(/^ {8}run: node scripts\/modules\/check-boundaries\.mjs$/m);
    // the check needs the parser, so the install comes before it, and without any package's install script
    expect(code).toMatch(/^ {6}- run: pnpm install --frozen-lockfile --ignore-scripts$/m);
    expect(code.indexOf('pnpm install')).toBeLessThan(code.indexOf('check-boundaries.mjs'));
    expect(code).not.toMatch(/continue-on-error/);
    expect(code).not.toMatch(/check-boundaries\.mjs.*(\|\||;|&&)/);
  });

  it('reads more than the report where the report reads lines: the two numbers are not held equal', () => {
    // The report's scanner takes a static statement only at the start of a line; the check parses and takes it wherever it starts.
    // So the check can count a tie the report does not print, and no test may require the two totals to be equal: on
    // the real tree that would put a boundary outcome into the required `test` job.
    const root = fixture({ ...TREE, 'src/modules/core/lib/late.ts': "export const x = 1; import '../../platform/lib/app.js';\n" });
    try {
      const checked = [...countTree(root).counts].filter(([k]) => k.startsWith('import\t')).reduce((n, [, c]) => n + c, 0);
      expect(checked).toBe(3);
      expect(buildReport(root).notAllowed).toBe(2);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    expect(KINDS).toEqual(['import', 'test-import', 'test-mock']);
  });
});
