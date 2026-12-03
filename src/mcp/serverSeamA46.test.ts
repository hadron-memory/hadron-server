/**
 * hadron-server#46 seam A: the read/URN/edge helpers moved out of src/mcp/server.ts into purpose-named modules
 * (urnResolution.ts, edgeWriters.ts, readProjection.ts), unchanged.
 *
 * Pinned here: (1) no extracted module imports ./server.js (the gate's "no cycle"); (2) every name server.ts exported
 * before the move still resolves from './server.js' and is the same binding as the module's, so no import path
 * outside src/mcp changes; (3) the moved helpers are no longer declared in server.ts (one definition, no drifting copy).
 * Behaviour is pinned by the existing MCP suites and the tool-surface golden, which this move leaves unchanged.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as server from './server.js';
import * as edgeWriters from './edgeWriters.js';

const read = (f: string): string => readFileSync(new URL(f, import.meta.url), 'utf8');
const SEAM_A = ['./urnResolution.ts', './edgeWriters.ts', './readProjection.ts'];

describe('hadron-server#46 seam A', () => {
  it.each(SEAM_A)('%s never imports ./server.js', (f) => {
    expect(read(f)).not.toMatch(/from\s+'\.\/server\.js'/);
  });

  it('server.ts still exports the edge helpers it exported before the move, as the same bindings', () => {
    for (const name of ['resolveEdgeRefs', 'addEdge', 'replaceOutgoingEdges', 'describeEdgeUpdate'] as const) {
      expect(typeof server[name]).toBe('function');
      expect(server[name]).toBe(edgeWriters[name]);
    }
  });

  it('the moved helpers are declared once, in their module, not again in server.ts', () => {
    const src = read('./server.ts');
    const moved = [
      'resolveNodeRefForAuth', 'resolveMemoryByUrn', 'resolveLocFromUrn', 'resolveParentForRead', 'isMemoryHiddenFrom', 'nodeUrn',
      'resolveEdgeRefs', 'addEdge', 'replaceOutgoingEdges', 'replaceOutgoingEdgesInTransaction', 'addOutgoingEdgesInTransaction', 'describeEdgeUpdate',
      'loadCurrentReadProjection', 'renderNodeReadProjection', 'renderBranchOnlyProjection', 'concealUnreadableEdgeEnds', 'noteFragment',
    ];
    for (const name of moved) expect(src).not.toMatch(new RegExp(`^(export )?(async )?function ${name}\\b`, 'm'));
  });
});
