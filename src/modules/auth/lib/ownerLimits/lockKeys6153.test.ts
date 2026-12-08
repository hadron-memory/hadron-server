import { describe, expect, it, vi } from 'vitest';
import { lockOwnerLimitKeys } from './gate.js';

type Call = { kind: 'query' | 'execute'; sql: string; values: unknown[] };

function recordingTx(resolved: Array<{ h1: number; h2: number }> = []) {
  const calls: Call[] = [];
  const tag = (kind: Call['kind'], answer: unknown) =>
    vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      calls.push({ kind, sql: strings.join('?').replace(/\s+/g, ' ').trim(), values });
      return answer;
    });
  return { tx: { $queryRaw: tag('query', resolved), $executeRaw: tag('execute', 1) } as never, calls };
}

/**
 * The exact advisory keys of an owner's limits (#6153). They are pinned because every server instance must take the
 * SAME key for the same (owner, limit): during a deploy an older and a newer instance serve one database, and two
 * doors that hashed different texts would both pass the limit.
 */
describe('lockOwnerLimitKeys: the keys it locks', () => {
  it("one key of an organization locks (hashtext('owner-limit:organization:<id>'), hashtext('<limit key>'))", async () => {
    const { tx, calls } = recordingTx();
    await lockOwnerLimitKeys(tx, { organizationId: 'org-1' }, ['nodes']);
    expect(calls).toEqual([
      { kind: 'execute', sql: 'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?))', values: ['owner-limit:organization:org-1', 'nodes'] },
    ]);
  });

  it('several keys of a person are resolved as one set and locked in the order of the resolved pairs', async () => {
    const { tx, calls } = recordingTx([{ h1: 4, h2: 8 }, { h1: 4, h2: -2 }]);
    await lockOwnerLimitKeys(tx, { userId: 'user-1' }, ['nodes', 'memories']);
    expect(calls.map((c) => c.kind)).toEqual(['query', 'execute', 'execute']);
    expect(JSON.parse(calls[0].values[0] as string)).toEqual([
      { domain: 'owner-limit:user:user-1', key: 'nodes' },
      { domain: 'owner-limit:user:user-1', key: 'memories' },
    ]);
    expect(calls[0].sql).toContain('hashtext(k.domain) AS h1, hashtext(k.key) AS h2');
    expect(calls.slice(1).map((c) => c.values)).toEqual([[4, -2], [4, 8]]);
  });
});
