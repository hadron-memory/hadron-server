/**
 * #5094 Acceptance 5 (MCP half): `hadron_find_nodes granularity:chunk` on an encrypted memory prints each passage's header
 * line and one fixed "not stored" line, and does not throw on the null text.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests, type EmbeddingClient } from '../lib/embedding/index.js';
import { embedNode } from '../jobs/embedNodes.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const DIM = 768;
const stub: EmbeddingClient = {
  provider: 'test', model: 'stub-5094', dim: DIM,
  async embed(texts: string[]) { return texts.map(() => { const v = new Array(DIM).fill(0); v[1] = 1; return v; }); },
};
let mcp: ReturnType<typeof createTestableMcpServer>;
let encUrn: string;
let plainUrn: string;

async function memory(name: string, encrypted: boolean) {
  const { graph } = await createDbOrgAndGraph(db, { orgName: `${name}-org`, graphName: `${name}/g` });
  await db.memory.update({ where: { id: graph.id }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks', chunkTokens: 16, chunkOverlap: 4, forceFixedSize: true } });
  const id = generateId();
  await db.node.create({ data: { id, memoryId: graph.id, loc: 'note-one', name: 'note-one', content: `${name} sentinel passage body. `.repeat(40), embeddingWorkToken: randomUUID(), embeddingPendingAt: new Date() } as any });
  expect(await embedNode(db, id)).toBe('embedded');
  // Embedded while plaintext (the sweep holds no key for an encrypted memory), then encrypted: see the GraphQL pin.
  if (encrypted) await db.memory.update({ where: { id: graph.id }, data: { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() } });
  const mem = await db.memory.findUniqueOrThrow({ where: { id: graph.id } });
  return mem.urn.startsWith('hrn:') ? mem.urn : `hrn:mem:${mem.urn}`;
}

beforeEach(async () => {
  await cleanDb(db);
  process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
  setEmbeddingClientForTests(stub);
  encUrn = await memory('encmcp', true);
  plainUrn = await memory('plainmcp', false);
  const user = await db.user.create({ data: { githubId: 509401, githubUsername: 'p5094', handle: 'p5094', roles: [] } });
  mcp = createTestableMcpServer({ userId: user.id, roles: ['ADMIN'], clientId: `user:${user.id}` });
});
afterAll(() => { resetEmbeddingClientForTests(); delete process.env.EMBEDDING_API_URL; });

const find = (memoryUrn: string) => mcp.callToolText('hadron_find_nodes', { memoryUrn, query: 'q', mode: 'vector', granularity: 'chunk' });

describe('#5094 hadron_find_nodes granularity:chunk on an encrypted memory', () => {
  it('prints the header lines and the fixed not-stored line, never the passage text, and does not throw', async () => {
    const out = await find(encUrn);
    expect(out).toMatch(/\[chunk \d+ @ chars \d+-\d+\]/);
    expect(out).toContain('(passage text is not stored for an encrypted memory; read the node with its key and take chars ');
    expect(out).not.toContain('encmcp sentinel passage body');
    expect(out).not.toMatch(/internal_server_error|TypeError|Cannot read/i);
  });

  it('a plaintext memory still prints its passage text', async () => {
    const out = await find(plainUrn);
    expect(out).toContain('plainmcp sentinel passage body');
    expect(out).not.toContain('not stored for an encrypted memory');
  });
});
