import { describe, expect, it } from 'vitest';
import { classify, shardList } from './unit-test-scope.mjs';

describe('unit test scope (#5787)', () => {
  it('always runs full for merge groups, even with no changes', () => {
    expect(classify('merge_group', [], [])).toBe('full');
  });
  it.each([
    'prisma/schema.prisma', 'prisma/a.sql', 'prisma.config.ts', 'vitest.config.ts', 'vite.config.ts',
    'tsconfig.json', 'tsconfig.scripts.json', 'src/test/helpers.ts', 'src/test/fixtures/a.json',
    'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc', '.nvmrc',
    '.github/workflows/test.yml', 'scripts/ci/watchdog.sh',
  ])('forces the full suite for %s', (path) => {
    expect(classify('pull_request', [{ status: 'M', path }], [])).toBe('full');
  });
  it('runs full when a non-test source is deleted', () => {
    expect(classify('pull_request', [{ status: 'D', path: 'src/lib/a.ts' }], [])).toBe('full');
  });
  it('allows harness test files through related selection', () => {
    expect(classify('pull_request', [{ status: 'M', path: 'src/test/a.test.ts' }], ['src/test/a.test.ts'])).toBe('related');
  });
  it('reports none when no tests are selected', () => {
    expect(classify('pull_request', [{ status: 'M', path: 'docs/a.md' }], [])).toBe('none');
  });
  it('sizes shards by the selection relative to the whole suite', () => {
    expect(shardList(1, 2000, 4)).toEqual([1]);
    expect(shardList(2000, 2000, 4)).toEqual([1, 2, 3, 4]);
    expect(shardList(1001, 2000, 4)).toEqual([1, 2, 3]);
  });
});
