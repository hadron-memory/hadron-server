/** #5905: deterministic merge-train test decisions, driven by a stub suite and builder. */
import { describe, expect, it, vi } from 'vitest';
// @ts-expect-error — plain .mjs module without declarations
import { testTrain } from './merge-train-test.mjs';

const batch = {
  repo: 'hadron-memory/hadron-server', base: 'a'.repeat(40), head: 'b'.repeat(40),
  worktree: '/disk/train', historical: false,
  merged: Array.from({ length: 6 }, (_, i) => ({ number: i + 1, head: String(i + 1).repeat(40), ref: `w/p${i + 1}`, commit: 'c'.repeat(40) })),
  dropped: [],
};
const ok = { status: 'PASS', failures: [] };
const red = { status: 'FAIL', failures: [{ file: 'src/problem.test.ts', tests: ['breaks'] }] };

describe('#5905 train test', () => {
  it('records a passing batch with its tested head and wall time', async () => {
    const runSuite = vi.fn().mockResolvedValue(ok);
    const result = await testTrain(batch, { runSuite, rebuild: vi.fn(), now: vi.fn().mockReturnValueOnce(1000).mockReturnValue(4500) });
    expect(result).toMatchObject({ version: 1, repo: batch.repo, baseMain: batch.base, batchHead: batch.head, suite: 'PASS', wallSeconds: 3.5, historical: false, flaky: [] });
    expect(runSuite).toHaveBeenCalledOnce();
  });
  it('reruns only failed files once and keeps a flake when the rerun passes', async () => {
    const runSuite = vi.fn().mockResolvedValueOnce(red).mockResolvedValueOnce(ok);
    const rebuild = vi.fn();
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('PASS');
    expect(result.flaky).toEqual(red.failures);
    expect(runSuite.mock.calls[1][1]).toEqual(['src/problem.test.ts']);
    expect(rebuild).not.toHaveBeenCalled();
  });
  it('rebuilds halves and names the breaking PR in a batch of six', async () => {
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const runSuite = vi.fn(async (b: typeof batch) => b.merged.some(p => p.number === 5) ? red : ok);
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('FAIL');
    expect(result.culprit).toEqual({ number: 5, head: '5'.repeat(40), failures: red.failures });
    expect(rebuild.mock.calls.some((c: unknown[]) => (c[0] as unknown[]).length < 6)).toBe(true);
  });
  it('does not falsely blame one PR for an interaction between halves', async () => {
    const rebuild = vi.fn(async (prs: {number:number}[]) => ({ ...batch, merged: prs }));
    const runSuite = vi.fn(async (b: typeof batch) => b.merged.some(p => p.number === 2) && b.merged.some(p => p.number === 5) ? red : ok);
    const result = await testTrain(batch, { runSuite, rebuild });
    expect(result.suite).toBe('FAIL');
    expect(result.culprit).toBeNull();
    expect(result.reason).toMatch(/interaction/i);
  });
  it('never signals processes to stop a suite', async () => {
    const kill = vi.spyOn(process, 'kill');
    try {
      await testTrain(batch, { runSuite: vi.fn().mockResolvedValue(ok), rebuild: vi.fn() });
      expect(kill).not.toHaveBeenCalled();
    } finally { kill.mockRestore(); }
  });
});
