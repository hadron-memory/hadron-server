/**
 * hadron-server#46 seam A: the read/URN/edge helpers moved out of src/mcp/server.ts into purpose-named modules
 * (urnResolution.ts, edgeWriters.ts, readProjection.ts), unchanged.
 *
 * Pinned here:
 * (1) Source-dependency rule, stricter than the gate's "no runtime cycle": no extracted module depends on server.ts
 *     through ANY chain of relative imports, type-only edges included (an `import type` is erased at runtime, but a seam
 *     module that needs a type from server.ts is a seam that has not been cut). Every import form is followed: static,
 *     re-export, side-effect, dynamic import(), type-only. Specifiers are resolved by TypeScript's own module resolution
 *     with this project's tsconfig, and a relative import that does not resolve FAILS the test instead of being
 *     skipped, so no unresolved edge can hide a chain (#5986 BLIND F1, delta F1).
 * (2) Every name server.ts exported before the move still resolves from './server.js' and is the same binding as the
 *     module's, so no import path outside src/mcp changes.
 * (3) Each moved helper is a top-level value binding of its destination module and of no binding in server.ts, read
 *     from the TypeScript AST (functions, classes, enums, every declarator of a variable statement, destructured names),
 *     so comments and indentation cannot fool it (#5986 BLIND F2, delta F2).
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
  return ts.parseJsonConfigFileContent(config, ts.sys, dirname(configPath)).options;
}
const OPTIONS = projectOptions();

type Walk = { chain: string[] | null; visited: number; unresolved: string[] };

/**
 * Breadth-first over every relative import of `start`, resolved with `options`: the import chain to `target` (null when
 * none reaches it) and every relative specifier that resolved to nothing. Package imports are not followed: a package
 * cannot import a file of this repository.
 */
function chainTo(start: string, target: string = SERVER, options: ts.CompilerOptions = OPTIONS): Walk {
  const parent = new Map<string, string | null>([[start, null]]);
  const unresolved: string[] = [];
  const queue = [start];
  while (queue.length) {
    const file = queue.shift()!;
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
        return { chain, visited: parent.size, unresolved };
      }
      queue.push(next);
    }
  }
  return { chain: null, visited: parent.size, unresolved };
}

/** Every top-level value binding a module declares, from the AST: what a second definition of a helper would add. */
function topLevelBindings(source: string, fileName: string): Set<string> {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const out = new Set<string>();
  const addBinding = (name: ts.BindingName): void => {
    if (ts.isIdentifier(name)) out.add(name.text);
    else for (const el of name.elements) if (!ts.isOmittedExpression(el)) addBinding(el.name);
  };
  for (const stmt of sf.statements) {
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) && stmt.name) out.add(stmt.name.text);
    else if (ts.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) addBinding(d.name);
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
    it.each(SEAM_A)('%s: no import chain reaches server.ts, and every relative import resolves', (f) => {
      const { chain, unresolved, visited } = chainTo(resolve(HERE, f));
      expect(unresolved, 'relative imports the walk could not resolve (an unresolved edge could hide a chain)').toEqual([]);
      expect(chain, `dependency chain: ${chain?.join(' -> ')}`).toBeNull();
      expect(visited).toBeGreaterThan(5); // the walk descended into the module's dependencies
    });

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

  describe('each moved helper is declared once: in its destination module, and as no binding of server.ts', () => {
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
      ].join('\n');
      const names = topLevelBindings(src, 'x.ts');
      for (const n of ['first', 'later', 'destructured', 'deep', 'arrayed', 'indented', 'Klass', 'E']) expect(names.has(n), n).toBe(true);
      for (const n of ['inComment', 'alsoInComment', 'insideNamespace']) expect(names.has(n), n).toBe(false);
    });
  });
});
