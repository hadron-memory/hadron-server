/**
 * #6153 follow-up (the four `nodesUsed` read sites the effect-slots mutant run left unpinned, BLIND's note on #6333): each of
 * these node reads is announced through `core`'s effect slot `nodesUsed` (`core/lib/nodeUse.ts`), once, as a `read` of the
 * node(s) it returned. This file pins three of them in `core`: `nodeExport` as a PDF, `nodeExport` as Markdown and JSON, and
 * `findNodes` at chunk granularity (one read per DISTINCT parent on the page). The fourth, `appNodes` / `appNodesPage`,
 * needs an App and is pinned in `platform` (`platform/api/graphql/schema/appNodesUsed6153.test.ts`).
 *
 * A recorder is added to the slot beside the composition's own filler and taken out after each test; what it sees is
 * what the door announced. The PDF service is mocked (this module's own client), as in resolvers.nodeExportPdfSections395.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { coreNeeds, type NodeUse } from '../../../needs.js';
import type { EmbeddingClient } from '../../../lib/embedding/index.js';
import { resetEmbeddingClientForTests, setEmbeddingClientForTests } from '../../../lib/embedding/index.js';
import { embedNode } from '../../../jobs/embedNodes.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../lib/pdfClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/pdfClient.js')>()),
  renderMarkdownToPdf: vi.fn(async () => ({ base64: 'UERG', bytes: 3 })),
}));

const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

const DIM = 768;
/** Every chunk and the query embed to the same slot, so every chunk is a vector hit. */
const stub: EmbeddingClient = {
  provider: 'test', model: 'stub-model', dim: DIM,
  async embed(texts: string[]) {
    return texts.map(() => { const v = new Array(DIM).fill(0); v[1] = 1; return v; });
  },
};

type Seen = { use: NodeUse; locs: string[] };
let seen: Seen[];
let putBack: () => void;
let memoryId: string;
let readerId: string;
const ctx = (): Context => ({ db, userId: readerId, roles: [] }) as unknown as Context;
const node = (loc: string, content: string, extra: Record<string, unknown> = {}) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, content, ...extra } as never });

beforeEach(async () => {
  await cleanDb(db);
  // Snapshot the register as the setup filled it, then add a recorder beside the composition's filler.
  putBack = coreNeeds.clearForTests();
  putBack();
  seen = [];
  coreNeeds.provide('nodesUsed', 'fu4-recorder', (_db, use, nodes) => { seen.push({ use, locs: nodes.map((n) => n.loc) }); });
  const org = await db.organization.create({ data: { id: generateId(), name: 'nu6153', urn: 'nu6153' } });
  const reader = await db.user.create({ data: { id: generateId(), handle: 'nu6153-reader' } });
  readerId = reader.id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: reader.id, role: 'READER' } });
  memoryId = (await db.memory.create({
    data: { id: generateId(), organizationId: org.id, urn: 'nu6153:kb', name: 'kb', class: 'knowledge', visibility: 'ORGANIZATION' },
  })).id;
});

afterEach(() => putBack());

describe('#6153 nodeExport announces its read through nodesUsed', () => {
  it('as a PDF: one read of the exported node', async () => {
    const n = await node('guide:intro', 'Body text.');
    const out = await Q.nodeExport({}, { ref: n.id, format: 'PDF' }, ctx());
    expect(out).toMatchObject({ format: 'PDF', data: 'UERG' });
    expect(seen).toEqual([{ use: 'read', locs: ['guide:intro'] }]);
  });

  it.each(['MARKDOWN', 'JSON'] as const)('as %s: one read of the exported node', async (format) => {
    const n = await node('guide:intro', 'Body text.');
    const out = await Q.nodeExport({}, { ref: n.id, format }, ctx());
    expect(out).toMatchObject({ format });
    expect(seen).toEqual([{ use: 'read', locs: ['guide:intro'] }]);
  });
});

describe('#6153 findNodes at chunk granularity announces one read per distinct parent on the page', () => {
  beforeEach(() => {
    process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
    setEmbeddingClientForTests(stub);
  });
  afterAll(() => {
    resetEmbeddingClientForTests();
    delete process.env.EMBEDDING_API_URL;
  });

  it('the passages\' parents, each once', async () => {
    await db.memory.update({ where: { id: memoryId }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks' } });
    for (const loc of ['chunk.a', 'chunk.b']) {
      const n = await node(loc, `${loc} content body about memory`, { embeddingWorkToken: randomUUID(), embeddingPendingAt: new Date() });
      expect(await embedNode(db, n.id)).toBe('embedded');
    }
    seen.length = 0;
    const res = await Q.findNodes(null, { query: 'q', mode: 'vector', granularity: 'chunk', filter: { memoryRefs: [memoryId] } }, ctx());
    expect(res.passages.length).toBeGreaterThan(0);
    const parents = [...new Set(res.passages.map((p: { parentNodeId: string }) => p.parentNodeId))];
    expect(parents.length).toBe(2);
    expect(seen.map((s) => ({ use: s.use, locs: [...s.locs].sort() }))).toEqual([{ use: 'read', locs: ['chunk.a', 'chunk.b'] }]);
  });
});
