import { afterEach, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeLegacySidecar } from './legacySidecar.js';
import { preflightNodeFile, writeNodeFile, type NodeForGit } from './writeNodeToGit.js';

const roots: string[] = [];
const root = () => { const p = mkdtempSync(join(tmpdir(), 'sidecar-boundary-')); roots.push(p); return p; };
afterEach(() => { for (const p of roots.splice(0)) rmSync(p, { recursive: true, force: true }); });
const node: NodeForGit = {
  id: 'boundary-node', loc: 'a', name: 'a', content: 'body', tags: [],
  role: null, isRunnable: null, isPlaceholder: false,
  authorshipKind: null, authoredByTask: null, authoredByRevision: null, outgoingEdges: [],
};

it('confined cleanup removes only edges.yaml and preserves unrelated sidecar content', () => {
  const repo = root(), sidecar = join(repo, '.a');
  mkdirSync(sidecar); writeFileSync(join(sidecar, 'edges.yaml'), '[]');
  writeFileSync(join(sidecar, 'unrelated.txt'), 'KEEP');
  writeNodeFile(repo, node, undefined, false);
  expect(existsSync(join(sidecar, 'edges.yaml'))).toBe(false);
  expect(readFileSync(join(sidecar, 'unrelated.txt'), 'utf8')).toBe('KEEP');
  expect(readFileSync(join(repo, 'a.md'), 'utf8')).toContain('body');
});

it.each(['directory', 'leaf', 'ancestor'] as const)('refuses a linked sidecar %s before allocating the node file', shape => {
  const repo = root(), outside = root();
  writeFileSync(join(outside, 'edges.yaml'), 'OUTSIDE');
  const loc = shape === 'ancestor' ? 'p:a' : 'a';
  if (shape === 'directory') symlinkSync(outside, join(repo, '.a'));
  if (shape === 'leaf') { mkdirSync(join(repo, '.a')); symlinkSync(join(outside, 'edges.yaml'), join(repo, '.a', 'edges.yaml')); }
  if (shape === 'ancestor') symlinkSync(outside, join(repo, 'p'));
  expect(() => writeNodeFile(repo, { ...node, loc }, undefined, false)).toThrow(/Checkout path refused/);
  expect(existsSync(join(repo, 'a.md'))).toBe(false);
  expect(existsSync(join(outside, 'a.md'))).toBe(false);
  expect(readFileSync(join(outside, 'edges.yaml'), 'utf8')).toBe('OUTSIDE');
});

it('reserved sidecars are not traversed or deleted by preflight and bounded cleanup', () => {
  const repo = root(), outside = root();
  mkdirSync(join(repo, '.git')); writeFileSync(join(repo, '.git', 'edges.yaml'), 'METADATA');
  symlinkSync(outside, join(repo, '.git', 'unrelated-link'));
  expect(() => preflightNodeFile(repo, 'git')).not.toThrow();
  removeLegacySidecar(join(repo, '.git'), repo);
  expect(readFileSync(join(repo, '.git', 'edges.yaml'), 'utf8')).toBe('METADATA');
});
