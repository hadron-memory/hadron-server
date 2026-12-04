/**
 * #5094 Acceptance 5 (GraphQL half) and 7: an encrypted memory's passage hits rank as before and carry their locators with
 * `text: null`, executed through the real schema so the nullability of Passage.text is part of the pin; a caller who cannot
 * read the memory gets nothing.
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests, type EmbeddingClient } from '../../../lib/embedding/index.js';
import { embedNode } from '../../../jobs/embedNodes.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const DIM = 768;
const stub: EmbeddingClient = {
  provider: 'test', model: 'stub-5094', dim: DIM,
  async embed(texts: string[]) { return texts.map(() => { const v = new Array(DIM).fill(0); v[1] = 1; return v; }); },
};
const server = new ApolloServer<Context>({ typeDefs, resolvers });
async function run(query: string, ctx: Context, variables?: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: ctx });
  if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
  return res.body.singleResult;
}
const Q = `query($ref:[ID!],$g:SearchGranularity){ findNodes(query:"q", mode:vector, granularity:$g, filter:{memoryRefs:$ref}) {
  passages { parentNodeId chunkIndex charStart charEnd score text } hits { node { id } } } }`;

let encId: string;
let plainId: string;
const nodes: Record<string, string> = {};
const admin = (): Context => ({ db, roles: ['ADMIN'], userId: 'admin-5094' } as Context);

async function seed(memoryId: string, key: string) {
  const id = generateId();
  await db.node.create({ data: { id, memoryId, loc: key, name: key, content: `${key} content body. `.repeat(40), embeddingWorkToken: randomUUID(), embeddingPendingAt: new Date() } as any });
  expect(await embedNode(db, id)).toBe('embedded');
  nodes[key] = id;
}

beforeEach(async () => {
  await cleanDb(db);
  process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
  setEmbeddingClientForTests(stub);
  const enc = await createDbOrgAndGraph(db, { orgName: 'enc-5094', graphName: 'enc/graph' });
  const plain = await createDbOrgAndGraph(db, { orgName: 'plain-5094', graphName: 'plain/graph' });
  encId = enc.graph.id; plainId = plain.graph.id;
  for (const id of [encId, plainId]) {
    await db.memory.update({ where: { id }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks', chunkTokens: 16, chunkOverlap: 4, forceFixedSize: true } });
  }
  // The sweep cannot embed an encrypted memory (it holds no key), so the fixture is embedded while plaintext and the
  // memory then becomes encrypted: the state under test (vectors with no passage text) is reached through the flip rule.
  await seed(encId, 'secret');
  await seed(plainId, 'open');
  await db.memory.update({ where: { id: encId }, data: { isEncrypted: true, vectorIndexEncryptedAckAt: new Date() } });
});

afterAll(() => { resetEmbeddingClientForTests(); delete process.env.EMBEDDING_API_URL; });

describe('#5094 passages of an encrypted memory (GraphQL)', () => {
  it('returns the locators and scores with text null and no GraphQL error', async () => {
    const res = await run(Q, admin(), { ref: [encId], g: 'chunk' });
    expect(res.errors, JSON.stringify(res.errors)).toBeUndefined();
    const passages = (res.data as any).findNodes.passages as Array<Record<string, unknown>>;
    expect(passages.length).toBeGreaterThan(1);
    for (const p of passages) {
      expect(p.parentNodeId).toBe(nodes.secret);
      expect(p.text, 'no text for an encrypted memory').toBeNull();
      expect(typeof p.chunkIndex).toBe('number');
      expect(p.charEnd as number).toBeGreaterThan(p.charStart as number);
      expect(typeof p.score).toBe('number');
    }
  });

  it('a plaintext memory still returns its passage text', async () => {
    const res = await run(Q, admin(), { ref: [plainId], g: 'chunk' });
    expect(res.errors).toBeUndefined();
    const passages = (res.data as any).findNodes.passages as Array<{ text: string; charStart: number; charEnd: number }>;
    expect(passages.length).toBeGreaterThan(1);
    for (const p of passages) expect(typeof p.text).toBe('string');
  });

  it('node-mode vector search of the encrypted memory still ranks its node', async () => {
    const res = await run(Q, admin(), { ref: [encId] });
    expect(res.errors).toBeUndefined();
    expect((res.data as any).findNodes.hits.map((n: any) => n.node.id)).toEqual([nodes.secret]);
  });

  it('a caller who cannot read the memory gets the same concealed empty answer as for a missing one', async () => {
    const stranger = await db.user.create({ data: { id: generateId(), handle: 'stranger-5094', roles: [] } });
    const ctx: Context = { db, roles: [], userId: stranger.id } as Context;
    const hidden = await run(Q, ctx, { ref: [encId], g: 'chunk' });
    const missing = await run(Q, ctx, { ref: [generateId()], g: 'chunk' });
    expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing));
    expect(JSON.stringify(hidden)).not.toContain(nodes.secret);
  });
});
