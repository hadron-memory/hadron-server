/**
 * hadron-server#46 seam A: the read/URN/edge helpers moved out of src/mcp/server.ts into purpose-named modules
 * (urnResolution.ts, edgeWriters.ts, readProjection.ts), unchanged.
 *
 * Pinned here: (1) no extracted module reaches server.ts through ANY chain of relative imports (the gate's "no cycle"):
 * static, re-export, dynamic and type-only imports, followed transitively, so a cycle through a dependency such as
 * access-control.ts fails here too (#5986 BLIND F1); (2) every name server.ts exported before the move still resolves
 * from './server.js' and is the same binding as the module's, so no import path outside src/mcp changes; (3) each moved
 * helper is declared in its destination module and in no form (function, const, let, var, class) in server.ts, so there
 * is one definition and no drifting copy (#5986 BLIND F2).
 * Behaviour is pinned by the existing MCP suites and the tool-surface golden, which this move leaves unchanged.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

/** A relative specifier resolved the way the TS/ESM build resolves it ('./x.js' is x.ts); null for a package import. */
function resolveSpecifier(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec);
  const candidates = [base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'), `${base}.ts`, resolve(base, 'index.ts')];
  return candidates.find((c) => existsSync(c)) ?? null;
}

/** Breadth-first over every relative import of `start`; the import chain to `target`, or null when none reaches it. */
function chainTo(start: string, target: string = SERVER): { chain: string[] | null; visited: number } {
  const parent = new Map<string, string | null>([[start, null]]);
  const queue = [start];
  while (queue.length) {
    const file = queue.shift()!;
    // preProcessFile lists import/export-from declarations, `import type`, dynamic import() and require() calls.
    for (const { fileName } of ts.preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
      const next = resolveSpecifier(file, fileName);
      if (!next || parent.has(next)) continue;
      parent.set(next, file);
      if (next === target) {
        const chain: string[] = [];
        for (let n: string | null = next; n; n = parent.get(n) ?? null) chain.unshift(relative(dirname(target), n));
        return { chain, visited: parent.size };
      }
      queue.push(next);
    }
  }
  return { chain: null, visited: parent.size };
}

const SEAM_A = ['urnResolution.ts', 'edgeWriters.ts', 'readProjection.ts'];

/** Each moved helper, by the module it moved to. */
const MOVED: Record<string, string[]> = {
  'urnResolution.ts': ['resolveNodeRefForAuth', 'resolveMemoryByUrn', 'resolveLocFromUrn', 'resolveParentForRead', 'isMemoryHiddenFrom', 'nodeUrn'],
  'edgeWriters.ts': ['resolveEdgeRefs', 'addEdge', 'replaceOutgoingEdges', 'replaceOutgoingEdgesInTransaction', 'addOutgoingEdgesInTransaction', 'describeEdgeUpdate'],
  'readProjection.ts': ['loadCurrentReadProjection', 'renderNodeReadProjection', 'renderBranchOnlyProjection', 'concealUnreadableEdgeEnds', 'noteFragment'],
};
const declaration = (name: string): RegExp =>
  new RegExp(`^(?:export\\s+)?(?:(?:async\\s+)?function\\*?\\s+${name}\\b|(?:const|let|var)\\s+${name}\\b|class\\s+${name}\\b)`, 'm');

describe('hadron-server#46 seam A', () => {
  it.each(SEAM_A)('%s reaches server.ts through no chain of relative imports', (f) => {
    const { chain, visited } = chainTo(resolve(HERE, f));
    expect(chain, `import cycle: ${chain?.join(' -> ')}`).toBeNull();
    expect(visited).toBeGreaterThan(1); // the walk followed the module's imports, it did not stop at the start
  });

  it('the walk finds an indirect chain through a type-only import and a dynamic import()', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'seamA46-'));
    try {
      writeFileSync(resolve(dir, 'a.ts'), "import type { B } from './b.js';\nexport const a = 1 as unknown as B;\n");
      writeFileSync(resolve(dir, 'b.ts'), "export type B = number;\nexport const load = () => import('./server.js');\n");
      writeFileSync(resolve(dir, 'server.ts'), 'export const s = 1;\n');
      writeFileSync(resolve(dir, 'c.ts'), "export const c = 1;\n");
      expect(chainTo(resolve(dir, 'a.ts'), resolve(dir, 'server.ts')).chain).toEqual(['a.ts', 'b.ts', 'server.ts']);
      expect(chainTo(resolve(dir, 'c.ts'), resolve(dir, 'server.ts')).chain).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('server.ts still exports the edge helpers it exported before the move, as the same bindings', () => {
    for (const name of ['resolveEdgeRefs', 'addEdge', 'replaceOutgoingEdges', 'describeEdgeUpdate'] as const) {
      expect(typeof server[name]).toBe('function');
      expect(server[name]).toBe(edgeWriters[name]);
    }
  });

  it.each(Object.entries(MOVED))('the helpers moved to %s are declared there, and in no form in server.ts', (module, names) => {
    const serverSrc = read('server.ts');
    const moduleSrc = read(module);
    for (const name of names) {
      expect(moduleSrc, `${name} is not declared in ${module}`).toMatch(declaration(name));
      expect(serverSrc, `${name} is declared again in server.ts`).not.toMatch(declaration(name));
    }
  });
});
