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
 * (2) Every name server.ts exported before the move still resolves from '../../../composition/mcp/server.js' and is the same binding as the
 *     module's, so no import path outside src/mcp changes.
 * (3) Presence and absence: each moved helper is a module-scope value binding of its destination module and is not one
 *     of server.ts, read from the TypeScript AST (functions, classes, enums, value-bearing namespaces, every declarator
 *     of a variable statement, destructured names, and `var` declarations inside module-level blocks, which are
 *     module-scoped), so comments and indentation cannot fool it (#5986 BLIND F2, deltas F2, F3).
 * Behaviour is pinned by the existing MCP suites and the tool-surface golden, which this move leaves unchanged.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as server from '../../../composition/mcp/server.js';
import * as edgeWriters from './edgeWriters.js';
import { chainTo, topLevelBindings, withFixture } from '../../../shared/test/serverSeam46.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (f: string): string => readFileSync(resolve(HERE, f), 'utf8');


const SEAM_A = ['urnResolution.ts', 'edgeWriters.ts', 'readProjection.ts'];

/** Each moved helper, by the module it moved to. */
const MOVED: Record<string, string[]> = {
  'urnResolution.ts': ['resolveNodeRefForAuth', 'resolveMemoryByUrn', 'resolveLocFromUrn', 'resolveParentForRead', 'isMemoryHiddenFrom', 'nodeUrn'],
  'edgeWriters.ts': ['resolveEdgeRefs', 'addEdge', 'replaceOutgoingEdges', 'replaceOutgoingEdgesInTransaction', 'addOutgoingEdgesInTransaction', 'describeEdgeUpdate'],
  'readProjection.ts': ['loadCurrentReadProjection', 'renderNodeReadProjection', 'renderBranchOnlyProjection', 'concealUnreadableEdgeEnds', 'noteFragment'],
};

describe('hadron-server#46 seam A', () => {
  describe('source-dependency rule: no seam-A module depends on server.ts, type-only imports included', () => {
    it.each(SEAM_A)('%s: no import chain reaches server.ts; every relative import resolves; no import() is computed', (f) => {
      const { chain, unresolved, computed } = chainTo(resolve(HERE, f));
      expect(unresolved, 'relative imports the walk could not resolve (an unresolved edge could hide a chain)').toEqual([]);
      expect(computed, 'dynamic imports with a computed specifier (their target cannot be known, so it could be server.ts)').toEqual([]);
      expect(chain, `dependency chain: ${chain?.join(' -> ')}`).toBeNull();
    }, 120_000); // the first walk parses every module it reaches (about 8 s of CPU, far longer on a loaded host); later walks reuse it

    it('the walk follows a type-only import, a dynamic import() and a side-effect import to an indirect chain', () => {
      withFixture({
        'a.ts': "import type { B } from './b.js';\nexport const a = 1 as unknown as B;\n",
        'b.ts': "import './c.js';\nexport type B = number;\n",
        'c.ts': "export const load = () => import('../../../composition/mcp/server.js');\n",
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

    it('a computed specifier that begins with a quoted string is reported even when it is the file\'s only import call (#6092 BLIND P2)', () => {
      withFixture({
        'a.ts': "import './b.js';\nimport './c.js';\nexport const a = 1;\n",
        'b.ts': "const name = 'server.js';\nexport const load = () => import('./' + name);\n",
        'c.ts': "const name = 'server.js';\nexport const load = () => require(\"./\" + name);\n",
        'server.ts': 'export const s = 1;\n',
      }, (dir) => {
        const walk = chainTo(resolve(dir, 'a.ts'), resolve(dir, 'server.ts'));
        expect(walk.chain).toBeNull();
        expect(walk.computed).toEqual(["b.ts:2: import('./' + name)", 'c.ts:2: require("./" + name)']);
      });
    });

    it('a computed specifier is reported when a comment or a line break sits between the keyword and the call, or the identifier is escaped (#6092 BLIND delta P2)', () => {
      withFixture({
        'a.ts': "import './b.js';\nimport './c.js';\nimport './d.js';\nexport const a = 1;\n",
        'b.ts': "const name = 'server.js';\nexport const load = () => import /* lazy */ (name);\n",
        'c.ts': "const name = 'server.js';\nexport const load = () => require // why\n  (name);\n",
        'd.ts': "const name = 'server.js';\nexport const load = () => req\\u0075ire(name);\n",
        'server.ts': 'export const s = 1;\n',
      }, (dir) => {
        const walk = chainTo(resolve(dir, 'a.ts'), resolve(dir, 'server.ts'));
        expect(walk.chain).toBeNull();
        expect(walk.computed).toEqual(['b.ts:2: import /* lazy */ (name)', 'c.ts:2: require // why\n  (name)', 'd.ts:2: req\\u0075ire(name)']);
      });
    });

    it('the walk resolves by the project tsconfig (a .mjs specifier reaches its .mts source) and reports an unresolved import', () => {
      withFixture({
        'a.ts': "import { b } from './bridge.mjs';\nimport { gone } from './missing.js';\nexport const a = [b, gone];\n",
        'bridge.mts': "export { s as b } from '../../../composition/mcp/server.js';\n",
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
