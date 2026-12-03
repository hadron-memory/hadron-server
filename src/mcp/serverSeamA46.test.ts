/**
 * hadron-server#46 seam A: the read/URN/edge helpers moved out of src/mcp/server.ts into purpose-named modules
 * (urnResolution.ts, edgeWriters.ts, readProjection.ts), unchanged.
 *
 * Pinned here:
 * (1) Source-dependency rule, stricter than the gate's "no runtime cycle": no extracted module depends on server.ts
 *     through ANY chain of relative imports, type-only edges included (an `import type` is erased at runtime, but a seam
 *     module that needs a type from server.ts is a seam that has not been cut). Every import form is followed: static,
 *     re-export, side-effect, dynamic import(), type-only. Specifiers are resolved by ts.resolveModuleName with the
 *     compiler options parsed from this project's tsconfig (moduleResolution Bundler, which has no per-import resolution
 *     mode); a tsconfig that does not parse cleanly fails the test. A relative import that does not resolve FAILS the
 *     test instead of being skipped, and so does a dynamic import() whose specifier is not a string literal, since its
 *     target cannot be known, so no unresolved or computed edge can hide a chain (#5986 BLIND F1, deltas F1).
 * (2) Every name server.ts exported before the move still resolves from './server.js' and is the same binding as the
 *     module's, so no import path outside src/mcp changes.
 * (3) Presence and absence: each moved helper is a module-scope value binding of its destination module and is not one
 *     of server.ts, read from the TypeScript AST (functions, classes, enums, value-bearing namespaces, every declarator
 *     of a variable statement, destructured names, and `var` declarations inside module-level blocks, which are
 *     module-scoped), so comments and indentation cannot fool it (#5986 BLIND F2, deltas F2, F3).
 * Behaviour is pinned by the existing MCP suites and the tool-surface golden, which this move leaves unchanged.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import * as server from './server.js';
import * as edgeWriters from './edgeWriters.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = resolve(HERE, 'server.ts');
const read = (f: string): string => readFileSync(resolve(HERE, f), 'utf8');

/** This project's compiler options, as tsc reads them, so the walk resolves exactly as the build does. */
function projectOptions(): ts.CompilerOptions {
  const configPath = ts.findConfigFile(HERE, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) throw new Error('tsconfig.json not found above src/mcp');
  const { config, error } = ts.readConfigFile(configPath, ts.sys.readFile);
  if (error) throw new Error(ts.flattenDiagnosticMessageText(error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath));
  if (parsed.errors.length) throw new Error(parsed.errors.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')).join('\n'));
  return parsed.options;
}
const OPTIONS = projectOptions();

type Walk = { chain: string[] | null; visited: number; unresolved: string[]; computed: string[] };

/** Every import() or require() in `source` whose specifier is not a string literal: a target the walk cannot know. */
function computedImports(source: string, fileName: string): string[] {
  // A cheap textual prefilter: only a file with an import( or require( not directly followed by a quote can hold a
  // computed specifier (a backtick passes, since a template with ${} is computed). The AST decides for those files only.
  if (!/\b(?:import|require)\s*\(\s*(?!['"])/.test(source)) return [];
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const arg = node.arguments[0];
      if ((isImport || isRequire) && arg && !ts.isStringLiteralLike(arg)) {
        out.push(`${fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ${node.getText(sf)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/**
 * Breadth-first over every relative import of `start`, resolved with `options`: the import chain to `target` (null when
 * none reaches it) and every relative specifier that resolved to nothing. Package imports are not followed: a package
 * cannot import a file of this repository.
 */
function chainTo(start: string, target: string = SERVER, options: ts.CompilerOptions = OPTIONS): Walk {
  const parent = new Map<string, string | null>([[start, null]]);
  const unresolved: string[] = [];
  const computed: string[] = [];
  const queue = [start];
  while (queue.length) {
    const file = queue.shift()!;
    computed.push(...computedImports(readFileSync(file, 'utf8'), relative(dirname(target), file)));
    // preProcessFile lists import/export-from declarations (side-effect and type-only included), dynamic import() and require().
    for (const { fileName: spec } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
      if (!spec.startsWith('.')) continue;
      const hit = ts.resolveModuleName(spec, file, options, ts.sys).resolvedModule;
      if (!hit) {
        unresolved.push(`${relative(dirname(target), file)}: '${spec}'`);
        continue;
      }
      const next = resolve(hit.resolvedFileName);
      if (parent.has(next)) continue;
      parent.set(next, file);
      if (next === target) {
        const chain: string[] = [];
        for (let n: string | null = next; n; n = parent.get(n) ?? null) chain.unshift(relative(dirname(target), n));
        return { chain, visited: parent.size, unresolved, computed };
      }
      queue.push(next);
    }
  }
  return { chain: null, visited: parent.size, unresolved, computed };
}

/** Every top-level value binding a module declares, from the AST: what a second definition of a helper would add. */
function topLevelBindings(source: string, fileName: string): Set<string> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Set<string>();
  const addBinding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) out.add(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  // `var` is function-scoped: one inside a module-level block (if, for, try, a bare block) binds at module scope.
  const varsInBlocks = (node: ts.Node): void => {
    if (ts.isFunctionLike(node) || ts.isClassLike(node) || ts.isModuleDeclaration(node)) return;
    if (ts.isVariableDeclarationList(node) && !(node.flags & ts.NodeFlags.BlockScoped)) for (const d of node.declarations) addBinding(d.name);
    ts.forEachChild(node, varsInBlocks);
  };
  for (const stmt of sf.statements) {
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) out.add(stmt.name.text);
    else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) out.add(stmt.name.text);
    else if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) addBinding(d.name);
    else ts.forEachChild(stmt, varsInBlocks);
  }
  return out;
}

const SEAM_A = ['urnResolution.ts', 'edgeWriters.ts', 'readProjection.ts'];

/** Each moved helper, by the module it moved to. */
const MOVED: Record<string, string[]> = {
  'urnResolution.ts': ['resolveNodeRefForAuth', 'resolveMemoryByUrn', 'resolveLocFromUrn', 'resolveParentForRead', 'isMemoryHiddenFrom', 'nodeUrn'],
  'edgeWriters.ts': ['resolveEdgeRefs', 'addEdge', 'replaceOutgoingEdges', 'replaceOutgoingEdgesInTransaction', 'addOutgoingEdgesInTransaction', 'describeEdgeUpdate'],
  'readProjection.ts': ['loadCurrentReadProjection', 'renderNodeReadProjection', 'renderBranchOnlyProjection', 'concealUnreadableEdgeEnds', 'noteFragment'],
};

/** A scratch directory of fixture modules, removed after `fn`. */
function withFixture(files: Record<string, string>, fn: (dir: string) => void): void {
  const dir = mkdtempSync(resolve(tmpdir(), 'seamA46-'));
  try {
    for (const [name, body] of Object.entries(files)) writeFileSync(resolve(dir, name), body);
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('hadron-server#46 seam A', () => {
  describe('source-dependency rule: no seam-A module depends on server.ts, type-only imports included', () => {
    it.each(SEAM_A)('%s: no import chain reaches server.ts; every relative import resolves; no import() is computed', (f) => {
      const { chain, unresolved, computed } = chainTo(resolve(HERE, f));
      expect(unresolved, 'relative imports the walk could not resolve (an unresolved edge could hide a chain)').toEqual([]);
      expect(computed, 'dynamic imports with a computed specifier (their target cannot be known, so it could be server.ts)').toEqual([]);
      expect(chain, `dependency chain: ${chain?.join(' -> ')}`).toBeNull();
    }, 30_000); // the walk reads every file the module reaches (about 1 s each on a loaded host)

    it('the walk follows a type-only import, a dynamic import() and a side-effect import to an indirect chain', () => {
      withFixture({
        'a.ts': "import type { B } from './b.js';\nexport const a = 1 as unknown as B;\n",
        'b.ts': "import './c.js';\nexport type B = number;\n",
        'c.ts': "export const load = () => import('./server.js');\n",
        'server.ts': 'export const s = 1;\n',
        'leaf.ts': 'export const leaf = 1;\n',
      }, (dir) => {
        expect(chainTo(resolve(dir, 'a.ts'), resolve(dir, 'server.ts')).chain).toEqual(['a.ts', 'b.ts', 'c.ts', 'server.ts']);
        expect(chainTo(resolve(dir, 'leaf.ts'), resolve(dir, 'server.ts')).chain).toBeNull();
      });
    });

    it('a computed import() specifier anywhere in the walked graph is reported, not silently skipped', () => {
      withFixture({
        'a.ts': "import './b.js';\nexport const a = 1;\n",
        'b.ts': "const name = 'server.js';\nexport const load = () => import('./' + name);\nexport const lit = () => import(`./leaf.js`);\n",
        'leaf.ts': 'export const leaf = 1;\n',
        'server.ts': 'export const s = 1;\n',
      }, (dir) => {
        const walk = chainTo(resolve(dir, 'a.ts'), resolve(dir, 'server.ts'));
        expect(walk.chain).toBeNull(); // the bypass: no edge to server.ts is visible to the walk ...
        expect(walk.computed).toEqual(["b.ts:2: import('./' + name)"]); // ... so the computed specifier is what fails
      });
    });

    it('the walk resolves by the project tsconfig (a .mjs specifier reaches its .mts source) and reports an unresolved import', () => {
      withFixture({
        'a.ts': "import { b } from './bridge.mjs';\nimport { gone } from './missing.js';\nexport const a = [b, gone];\n",
        'bridge.mts': "export { s as b } from './server.js';\n",
        'server.ts': 'export const s = 1;\n',
      }, (dir) => {
        const walk = chainTo(resolve(dir, 'a.ts'), resolve(dir, 'server.ts'));
        expect(walk.chain).toEqual(['a.ts', 'bridge.mts', 'server.ts']);
        expect(walk.unresolved).toEqual(["a.ts: './missing.js'"]);
      });
    });
  });

  it('server.ts still exports the edge helpers it exported before the move, as the same bindings', () => {
    for (const name of ['resolveEdgeRefs', 'addEdge', 'replaceOutgoingEdges', 'describeEdgeUpdate'] as const) {
      expect(typeof server[name]).toBe('function');
      expect(server[name]).toBe(edgeWriters[name]);
    }
  });

  describe('presence and absence: each moved helper is bound in its destination module and not in server.ts', () => {
    const serverBindings = topLevelBindings(read('server.ts'), 'server.ts');
    it.each(Object.entries(MOVED))('helpers moved to %s', (module, names) => {
      const moduleBindings = topLevelBindings(read(module), module);
      for (const name of names) {
        expect(moduleBindings.has(name), `${name} is not a top-level binding of ${module}`).toBe(true);
        expect(serverBindings.has(name), `${name} is bound again in server.ts`).toBe(false);
      }
    });

    it('the AST read sees forms a line regex misses, and ignores comments', () => {
      const src = [
        '// export function inComment() {}',
        '/* const alsoInComment = 1; */',
        'const first = 1, later = 2;',
        'export const { destructured, nested: { deep } } = obj;',
        'export const [arrayed] = list;',
        'namespace N {',
        '  export function insideNamespace() {}',
        '}',
        '  export async function indented() {}',
        'export class Klass {}',
        'enum E { A }',
        'if (enabled) { var inIfBlock = 1; } else { for (var inFor = 0; ;) break; }',
        'try { var inTry = 1; } catch { let blockScoped = 1; }',
        'function f() { var inFunction = 1; }',
      ].join('\n');
      const names = topLevelBindings(src, 'x.ts');
      for (const n of ['first', 'later', 'destructured', 'deep', 'arrayed', 'indented', 'Klass', 'E', 'N', 'inIfBlock', 'inFor', 'inTry', 'f']) expect(names.has(n), n).toBe(true);
      for (const n of ['inComment', 'alsoInComment', 'insideNamespace', 'blockScoped', 'inFunction']) expect(names.has(n), n).toBe(false);
    });
  });
});
