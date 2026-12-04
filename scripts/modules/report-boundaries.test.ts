/**
 * #6153 P0: the module boundary report. A fixture tree pins the counting rules; the real tree pins the text scanner
 * against the TypeScript parser, file by file, so a number in the report is never an artefact of a regular expression.
 */
import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { ALLOWED, FOLDERS, buildReport, folderOf, importsOf, isTest, renderMarkdown, resolveImport } from './report-boundaries.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const SCRIPT = join(HERE, 'report-boundaries.mjs');

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'boundaries-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const TREE = {
  'src/shared/lib/id.ts': 'export const id = 1;\n',
  'src/modules/auth/lib/user.ts': "import { id } from '../../../shared/lib/id.js';\nexport const user = id;\n",
  // core -> auth is allowed; core -> platform is not (one value import, one type-only import of another file)
  'src/modules/core/lib/node.ts':
    "import { user } from '../../auth/lib/user.js';\nimport { app } from '../../platform/lib/app.js';\nimport type { Run } from '../../platform/lib/run.js';\nexport const node = [user, app] as unknown as Run;\n",
  // the same file named twice, once as a type and once as a value: one edge, and it is a value edge
  'src/modules/platform/lib/app.ts':
    "import type { Node } from '../../core/lib/node.js';\nimport { node } from '../../core/lib/node.js';\nexport const app = node as Node;\n",
  'src/modules/platform/lib/run.ts': '// import { x } from "../../team/lib/host.js";\nexport type Run = { id: string };\n',
  'src/modules/team/lib/host.ts': "export const load = () => import('../../core/lib/node.js');\nexport * from '../../platform/lib/run.js';\n",
  // composition may import everything; nothing may import composition
  'src/composition/index.ts': "import '../modules/team/lib/host.js';\nimport { app } from '../modules/platform/lib/app.js';\nexport const main = app;\n",
  'src/modules/core/lib/bad.ts': "import { main } from '../../../composition/index.js';\nexport const bad = main;\n",
  // a test file is on neither end of an edge, but is counted as a test
  'src/modules/core/lib/node.test.ts': "import { main } from '../../../composition/index.js';\nexport const t = main;\n",
  'src/modules/core/lib/fixture.json': '{}\n',
  'src/generated/prisma/index.ts': "import { main } from '../../composition/index.js';\nexport const g = main;\n",
};

