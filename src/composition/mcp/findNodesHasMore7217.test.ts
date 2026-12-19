/**
 * hadron-server#7217 (cor:api:120:04, cor:api:090:04): `hadron_find_nodes` passes `FindNodesResult.hasMore` on and
 * takes an `offset`, so an agent can tell a full last page from a page with more behind it and fetch the next one.
 *
 * - `hasMore: true` prints `[has_more]` with the offset to send next; `false` prints no paging note; `null` (vector,
 *   hybrid, any `minScore`, passages) prints `[has_more_unknown]`, never the `false` output.
 * - The next offset is the offset sent plus the page size used after the clamp (10 for a query, 20 for survey mode,
 *   clamped to 1..200), never plus the hits shown.
 * - `offset` goes through `normalizeFindNodesPaging`: truncated, floored at 0, at most 2147483647 (larger is
 *   refused); a page past the end is an empty page, not an error.
 * - The empty pages that are terminal for a stated reason keep their output, with no paging note.
 *
 * The keyword cases run the real resolver on seeded nodes. The cases a real read cannot be made to produce on demand
 * (an empty page with more behind it, a hydrated page shorter than the page size, a vector or passage page without an
 * embedder) wrap the real resolver with a spy and change only the field under test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { resolvers } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from './server.js';

const MEM = 'hrn:mem:fn7217:m';
let userId: string;
let memId: string;
const nodeIds: string[] = [];

const call = (args: Record<string, unknown>): Promise<string> =>
  createTestableMcpServer({ userId, roles: [], clientId: `user:${userId}` }).callToolText('hadron_find_nodes', {
    memoryUrn: MEM,
    brief: true,
    ...args,
  });

/** The offset the `[has_more]` / `[has_more_unknown]` note tells the agent to send next, or null when there is none. */
const nextOffset = (text: string): number | null => {
  const m = /send offset: (\d+)/.exec(text);
  return m ? Number(m[1]) : null;
};
const hitCount = (text: string): number => (text.match(/^- \*\*hrn:node:/gm) ?? []).length;

/** Wrap the real findNodes and let `edit` change its envelope; returns the spy so a test can read the args sent. */
function wrapFindNodes(edit: (r: Record<string, any>, args: Record<string, any>) => Record<string, any>) {
  const real = resolvers.Query.findNodes.bind(resolvers.Query);
  return vi
    .spyOn(resolvers.Query as any, 'findNodes')
    .mockImplementation(async (p: unknown, a: any, c: unknown) => edit({ ...(await (real as any)(p, a, c)) }, a));
}

