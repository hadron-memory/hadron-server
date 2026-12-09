/**
 * #5556 — `NodeFilter.locs`: a bounded list of locs, a union of exact loc equality, ANDed with every other filter
 * and applied in every mode (cor:api:090:02, Proposed on merge). It exists so a caller holding one
 * `memoryLocSegments` page (cor:api:090:05) reads the node data at exactly those locs and joins on (memoryId, loc).
 *
 * Pins, numbered as the acceptance on the issue (issuecomment-7256655594):
 *   1. exactly the eligible nodes at those locs, and none missing with one memory and limit >= the list;
 *   2. the drift case: under an inheriting system memory, every `hasNode` segment comes back with its node;
 *   3. an overridden base node is never returned; an inherited one comes back under its own memory, marked inherited;
 *   4. refusals (BAD_USER_INPUT, naming `locs`, no echo): [], 201 entries counted before duplicates drop, a malformed
 *      loc, a non-string; 200 admitted;
 *   5. a node-less loc (`hasNode: false`) returns nothing;
 *   6. the segment read's defaults: soft-deleted, system, chat-message and comment nodes left out;
 *   7. access: a loc in a memory the caller cannot read adds no row and no distinct answer;
 *   9. appNodes refuses `locs`. (8, MCP parity, is server.findNodesLocs5556.test.ts.)
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../../platform/test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { MAX_LOCS } from '../../../lib/retrieval/locList.js';
import { LOC_SEGMENTS_MAX_LIMIT } from '../../../lib/memoryLocSegments.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { EmbeddingClient } from '../../../lib/embedding/index.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests } from '../../../lib/embedding/index.js';
import { embedNode } from '../../../jobs/embedNodes.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const Q = resolvers.Query as any;
const admin = (): Context => ({ db, roles: ['ADMIN'], userId: 'admin-5556' });
const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] });
const findNodes = (args: Record<string, unknown>, ctx: Context = admin()) => Q.findNodes(null, args, ctx);
const locsOf = (res: any) => res.hits.map((h: any) => h.node.loc).sort();
const keyOf = (h: any) => `${h.node.memoryId}|${h.node.loc}`;

let memoryId: string;
let orgId: string;

async function mk(loc: string, extra: Record<string, unknown> = {}, mem = memoryId) {
  const id = generateId();
  await db.node.create({ data: { id, memoryId: mem, loc, name: `marker ${loc}`, content: `marker ${loc}`, ...extra } as any });
  return id;
}

async function refusal(p: Promise<unknown>): Promise<{ code: unknown; message: string }> {
  try {
    await p;
  } catch (e: any) {
    return { code: e?.extensions?.code, message: String(e?.message) };
  }
  throw new Error('expected a refusal, the read was answered');
}

describe('#5556 locs on a plain memory', () => {
  beforeEach(async () => {
    await cleanDb(db);
    const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'locs-org', graphName: 'locs/graph' });
    orgId = org.id;
    memoryId = graph.id;
    for (const loc of ['a', 'a:b', 'a:c', 'a:c:d', 'e', 'p:q']) await mk(loc);
  });

  it('1: returns exactly the nodes at the listed locs, no prefix or child match, none missing', async () => {
    const res = await findNodes({ limit: 3, filter: { memoryRefs: [memoryId], locs: ['a:c', 'e', 'a'] } });
    expect(locsOf(res)).toEqual(['a', 'a:c', 'e']);
    // A duplicate entry is one entry; exact equality, never a prefix (a:c does not bring a:c:d).
    const dup = await findNodes({ filter: { memoryRefs: [memoryId], locs: ['a:c', 'a:c'] } });
    expect(locsOf(dup)).toEqual(['a:c']);
  });

  it('1: ANDs the other filters (childrenOf, locPrefix, isRunnable)', async () => {
    await mk('a:r', { isRunnable: true });
    const children = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'a', locs: ['a:b', 'a:c:d', 'e'] } });
    expect(locsOf(children)).toEqual(['a:b']);
    const prefix = await findNodes({ filter: { memoryRefs: [memoryId], locPrefix: 'a:', locs: ['a', 'a:b', 'e'] } });
    expect(locsOf(prefix)).toEqual(['a:b']);
    const runnable = await findNodes({ filter: { memoryRefs: [memoryId], isRunnable: true, locs: ['a:b', 'a:r'] } });
    expect(locsOf(runnable)).toEqual(['a:r']);
  });

  it('1: applies in keyword and regex mode inside the SQL ranking, so a better unlisted match cannot take the page', async () => {
    // An unlisted node outranks (keyword) or sorts before (regex) the listed one, so with limit 1 a window that
    // ignored the list would hold only it, and the hydration filter would then leave the page empty.
    await mk('0first', { name: 'marker marker marker', content: 'marker marker marker marker marker' });
    for (const mode of ['keyword', 'regex'] as const) {
      const res = await findNodes({ query: 'marker', mode, limit: 1, filter: { memoryRefs: [memoryId], locs: ['a:b'] } });
      expect(locsOf(res), mode).toEqual(['a:b']);
    }
  });

  describe('1: vector and vector-backed hybrid rank inside the list', () => {
    // The query embeds to slot 1. The unlisted node embeds to slot 1 too (cosine 1), every listed one half on slot 1
    // and half on slot 2 (cosine ~0.71), so with limit 1 a vector window that ignored the list would hold only the
    // unlisted node and the page would come back empty or wrong.
    const DIM = 768;
    const vec = (...slots: number[]): number[] => { const v = new Array(DIM).fill(0); for (const s of slots) v[s] = 1; return v; };
    const stub = (): EmbeddingClient => ({
      provider: 'test', model: 'stub-model', dim: DIM,
      async embed(texts: string[]) { return texts.map((t) => (t.includes('zebrabest') ? vec(1) : vec(1, 2))); },
    });
    let savedUrl: string | undefined;
    beforeEach(() => { savedUrl = process.env.EMBEDDING_API_URL; });
    afterEach(() => {
      resetEmbeddingClientForTests();
      if (savedUrl === undefined) delete process.env.EMBEDDING_API_URL;
      else process.env.EMBEDDING_API_URL = savedUrl;
    });

    it('vector and hybrid return the listed node, never the better unlisted match', async () => {
      process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
      setEmbeddingClientForTests(stub());
      await mk('0best', { name: 'zebrabest', content: 'zebrabest zebrabest' });
      await db.memory.update({ where: { id: memoryId }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks' } });
      for (const n of await db.node.findMany({ where: { memoryId } })) {
        await db.node.update({ where: { id: n.id }, data: { embeddingWorkToken: randomUUID(), embeddingPendingAt: new Date() } });
        expect(await embedNode(db, n.id)).toBe('embedded');
      }
      // Control: without the list the unlisted node takes the one slot in both modes.
      for (const mode of ['vector', 'hybrid'] as const) {
        const open = await findNodes({ query: 'zebrabest', mode, limit: 1, filter: { memoryRefs: [memoryId] } });
        expect(locsOf(open), `${mode} control`).toEqual(['0best']);
        const res = await findNodes({ query: 'zebrabest', mode, limit: 1, filter: { memoryRefs: [memoryId], locs: ['a:b'] } });
        expect(locsOf(res), mode).toEqual(['a:b']);
        const two = await findNodes({ query: 'zebrabest', mode, limit: 10, filter: { memoryRefs: [memoryId], locs: ['a:b', 'e'] } });
        expect(locsOf(two), `${mode} union`).toEqual(['a:b', 'e']);
      }
    });
  });

  it('1: the SQL browse (a where predicate) carries the list too', async () => {
    const res = await findNodes({ limit: 1, filter: { memoryRefs: [memoryId], locs: ['p:q'], where: { path: ['zz'], exists: false } } });
    expect(locsOf(res)).toEqual(['p:q']);
  });

  it('5: a node-less loc returns nothing, as the segment row says', async () => {
    const seg = await Q.memoryLocSegments({}, { memoryRefs: [memoryId], parentLoc: '', limit: 200 }, admin());
    expect(seg.items.find((i: any) => i.segment === 'p')?.hasNode).toBe(false);
    const res = await findNodes({ filter: { memoryRefs: [memoryId], locs: ['p'] } });
    expect(res.hits).toEqual([]);
  });

  it('6: the segment read\'s defaults hold: soft-deleted, system, chat-message and comment nodes are left out', async () => {
    await mk('gone', { deletedAt: new Date() });
    await mk('sys', { nodeType: 'system' });
    await mk('chat', { nodeType: 'chat-message' });
    // A comment is written the way the comment path writes one (node, comment_meta and anchor edge in one transaction).
    const target = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'e' } });
    await db.$transaction(async (tx) => {
      await tx.node.create({ data: { id: 'comment5556', memoryId, loc: 'cmt', name: 'comment', nodeType: 'comment', content: 'comment' } });
      await tx.commentMeta.create({ data: { nodeId: 'comment5556', targetNodeId: target.id, threadState: 'OPEN', authorKey: 'u:5556' } });
      await tx.edge.create({ data: { memoryId, sourceId: 'comment5556', targetId: target.id, loc: 'cmt-anchor', name: 'comment-anchor', governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'a'.repeat(64) } });
    });
    const res = await findNodes({ filter: { memoryRefs: [memoryId], locs: ['gone', 'sys', 'chat', 'cmt', 'e'] } });
    expect(locsOf(res)).toEqual(['e']);
  });

  it('4: refuses [], cap + 1 (counted before duplicates drop), a malformed loc and a non-string; names locs, echoes nothing', async () => {
    const cases: unknown[] = [
      [],
      Array.from({ length: MAX_LOCS + 1 }, () => 'a'),
      ['a', 'secret loc xyz'],
      ['secretxyz::b'],
      [':secretxyz'],
      [''],
      ['a', 7],
    ];
    for (const locs of cases) {
      for (const memoryRefs of [[memoryId], ['hrn:mem:nope.example:missing']]) {
        const r = await refusal(findNodes({ filter: { memoryRefs, locs } }));
        expect(r.code, JSON.stringify(locs).slice(0, 60)).toBe('BAD_USER_INPUT');
        expect(r.message).toContain('filter.locs');
        expect(r.message).not.toContain('secret');
      }
    }
    // A keyword query refuses the same way, before any ranking.
    const kw = await refusal(findNodes({ query: 'marker', mode: 'keyword', filter: { memoryRefs: [memoryId], locs: [] } }));
    expect(kw.code).toBe('BAD_USER_INPUT');
    // So does a call naming a spec-049 scope that does not resolve: the scope wrapper answers before the core read.
    const scoped = await refusal(findNodes({ scope: 'no-such-scope-5556', filter: { locs: [] } }));
    expect(scoped.code).toBe('BAD_USER_INPUT');
    expect(scoped.message).toContain('filter.locs');
  });

  it('4: admits exactly the cap, and the cap is never below the segment page\'s', async () => {
    expect(MAX_LOCS).toBeGreaterThanOrEqual(LOC_SEGMENTS_MAX_LIMIT);
    expect(MAX_LOCS).toBe(200);
    const atCap = Array.from({ length: MAX_LOCS }, (_, i) => (i === 0 ? 'a:b' : `none:n${i}`));
    const res = await findNodes({ limit: 200, filter: { memoryRefs: [memoryId], locs: atCap } });
    expect(locsOf(res)).toEqual(['a:b']);
  });

  it('null is the same as omitted', async () => {
    const res = await findNodes({ filter: { memoryRefs: [memoryId], locs: null } });
    expect(locsOf(res)).toEqual(['a', 'a:b', 'a:c', 'a:c:d', 'e', 'p:q']);
  });

  it('9: appNodes refuses locs before the App lookup', async () => {
    const { app } = await createDbAppWithKey(db, 'locs-app', orgId);
    for (const appRef of [app.id, 'no-such-app']) {
      const r = await refusal(Q.appNodes(null, { appRef, filter: { locs: ['a'] } }, admin()));
      expect(r.code).toBe('BAD_USER_INPUT');
      expect(r.message).toContain('filter.locs');
    }
  });
});

describe('#5556 locs under inheritance and access', () => {
  let org: { id: string; urn: string };
  let reader: string;
  let engineer: { id: string; mem: string };
  let backend: { id: string; mem: string };
  let foreignMem: string;

  async function agent(slug: string, base?: { id: string }) {
    const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: `${slug} system`, urn: `${org.urn}:${slug}-system` } });
    const a = await db.agent.create({
      data: { organizationId: org.id, name: slug, urn: `${org.urn}:${slug}`, visibility: 'ORGANIZATION', systemMemoryId: mem.id, extendsAgentId: base?.id ?? null },
    });
    return { id: a.id, mem: mem.id };
  }
  const node = (memId: string, loc: string, role: string | null = null) =>
    db.node.create({ data: { memoryId: memId, loc, name: loc, content: loc, role } });

  beforeEach(async () => {
    await cleanDb(db);
    const n = Math.floor(Math.random() * 1_000_000);
    org = await db.organization.create({ data: { name: 'Locs', urn: `locs5556-${n}.example` }, select: { id: true, urn: true } });
    reader = (await db.user.create({ data: { handle: `locs-reader-${n}`, roles: ['READER'] } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
    engineer = await agent('engineer');
    backend = await agent('backend-engineer', engineer);
    const appId = (await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } })).id;
    await db.appAgent.create({ data: { appId, agentId: backend.id } });
    await db.appMember.create({ data: { appId, userId: reader, role: 'member' } });
    await node(engineer.mem, 'processes:release');
    await node(engineer.mem, 'processes:triage');
    await node(engineer.mem, 'tasks:open-pr');
    await node(engineer.mem, 'prompts:boot', 'boot-prompt');
    await node(backend.mem, 'tasks:open-pr');
    await node(backend.mem, 'tasks:review');
    await node(backend.mem, 'notes:own');
    const foreign = await createDbOrgAndGraph(db, { orgName: `locs-foreign-${n}`, graphName: 'locs/foreign' });
    foreignMem = foreign.graph.id;
    await node(foreignMem, 'tasks:open-pr');
    await node(foreignMem, 'notes:own');
  });

  it('2: every hasNode segment of a segment page comes back with its node, joined on (memoryId, loc), and nothing else', async () => {
    // 'prompts' holds only the base's boot prompt, which both reads drop (effectiveScope's excludeNodeIds): its segment
    // page is empty, and a locs read naming the prompt returns nothing either.
    const prompts = await Q.memoryLocSegments({}, { memoryRefs: [backend.mem], parentLoc: 'prompts', limit: 200 }, asUser(reader));
    expect(prompts.items).toEqual([]);
    expect((await findNodes({ filter: { memoryRefs: [backend.mem], locs: ['prompts:boot'] } }, asUser(reader))).hits).toEqual([]);
    for (const parentLoc of ['processes', 'tasks', 'notes', '']) {
      const page = await Q.memoryLocSegments({}, { memoryRefs: [backend.mem], parentLoc, limit: 200 }, asUser(reader));
      const rows = page.items.map((i: any) => ({ memoryId: i.memoryId, loc: parentLoc ? `${parentLoc}:${i.segment}` : i.segment, hasNode: i.hasNode }));
      const res = await findNodes({ limit: 200, filter: { memoryRefs: [backend.mem], locs: rows.map((r: any) => r.loc) } }, asUser(reader));
      const got = new Set(res.hits.map(keyOf));
      const want = new Set(rows.filter((r: any) => r.hasNode).map((r: any) => `${r.memoryId}|${r.loc}`));
      expect([...got].sort(), parentLoc).toEqual([...want].sort());
    }
  });

  it('3: an overridden base node is never returned; an inherited node comes under its own memory, marked inherited', async () => {
    // prompts:boot is asked for and absent: an inherited boot prompt is excluded from the inheriting memory's reads
    // (effectiveScope's excludeNodeIds), the same rule the segment read applies.
    const res = await findNodes({ limit: 200, filter: { memoryRefs: [backend.mem], locs: ['tasks:open-pr', 'processes:release', 'prompts:boot'] } }, asUser(reader));
    const byLoc = new Map(res.hits.map((h: any) => [h.node.loc, h.node]));
    expect([...byLoc.keys()].sort()).toEqual(['processes:release', 'tasks:open-pr']);
    expect((byLoc.get('tasks:open-pr') as any).memoryId).toBe(backend.mem);
    expect((byLoc.get('tasks:open-pr') as any).inheritedFrom).toBeUndefined();
    expect((byLoc.get('processes:release') as any).memoryId).toBe(engineer.mem);
    expect((byLoc.get('processes:release') as any).inheritedFrom).toBeTruthy();
  });

  it('7: a loc in a memory the caller cannot read adds no row and no distinct answer', async () => {
    // The unreadable memory named next to a readable one: the readable one answers, the other adds nothing.
    const own = await findNodes({ limit: 200, filter: { memoryRefs: [backend.mem, foreignMem], locs: ['tasks:open-pr', 'notes:own'] } }, asUser(reader));
    expect(own.hits.map(keyOf).sort()).toEqual([`${backend.mem}|notes:own`, `${backend.mem}|tasks:open-pr`]);
    // And with no memory named (the default classes leave the system memories out, so nothing readable is in scope).
    const implicit = await findNodes({ limit: 200, filter: { locs: ['tasks:open-pr', 'notes:own'] } }, asUser(reader));
    expect(implicit.hits.map((h: any) => h.node.memoryId)).not.toContain(foreignMem);
    const explicitWith = await findNodes({ filter: { memoryRefs: [foreignMem], locs: ['tasks:open-pr'] } }, asUser(reader));
    const explicitWithout = await findNodes({ filter: { memoryRefs: [foreignMem] } }, asUser(reader));
    const missing = await findNodes({ filter: { memoryRefs: ['hrn:mem:nope.example:missing'], locs: ['tasks:open-pr'] } }, asUser(reader));
    expect(explicitWith).toEqual(explicitWithout);
    expect(explicitWith).toEqual(missing);
    expect(explicitWith.hits).toEqual([]);
  });
});
