/**
 * #5169 (blind P2-4 on PR #5545) — the identifier reading in hybrid mode with a live vector leg, not only the
 * keyword-only fallback the other #5169 pins exercise. The keyword leg of the fusion is ranked with the identifier
 * weights (every lexicalSearch call of the request carries them, and the vector leg's vectorSearch runs), the memory scope of a node URN reaches both legs,
 * and an ordinary query carries no weighting at all, so it ranks as on main. The fused order is rank-based, so the
 * vector leg still has its say: the identifier weights are a weight, never a guarantee.
 *
 * The stub embedder gives every text and every stored chunk the same vector, so the vector leg cannot prefer the
 * target; its tie order puts the target last.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { EmbeddingClient } from '../../../lib/embedding/index.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests } from '../../../lib/embedding/index.js';
import { getRetrievalProvider } from '../../../lib/retrieval/postgres.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const DIM = 768;
const vec = () => { const v = new Array(DIM).fill(0); v[1] = 1; return v; };
const embedded: string[] = [];
const stub: EmbeddingClient = {
  provider: 'test', model: 'stub-model', dim: DIM,
  async embed(texts: string[]) { embedded.push(...texts); return texts.map(() => vec()); },
};
const provider = getRetrievalProvider();

const ROOT = 'hyb5169.example';
let reader: string;
let dev: string;
let notes: string;
let target: string;
let manyMentions: string;
let oneMention: string;
let savedUrl: string | undefined;

const ctx = (): Context => ({ db, userId: reader, roles: [] });
const findNodes = (args: Record<string, unknown>) => (resolvers.Query as any).findNodes(null, args, ctx());
const ids = (r: { hits: { node: { id: string } }[] }) => r.hits.map((h) => h.node.id);

const node = async (memoryId: string, loc: string, name: string, content: string | null) => {
  const id = (await db.node.create({ data: { id: generateId(), memoryId, loc, name, content } })).id;
  await db.$executeRawUnsafe(`
    INSERT INTO node_embeddings (id, node_id, memory_id, kind, provider, model, dim, chunk_index, char_start, char_end, chunk_text, embedding, created_at)
    VALUES ('${generateId()}', '${id}', '${memoryId}', 'chunk', 'test', 'stub-model', ${DIM}, 0, 0, 4, 'text', '[${vec().join(',')}]'::vector, now())`);
  return id;
};

beforeAll(async () => {
  await cleanDb(db);
  savedUrl = process.env.EMBEDDING_API_URL;
  process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
  setEmbeddingClientForTests(stub);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Hybrid Org', urn: ROOT } });
  reader = (await db.user.create({ data: { id: generateId(), handle: `hyb-${generateId().slice(-6)}` } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'CONTRIBUTOR' } });
  const mem = async (slug: string) => (await db.memory.create({ data: {
    id: generateId(), organizationId: org.id, urn: `${ROOT}:${slug}`, name: slug, class: 'knowledge',
    vectorIndexEnabled: true, embeddingSource: 'contentChunks',
  } })).id;
  dev = await mem('dev');
  notes = await mem('notes');
  // Mentions first, so table and vector order (all ties) favour them over the target.
  manyMentions = await node(notes, 'notes:checklist', 'Checklist', 'Run dev:preflight first. Then dev:preflight again, and dev:preflight.');
  oneMention = await node(notes, 'notes:aside', 'Aside', 'see dev:preflight');
  target = await node(dev, 'dev:preflight', 'Routing index', null);
}, 120_000);

afterEach(() => { vi.restoreAllMocks(); embedded.length = 0; });
afterAll(() => {
  resetEmbeddingClientForTests();
  if (savedUrl === undefined) delete process.env.EMBEDDING_API_URL; else process.env.EMBEDDING_API_URL = savedUrl;
});

describe('#5169 hybrid mode with a live vector leg', () => {
  it('a loc query: the vector leg ran, every lexical call carried the identifier weights, and the keyword leg ranks the loc match first', async () => {
    const lexical = vi.spyOn(provider, 'lexicalSearch');
    const vector = vi.spyOn(provider, 'vectorSearch');
    const r = await findNodes({ query: 'dev:preflight', mode: 'hybrid' });
    expect(vector).toHaveBeenCalled();
    expect(r.degraded ?? null).toBeNull();
    expect(lexical).toHaveBeenCalled();
    for (const [args] of lexical.mock.calls) expect((args as { weighting?: string }).weighting).toBe('identifier');
    // The keyword leg ranks the loc match first, well clear of the content mentions.
    const keywordLeg = (await lexical.mock.results[0]!.value) as { nodeId: string; score: number }[];
    expect(keywordLeg[0]!.nodeId).toBe(target);
    expect(keywordLeg[0]!.score).toBeGreaterThan(keywordLeg[1]!.score * 10);
    // The fusion is rank-based (RRF), so the fused order also depends on the vector leg: here every vector ties and the
    // tie puts the target last, and the fused page holds it, not necessarily first. A weight, never a guarantee (the
    // guarantee tier is out of #5169's scope).
    expect(ids(r)).toEqual(expect.arrayContaining([target, manyMentions, oneMention]));
  });

  it('a node URN: the embedded text is the loc, and both legs are scoped to the named memory', async () => {
    const lexical = vi.spyOn(provider, 'lexicalSearch');
    const r = await findNodes({ query: `hrn:node:${ROOT}:dev:dev:preflight`, mode: 'hybrid' });
    expect(embedded).toEqual(['dev:preflight']);
    for (const [args] of lexical.mock.calls) {
      expect((args as { memoryIds: string[] }).memoryIds).toEqual([dev]);
      expect((args as { weighting?: string }).weighting).toBe('identifier');
    }
    expect(ids(r)).toEqual([target]);
  });

  it('a plain word carries no weighting, so it ranks as on main', async () => {
    const lexical = vi.spyOn(provider, 'lexicalSearch');
    await findNodes({ query: 'preflight', mode: 'hybrid' });
    expect(lexical).toHaveBeenCalled();
    for (const [args] of lexical.mock.calls) expect((args as { weighting?: string }).weighting).toBeUndefined();
  });
});