beforeEach(async () => {
  await cleanDb(db);
  nodeIds.length = 0;
  const orgId = (await db.organization.create({ data: { id: generateId(), name: 'fn7217', urn: 'fn7217' } })).id;
  userId = (await db.user.create({ data: { id: generateId(), handle: 'fn7217-u', email: 'fn7217-u@example.test' } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'OWNER' } });
  memId = (await db.memory.create({ data: { id: generateId(), name: 'm', urn: 'fn7217:m', class: 'knowledge', organizationId: orgId, vectorIndexEnabled: false } })).id;
  // 12 nodes match "pagerprobe"; 3 more do not, so survey mode lists 15 + nothing else.
  for (let i = 0; i < 15; i++) {
    const loc = `n${String(i).padStart(2, '0')}`;
    const id = generateId();
    nodeIds.push(id);
    await db.node.create({ data: { id, memoryId: memId, loc, name: loc, content: i < 12 ? `pagerprobe body ${i}` : `other body ${i}` } });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('#7217 hasMore true: [has_more] with the next offset', () => {
  it('keyword page with more behind it names the next offset (offset sent + page size)', async () => {
    const text = await call({ query: 'pagerprobe', limit: 5 });
    expect(hitCount(text)).toBe(5);
    expect(text).toContain('[has_more]');
    expect(text).not.toContain('[has_more_unknown]');
    expect(nextOffset(text)).toBe(5);
    // The note comes after the hits.
    expect(text.indexOf('[has_more]')).toBeGreaterThan(text.lastIndexOf('- **hrn:node:'));
  });

  it('the second page is reachable with the offset the first page named', async () => {
    const first = await call({ query: 'pagerprobe', limit: 5 });
    const second = await call({ query: 'pagerprobe', limit: 5, offset: nextOffset(first) });
    expect(hitCount(second)).toBe(5);
    expect(nextOffset(second)).toBe(10);
    const firstUrns = new Set(first.match(/hrn:node:[^*\s]+/g));
    for (const urn of second.match(/hrn:node:[^*\s]+/g) ?? []) expect(firstUrns.has(urn)).toBe(false);
  });

  it('a query with no limit uses the page size 10: next offset 10', async () => {
    const text = await call({ query: 'pagerprobe' });
    expect(hitCount(text)).toBe(10);
    expect(nextOffset(text)).toBe(10);
  });

  it('survey mode with no limit uses the page size 20: next offset offset+20', async () => {
    const text = await call({ query: '*', limit: undefined, offset: 0 });
    // 15 nodes, page 20: the exact last page. Ask a page of 4 to see the survey arithmetic with more behind.
    expect(text).not.toContain('[has_more');
    const paged = await call({ query: '*', limit: 4, offset: 2 });
    expect(nextOffset(paged)).toBe(6);
    const surveyDefault = wrapFindNodes((r) => ({ ...r, hasMore: true }));
    const forced = await call({ query: '*', offset: 3 });
    expect((surveyDefault.mock.calls[0] as any[])[1].limit).toBe(20);
    expect(nextOffset(forced)).toBe(23);
  });

  it('a limit over 200 is clamped before the next offset is computed', async () => {
    wrapFindNodes((r) => ({ ...r, hasMore: true }));
    expect(nextOffset(await call({ query: 'pagerprobe', limit: 500, offset: 7 }))).toBe(207);
    expect(nextOffset(await call({ query: 'pagerprobe', limit: 0, offset: 7 }))).toBe(8);
  });

  it('a hydrated page shorter than the page size still advances by the page size, not by the hits shown', async () => {
    wrapFindNodes((r) => ({ ...r, hits: r.hits.slice(0, 2), hasMore: true }));
    const text = await call({ query: 'pagerprobe', limit: 5, offset: 5 });
    expect(hitCount(text)).toBe(2);
    expect(nextOffset(text)).toBe(10);
  });

  it('an empty page from the search with hasMore true still prints [has_more]', async () => {
    wrapFindNodes((r) => ({ ...r, hits: [], hasMore: true }));
    const text = await call({ query: 'pagerprobe', limit: 5, offset: 5 });
    expect(text).toContain('No nodes found matching "pagerprobe".');
    expect(text).toContain('[has_more]');
    expect(nextOffset(text)).toBe(10);
  });
});

describe('#7217 hasMore false: no paging note', () => {
  it('the exact last page prints no paging note', async () => {
    const text = await call({ query: 'pagerprobe', limit: 12 });
    expect(hitCount(text)).toBe(12);
    expect(text).not.toContain('[has_more');
    expect(nextOffset(text)).toBeNull();
  });

  it('a short last page prints no paging note', async () => {
    const text = await call({ query: 'pagerprobe', limit: 5, offset: 10 });
    expect(hitCount(text)).toBe(2);
    expect(text).not.toContain('[has_more');
  });
});

describe('#7217 hasMore null: [has_more_unknown], never the false output', () => {
  it('minScore: the search does not say, and the note still names the next offset', async () => {
    const text = await call({ query: 'pagerprobe', limit: 5, minScore: 0 });
    expect(hitCount(text)).toBeGreaterThan(0);
    expect(text).toContain('[has_more_unknown]');
    expect(text).not.toMatch(/\[has_more\]/);
    expect(nextOffset(text)).toBe(5);
  });

  it('vector mode: [has_more_unknown]', async () => {
    // The real resolver answers this memory with no_vector_index; serve the keyword page as the ranked page instead.
    const real = resolvers.Query.findNodes.bind(resolvers.Query);
    vi.spyOn(resolvers.Query as any, 'findNodes').mockImplementation(async (p: unknown, a: any, c: unknown) => {
      const r = await (real as any)(p, { ...a, mode: 'keyword' }, c);
      return { ...r, hasMore: null, reason: null };
    });
    const text = await call({ query: 'pagerprobe', mode: 'vector', limit: 3, offset: 1 });
    expect(hitCount(text)).toBe(3);
    expect(text).toContain('[has_more_unknown]');
    expect(nextOffset(text)).toBe(4);
  });

  it('an empty page from the search with hasMore null prints [has_more_unknown]', async () => {
    wrapFindNodes((r) => ({ ...r, hits: [], hasMore: null }));
    const text = await call({ query: 'pagerprobe', limit: 5, minScore: 0 });
    expect(text).toContain('No nodes found matching "pagerprobe".');
    expect(text).toContain('[has_more_unknown]');
  });
});

describe('#7217 passage pages (granularity: chunk)', () => {
  const passage = (i: number) => ({
    parentNodeId: nodeIds[i],
    parentNodeUrn: `hrn:node:fn7217:m:n${String(i).padStart(2, '0')}`,
    chunkIndex: 0,
    charStart: 0,
    charEnd: 10,
    text: `pagerprobe body ${i}`,
    score: 0.9,
  });

  it('a passage page prints the passages, then [has_more_unknown] with the next offset', async () => {
    vi.spyOn(resolvers.Query as any, 'findNodes').mockResolvedValue({
      hits: [], passages: [passage(0), passage(1)], total: null, hasMore: null, reason: null, degraded: null,
    });
    const text = await call({ query: 'pagerprobe', mode: 'vector', granularity: 'chunk', limit: 2, offset: 4 });
    expect(text).toContain('Found 2 passage(s):');
    expect(text).toContain('[has_more_unknown]');
    expect(text.indexOf('[has_more_unknown]')).toBeGreaterThan(text.lastIndexOf('[chunk 0'));
    expect(nextOffset(text)).toBe(6);
  });

  it('a passage page with hasMore true prints [has_more]', async () => {
    vi.spyOn(resolvers.Query as any, 'findNodes').mockResolvedValue({
      hits: [], passages: [passage(2)], total: null, hasMore: true, reason: null, degraded: null,
    });
    const text = await call({ query: 'pagerprobe', mode: 'vector', granularity: 'chunk', limit: 1, offset: 2 });
    expect(text).toContain('[has_more]');
    expect(nextOffset(text)).toBe(3);
  });

  it('an empty passage page from the search prints the note too', async () => {
    vi.spyOn(resolvers.Query as any, 'findNodes').mockResolvedValue({
      hits: [], passages: [], total: null, hasMore: null, reason: null, degraded: null,
    });
    const text = await call({ query: 'pagerprobe', mode: 'vector', granularity: 'chunk' });
    expect(text).toContain('Found 0 passage(s).');
    expect(text).toContain('[has_more_unknown]');
    expect(nextOffset(text)).toBe(10);
  });
});

describe('#7217 offset is normalized as on GraphQL (normalizeFindNodesPaging)', () => {
  it('is passed on to findNodes', async () => {
    const spy = wrapFindNodes((r) => r);
    await call({ query: 'pagerprobe', limit: 5, offset: 5 });
    expect((spy.mock.calls[0] as any[])[1].offset).toBe(5);
  });

  it('a negative offset is 0', async () => {
    const text = await call({ query: 'pagerprobe', limit: 5, offset: -3 });
    const base = await call({ query: 'pagerprobe', limit: 5 });
    expect(text.match(/hrn:node:[^*\s]+/g)).toEqual(base.match(/hrn:node:[^*\s]+/g));
    expect(nextOffset(text)).toBe(5);
  });

  it('a fractional offset is truncated', async () => {
    const text = await call({ query: 'pagerprobe', limit: 5, offset: 1.9 });
    const one = await call({ query: 'pagerprobe', limit: 5, offset: 1 });
    expect(text.match(/hrn:node:[^*\s]+/g)).toEqual(one.match(/hrn:node:[^*\s]+/g));
    expect(nextOffset(text)).toBe(6);
  });

  it('an offset past the end is an empty page, not an error', async () => {
    const text = await call({ query: 'pagerprobe', limit: 5, offset: 1000 });
    expect(text).toBe('No nodes found matching "pagerprobe".');
  });

  it('the GraphQL Int maximum is accepted: an empty page', async () => {
    expect(await call({ query: 'pagerprobe', limit: 5, offset: 2147483647 })).toBe('No nodes found matching "pagerprobe".');
  });

  it.each([2147483648, 1e20, Number.MAX_VALUE])('an offset above the GraphQL Int bound (%s) is refused, never an internal error', async (o) => {
    const spy = wrapFindNodes((r) => r);
    const text = await call({ query: 'pagerprobe', limit: 5, offset: o });
    expect(text).toContain('offset must be at most 2147483647');
    expect(text).not.toContain('INTERNAL_SERVER_ERROR');
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([[true, '[has_more]'], [null, '[has_more_unknown]']])('near the bound (hasMore %s) the note never names an offset the tool refuses', async (hasMore, tag) => {
    wrapFindNodes((r) => ({ ...r, hasMore }));
    const text = await call({ query: 'pagerprobe', limit: 5, offset: 2147483647 });
    expect(text).toContain(tag);
    expect(nextOffset(text)).toBeNull();
    expect(text).toContain('past the largest offset this tool takes (2147483647)');
    const under = await call({ query: 'pagerprobe', limit: 5, offset: 2147483642 });
    expect(nextOffset(under)).toBe(2147483647);
  });

  it('survey mode takes the offset too', async () => {
    const all = await call({ query: '*' });
    const tail = await call({ query: '*', offset: 13 });
    expect(hitCount(all)).toBe(15);
    expect(hitCount(tail)).toBe(2);
  });
});

describe('#7217 empty pages that are terminal for a stated reason are unchanged', () => {
  it.each([
    ['no_vector_index', /\[no_vector_index\]\n\nFound 0 node\(s\)\.$/],
    ['stopped_early', /\[stopped_early\]\n\nFound 0 node\(s\)\.$/],
    ['embedding_unavailable', /\[embedding_unavailable\]\n\nFound 0 node\(s\)\.$/],
  ])('%s prints no paging note', async (reason, tail) => {
    vi.spyOn(resolvers.Query as any, 'findNodes').mockResolvedValue({
      hits: [], passages: [], total: 0, hasMore: null, reason, degraded: null,
    });
    const text = await call({ query: 'pagerprobe', mode: 'vector' });
    expect(text).toMatch(tail);
    expect(text).not.toContain('[has_more');
  });

  it.each(['no_vector_index', 'stopped_early', 'embedding_unavailable'])('a passage search ended by %s prints no paging note', async (reason) => {
    vi.spyOn(resolvers.Query as any, 'findNodes').mockResolvedValue({
      hits: [], passages: [], total: null, hasMore: null, reason, degraded: null,
    });
    const text = await call({ query: 'pagerprobe', mode: 'vector', granularity: 'chunk' });
    expect(text).toBe('Found 0 passage(s).');
  });

  it('a passage search on a memory with no vector index (real resolver) prints no paging note', async () => {
    const text = await call({ query: 'pagerprobe', mode: 'vector', granularity: 'chunk' });
    expect(text).toContain('Found 0 passage(s).');
    expect(text).not.toContain('[has_more');
  });

  it('an empty vector query prints no paging note', async () => {
    const text = await call({ query: '*', mode: 'vector' });
    expect(text).toContain('[empty_vector_query]');
    expect(text).not.toContain('[has_more');
  });
});

describe('#7217 the tool description names offset and both notes', () => {
  it('lists offset in the input shape and [has_more] / [has_more_unknown] in the description', async () => {
    const { SHAPE_HADRON_FIND_NODES } = await import('../../modules/core/mcp/coreToolShapes.js');
    expect(Object.keys(SHAPE_HADRON_FIND_NODES)).toContain('offset');
    const src = (await import('node:fs')).readFileSync(new URL('./server.ts', import.meta.url), 'utf8');
    const desc = /server\.tool\(\s*'hadron_find_nodes',\s*'([^]*?)',\s*SHAPE_HADRON_FIND_NODES/.exec(src)?.[1] ?? '';
    expect(desc).toContain('`offset`');
    expect(desc).toContain('[has_more]');
    expect(desc).toContain('[has_more_unknown]');
  });
});
