/**
 * #5676 item 1 (cor:sec:040:05, cor:api:170:03, cor:api:020:01): `hadron_find_objects` gates the encrypted-data notice through
 * `encryptedNoticeOf`, the one reading the GraphQL `findObjects` resolver already uses, not a hand-rolled
 * `result.encryptedLeftOut || result.degraded`. The real resolver has already narrowed its answer through the helper, so a result the
 * two gates read differently cannot come from a real call (spec FIT, issuecomment-7292532579): these pins stub
 * `resolvers.Query.findObjects` to hand the handler one directly. Output for anything the real resolver returns is unchanged; the
 * byte-identity pin below holds on the old gate and the new one alike.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const auth: AuthContext = { userId: 'u5676', roles: ['READER'], clientId: 'user:u5676' };
const MEM = 'hrn:mem:fo5676.example:enc';

async function callWith(result: Record<string, unknown>): Promise<string> {
  vi.spyOn(resolvers.Query as any, 'findObjects').mockResolvedValue(result);
  return createTestableMcpServer(auth).callToolText('hadron_find_objects', { memoryUrn: MEM, type: 'rec' });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#5676 hadron_find_objects reads the notice through encryptedNoticeOf', () => {
  it('a non-string encryptedLeftOut entry is narrowed out, as the helper does', async () => {
    const out = JSON.parse(await callWith({ objects: [], total: 0, degraded: 'encrypted_data_left_out', encryptedLeftOut: [MEM, 42] }));
    expect(out.encryptedLeftOut).toEqual([MEM]);
    expect(out.degraded).toBe('encrypted_data_left_out');
  });

  it('a degraded code that is not the encrypted one carries no notice', async () => {
    const out = JSON.parse(await callWith({ objects: [], total: 0, degraded: 'stopped_early' }));
    expect(Object.keys(out)).toEqual(['objects', 'total']);
  });

  it('a list with no code reports the encrypted code, as the helper does', async () => {
    const out = JSON.parse(await callWith({ objects: [], total: 0, encryptedLeftOut: [MEM] }));
    expect(out).toEqual({ objects: [], total: 0, degraded: 'encrypted_data_left_out', encryptedLeftOut: [MEM] });
  });

  it('a comma-joined degraded code that includes the encrypted one is kept whole', async () => {
    const out = JSON.parse(await callWith({ objects: [], total: 0, degraded: 'stopped_early,encrypted_data_left_out', encryptedLeftOut: [MEM] }));
    expect(out).toEqual({ objects: [], total: 0, degraded: 'stopped_early,encrypted_data_left_out', encryptedLeftOut: [MEM] });
  });

  it('control: an answer with no notice stays exactly { objects, total }', async () => {
    const out = JSON.parse(await callWith({ objects: [{ k: 1 }], total: 1 }));
    expect(Object.keys(out)).toEqual(['objects', 'total']);
  });

  it('byte-identical on the notice shape the real resolver emits (stubbed fixture): same keys, same order, same text', async () => {
    const text = await callWith({ objects: [], total: 0, degraded: 'encrypted_data_left_out', encryptedLeftOut: [MEM] });
    expect(text).toBe(JSON.stringify({ objects: [], total: 0, degraded: 'encrypted_data_left_out', encryptedLeftOut: [MEM] }, null, 2));
  });
});