describe('#6153 module boundary report', () => {
  it('counts one edge per importing and imported file, and marks the ones that break the order', () => {
    const root = fixture(TREE);
    try {
      const r = buildReport(root);
      expect(r.matrix).toEqual({
        'auth|shared': { edges: 1, typeOnly: 0, allowed: true },
        'core|auth': { edges: 1, typeOnly: 0, allowed: true },
        'core|platform': { edges: 2, typeOnly: 1, allowed: false },
        'platform|core': { edges: 1, typeOnly: 0, allowed: true },
        'team|core': { edges: 1, typeOnly: 0, allowed: true },
        'team|platform': { edges: 1, typeOnly: 0, allowed: true },
        'composition|team': { edges: 1, typeOnly: 0, allowed: true },
        'composition|platform': { edges: 1, typeOnly: 0, allowed: true },
        'core|composition': { edges: 1, typeOnly: 0, allowed: false },
      });
      expect([r.crossFolder, r.notAllowed, r.notAllowedTypeOnly]).toEqual([10, 3, 1]);
      expect(r.perFolder.core).toEqual({ source: 2, tests: 1, other: 1 });
      expect(r.perFolder.composition).toEqual({ source: 1, tests: 0, other: 0 });
      expect(r.topTargets.map((x: { file: string; importingFolder: string; importingFiles: number }) => [x.file, x.importingFolder, x.importingFiles])).toEqual([
        ['src/composition/index.ts', 'core', 1],
        ['src/modules/platform/lib/app.ts', 'core', 1],
        ['src/modules/platform/lib/run.ts', 'core', 1],
      ]);
      // src/generated is not read at all
      expect(r.files).toBe(10);
      expect(r.unplaced).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reports where the map and the tree disagree', () => {
    const root = fixture({
      ...TREE,
      'src/stray.ts': 'export const stray = 1;\n',
      'scripts/modules/map.tsv': ['path\tfolder', 'src/shared/lib/id.ts\tshared', 'src/modules/auth/lib/user.ts\tcore', 'src/modules/core/lib/gone.ts\tcore', ''].join('\n'),
    });
    try {
      const r = buildReport(root);
      expect(r.unplaced).toEqual(['src/stray.ts']);
      expect(r.drift.mapPresent).toBe(true);
      expect(r.drift.otherFolder).toEqual([{ path: 'src/modules/auth/lib/user.ts', map: 'core', tree: 'auth' }]);
      expect(r.drift.noFile).toEqual(['src/modules/core/lib/gone.ts']);
      expect(r.drift.noRow).toContain('src/modules/core/lib/node.ts');
      expect(r.drift.noRow).toContain('src/stray.ts');
      expect(r.drift.noRow).not.toContain('src/shared/lib/id.ts');
      const md = renderMarkdown(r);
      expect(md).toContain('1 file(s) under `src/` sit outside every folder');
      expect(md).toContain('1 map row(s) name a file that does not exist');
      expect(md).toContain('`src/modules/auth/lib/user.ts (map: core, tree: auth)`');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits 0 with imports that break the order, and 2 when there is no tree to read', () => {
    const root = fixture(TREE);
    const empty = mkdtempSync(join(tmpdir(), 'boundaries-empty-'));
    try {
      const ok = spawnSync(process.execPath, [SCRIPT, '--root', root], { encoding: 'utf8' });
      expect(ok.status).toBe(0);
      expect(ok.stdout).toContain('**3 break the allowed order** (1 of those are type-only)');
      expect(ok.stdout).toContain('`scripts/modules/map.tsv` is missing.');
      const json = JSON.parse(execFileSync(process.execPath, [SCRIPT, '--json', '--root', root], { encoding: 'utf8' }));
      expect(json.notAllowed).toBe(3);
      const none = spawnSync(process.execPath, [SCRIPT, '--root', empty], { encoding: 'utf8' });
      expect(none.status).toBe(2);
      expect(none.stderr).toContain('no src directory');
      expect(none.stdout).toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('places a path by its folder and nothing else', () => {
    expect(folderOf('src/modules/core/lib/urn.ts')).toBe('core');
    expect(folderOf('src/shared/lib/id.ts')).toBe('shared');
    expect(folderOf('src/composition/index.ts')).toBe('composition');
    expect(folderOf('src/tools/gh/lib/gitSync.ts')).toBe('tools/gh');
    expect(folderOf('src/tools/other/x.ts')).toBeNull();
    expect(folderOf('src/lib/id.ts')).toBeNull();
    expect(folderOf('scripts/modules/report-boundaries.mjs')).toBeNull();
    expect(isTest('src/shared/lib/id.test.ts')).toBe(true);
    expect(isTest('src/shared/test/layout.ts')).toBe(false);
  });

  it('the allowed table names only known folders, and no folder may import composition', () => {
    expect(Object.keys(ALLOWED).sort()).toEqual([...FOLDERS].sort());
    for (const [folder, may] of Object.entries(ALLOWED) as Array<[string, string[]]>) {
      for (const other of may) expect(FOLDERS, `${folder} -> ${other}`).toContain(other);
      expect(may, folder).not.toContain(folder);
      expect(may, folder).not.toContain('composition');
    }
    // the order of #6153: auth <- core <- platform <- proj <- team
    expect(ALLOWED.auth).toEqual(['shared']);
    expect(ALLOWED.core).not.toContain('platform');
    expect(ALLOWED.platform).not.toContain('proj');
    expect(ALLOWED.proj).not.toContain('team');
  });

  it('reads import statements and skips look-alikes', () => {
    const text = [
      "import a from './a.js';",
      "import type { B } from './b.js';",
      "import { c,\n  d } from '../c.js';",
      "export * from './e.js';",
      "export type { F } from './f.js';",
      "import './side.js';",
      "const g = await import('./g.js');",
      "const h = require('./h.js');",
      "import pkg from 'some-package';",
      "let row: import('./row.js').Row;",
      "type M = typeof import('./mod.js');",
      "// import x from './commented.js';",
      " * import z from './jsdoc.js';",
      "/* import y from './block.js'; */",
      "const later = 1; // see import('./trailing.js')",
      " * {@link import('./linked.js').Linked}",
      "export const s = './not-an-import.js';",
      "const url = `https://example.test/${'./in-template.js'}`;",
      "vi.mock('./mocked.js');",
    ].join('\n');
    expect(importsOf(text)).toEqual([
      { spec: './a.js', typeOnly: false },
      { spec: './b.js', typeOnly: true },
      { spec: '../c.js', typeOnly: false },
      { spec: './e.js', typeOnly: false },
      { spec: './f.js', typeOnly: true },
      { spec: './side.js', typeOnly: false },
      { spec: './g.js', typeOnly: false },
      { spec: './h.js', typeOnly: false },
      { spec: './row.js', typeOnly: true },
      { spec: './mod.js', typeOnly: true },
    ]);
    const files = new Set(['src/x/a.ts', 'src/x/b/index.ts']);
    expect(resolveImport('src/x/y.ts', './a.js', files)).toBe('src/x/a.ts');
    expect(resolveImport('src/x/y.ts', './b', files)).toBe('src/x/b/index.ts');
    expect(resolveImport('src/x/y.ts', './missing.js', files)).toBeNull();
  });

  it('the text scanner finds the same relative imports as the TypeScript parser in every source file of this repository', () => {
    const files: string[] = [];
    const walk = (rel: string): void => {
      for (const e of readdirSync(join(REPO_ROOT, rel), { withFileTypes: true })) {
        if (e.isDirectory()) {
          if (e.name !== 'generated' && e.name !== 'node_modules') walk(`${rel}/${e.name}`);
        } else if (e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') && !isTest(e.name)) files.push(`${rel}/${e.name}`);
      }
    };
    walk('src');
    expect(files.length).toBeGreaterThan(1000);

    const relative = (s: string): boolean => /^\.{1,2}\//.test(s);
    const viaCompiler = (path: string, text: string): string[] => {
      const found: string[] = [];
      const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false);
      const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && relative(node.moduleSpecifier.text)) {
          found.push(`${node.moduleSpecifier.text}|${node.importClause?.isTypeOnly ? 'type' : 'value'}`);
        } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && relative(node.moduleSpecifier.text)) {
          found.push(`${node.moduleSpecifier.text}|${node.isTypeOnly ? 'type' : 'value'}`);
        } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal) && relative(node.argument.literal.text)) {
          found.push(`${node.argument.literal.text}|type`);
        } else if (
          ts.isCallExpression(node) &&
          (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
          node.arguments.length === 1 &&
          ts.isStringLiteral(node.arguments[0]!) &&
          relative((node.arguments[0] as ts.StringLiteral).text)
        ) {
          found.push(`${(node.arguments[0] as ts.StringLiteral).text}|value`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return found.sort();
    };

    const differing: string[] = [];
    let statements = 0;
    for (const path of files) {
      const text = readFileSync(join(REPO_ROOT, path), 'utf8');
      const mine = (importsOf(text) as Array<{ spec: string; typeOnly: boolean }>).map((i) => `${i.spec}|${i.typeOnly ? 'type' : 'value'}`).sort();
      const theirs = viaCompiler(path, text);
      statements += theirs.length;
      if (JSON.stringify(mine) !== JSON.stringify(theirs)) {
        const only = (a: string[], b: string[]): string[] => a.filter((x) => !b.includes(x));
        differing.push(`${path}: scanner only [${only(mine, theirs).join(', ')}], parser only [${only(theirs, mine).join(', ')}]`);
      }
    }
    expect(differing).toEqual([]);
    expect(statements).toBeGreaterThan(5000);
  }, 120_000);
});
