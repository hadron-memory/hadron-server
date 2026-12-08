import { describe, expect, it, vi } from 'vitest';
import { acquireAdvisoryKeySet } from '../../../shared/lib/lockSet.js';
import { acquireLockSet } from './nodeSubtreeLock.js';

type Call = { kind: 'query' | 'execute'; sql: string; values: unknown[] };

/** A transaction stand-in that records each statement and answers the resolution query with the given pairs. */
function recordingTx(resolved: Array<{ h1: number; h2: number }> = []) {
  const calls: Call[] = [];
  const tag = (kind: Call['kind'], answer: unknown) =>
    vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ kind, sql: strings.join('?').replace(/\s+/g, ' ').trim(), values });
      return answer;
    });
  return { tx: { $queryRaw: tag('query', resolved), $executeRaw: tag('execute', 1) } as never, calls };
}

describe("core's lock set is the general one (#6153)", () => {
  it("core's acquireLockSet is this set with a memory id as the domain and a loc as the key", async () => {
    const general = recordingTx([{ h1: 2, h2: 2 }, { h1: 1, h2: 1 }]);
    await acquireAdvisoryKeySet(general.tx, [{ domain: 'mem', key: 'a:b' }, { domain: 'mem', key: 'a' }, { domain: 'mem', key: 'a' }]);
    const cores = recordingTx([{ h1: 2, h2: 2 }, { h1: 1, h2: 1 }]);
    await acquireLockSet(cores.tx, [{ memoryId: 'mem', loc: 'a:b' }, { memoryId: 'mem', loc: 'a' }, { memoryId: 'mem', loc: 'a' }]);
    expect(cores.calls).toEqual(general.calls);
    expect(cores.calls).toHaveLength(3);

    const one = recordingTx();
    await acquireLockSet(one.tx, [{ memoryId: 'mem', loc: 'a' }]);
    expect(one.calls).toEqual([{ kind: 'execute', sql: 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', values: ['mem', 'a'] }]);
  });
});
