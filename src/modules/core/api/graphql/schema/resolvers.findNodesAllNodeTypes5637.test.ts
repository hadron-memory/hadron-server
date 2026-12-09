/**
 * #5637 — `NodeFilter.allNodeTypes`: ask for every node type (the CLI's `--all-types`).
 *
 * It lifts ONLY the node-type default (`system`, `chat-message`; cor:api:090:02). Which memories are searched, who may read
 * them, soft-deleted rows, the comment default (`contentScope`) and every other filter behave as without it, in every
 * search mode. Naming types (`nodeType`, even empty, or `nodeTypes`, even empty) together with `allNodeTypes: true` is
 * BAD_USER_INPUT naming the fields and echoing no value, on every path (findNodes and appNodes). `false` / null read
 * as omitted. `appNodes` applies no node-type default, so the option is accepted there and changes nothing.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../../platform/test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import type { EmbeddingClient } from '../../../lib/embedding/index.js';
import { resetEmbeddingClientForTests, setEmbeddingClientForTests } from '../../../lib/embedding/index.js';
import { embedNode } from '../../../jobs/embedNodes.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const DIM = 768;
const stub: EmbeddingClient = {
  provider: 'test',
  model: 'stub-model',
  dim: DIM,
  async embed(texts: string[]) {
    return texts.map(() => {
      const v = new Array(DIM).fill(0);
      v[1] = 1;
      return v;
    });
  },
};

const admin = (): Context => ({ db, roles: ['ADMIN'], userId: 'admin-5637' });
const Q = resolvers.Query as any;
const findNodes = (args: Record<string, unknown>, ctx: Context = admin()) => Q.findNodes(null, args, ctx);
const locs = (res: any) => res.hits.map((h: any) => h.node.loc).sort();

let orgId: string;
let memoryId: string;

async function mk(loc: string, nodeType: string, extra: Record<string, unknown> = {}, mem = memoryId) {
  const id = generateId();
  await db.node.create({
    data: { id, memoryId: mem, loc, name: `marker ${loc}`, content: `marker ${loc}`, nodeType, ...extra } as any,
  });
  return id;
}

const HIDDEN = ['conv:sys', 'conv:chat'];
const ALL = ['conv:chat', 'conv:info', 'conv:sys', 'conv:task', 'conv:widget'];

beforeEach(async () => {
  await cleanDb(db);
  const { org, graph } = await createDbOrgAndGraph(db, { orgName: 'at-org', graphName: 'at/graph' });
  orgId = org.id;
  memoryId = graph.id;
  await mk('conv', 'info');
  await mk('conv:info', 'info');
  await mk('conv:task', 'task');
  await mk('conv:widget', 'widget');
  await mk('conv:sys', 'system');
  await mk('conv:chat', 'chat-message');
});

describe('lifts the node-type default, in every mode', () => {
  it('filter-only: without the option the hidden types stay out; with it they come back with the rest', async () => {
    const base = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'conv' } });
    expect(locs(base)).toEqual(['conv:info', 'conv:task', 'conv:widget']);
    for (const off of [undefined, null, false]) {
      const same = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: off } });
      expect(locs(same)).toEqual(locs(base));
    }
    const all = await findNodes({ includeTotal: true, filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: true } });
    expect(locs(all)).toEqual(ALL);
    expect(all.total).toBe(5);
  });

  it('the paged SQL browse (a where predicate) honours it', async () => {
    const res = await findNodes({
      includeTotal: true,
      filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: true, where: { path: ['zz'], exists: false } },
    });
    expect(locs(res)).toEqual(ALL);
    expect(res.total).toBe(5);
  });

  it.each(['keyword', 'regex'])('%s: the hidden types are searched', async (mode) => {
    const query = mode === 'regex' ? 'marker conv:' : 'marker';
    const base = await findNodes({ query, mode, filter: { memoryRefs: [memoryId], childrenOf: 'conv' } });
    expect(locs(base).filter((l: string) => HIDDEN.includes(l))).toEqual([]);
    const all = await findNodes({ query, mode, filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: true } });
    expect(locs(all)).toEqual(ALL);
  });

  it('keeps the other filters: it ANDs them', async () => {
    await mk('conv:sys.runnable', 'system', { isRunnable: true });
    const res = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: true, isRunnable: true } });
    expect(locs(res)).toEqual(['conv:sys.runnable']);
  });
});

describe('lifts only the node-type default', () => {
  it('not the memory-class default: a system-class memory stays out unless named, as without it', async () => {
    const sys = await db.memory.create({ data: { class: 'system', organizationId: orgId, name: 'at system', urn: `${orgId}:at-system` } });
    await mk('s.info', 'info', {}, sys.id);
    await mk('s.sys', 'system', {}, sys.id);
    const all = await findNodes({ filter: { allNodeTypes: true } });
    expect(locs(all).filter((l: string) => l.startsWith('s.'))).toEqual([]);
    const named = await findNodes({ filter: { memoryRefs: [sys.id], allNodeTypes: true } });
    expect(locs(named)).toEqual(['s.info', 's.sys']);
  });

  it('not access: a non-reader gets the same empty answer with and without it (no existence oracle)', async () => {
    const stranger = await db.user.create({ data: { githubId: 563701, githubUsername: 'at-stranger', handle: 'at-stranger', roles: [] } });
    const ctx = { db, userId: stranger.id, roles: ['READER'] } as Context;
    const without = await findNodes({ filter: { memoryRefs: [memoryId] } }, ctx);
    const withIt = await findNodes({ filter: { memoryRefs: [memoryId], allNodeTypes: true } }, ctx);
    expect(withIt).toEqual(without);
    expect(withIt.hits).toEqual([]);
    const missingWithout = await findNodes({ filter: { memoryRefs: [generateId()] } }, ctx);
    const missingWith = await findNodes({ filter: { memoryRefs: [generateId()], allNodeTypes: true } }, ctx);
    expect(missingWith).toEqual(missingWithout);
  });

  it('not soft-deletion', async () => {
    const id = await mk('conv:sys.gone', 'system');
    await db.node.update({ where: { id }, data: { deletedAt: new Date() } });
    const res = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: true } });
    expect(locs(res)).toEqual(ALL);
  });

  it('not the comment default: comment nodes stay absent with and without it (contentScope is its own predicate)', async () => {
    // A comment is written the way the comment path writes one (node, comment_meta and anchor edge in one transaction).
    const target = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'conv:info' } });
    await db.$transaction(async (tx) => {
      await tx.node.create({ data: { id: 'comment5637', memoryId, loc: 'conv:comment', name: 'comment marker', nodeType: 'comment', content: 'marker comment' } });
      await tx.commentMeta.create({ data: { nodeId: 'comment5637', targetNodeId: target.id, threadState: 'OPEN', authorKey: 'u:5637' } });
      await tx.edge.create({ data: { memoryId, sourceId: 'comment5637', targetId: target.id, loc: 'cmt-anchor', name: 'comment-anchor', governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'a'.repeat(64) } });
    });
    const base = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'conv' } });
    const all = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: true } });
    expect(locs(base)).not.toContain('conv:comment');
    expect(locs(all)).not.toContain('conv:comment');
    expect(locs(all)).toEqual(ALL);
    const kw = await findNodes({ query: 'marker', mode: 'keyword', filter: { memoryRefs: [memoryId], allNodeTypes: true } });
    expect(locs(kw)).not.toContain('conv:comment');
  });
});

describe('naming types together with it is refused (BAD_USER_INPUT, fields named, no value echoed)', () => {
  const refuse = async (filter: Record<string, unknown>, ctx?: Context) => {
    const err: any = await findNodes({ query: 'marker', filter }, ctx).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toContain('allNodeTypes');
    return err.message as string;
  };

  it('nodeType or nodeTypes with allNodeTypes: true; an empty nodeType or [] counts as named', async () => {
    const m1 = await refuse({ memoryRefs: [memoryId], allNodeTypes: true, nodeType: 'secret-type-xyz' });
    expect(m1).toContain('nodeType');
    expect(m1).not.toContain('secret-type-xyz');
    await refuse({ memoryRefs: [memoryId], allNodeTypes: true, nodeType: '' });
    const m2 = await refuse({ memoryRefs: [memoryId], allNodeTypes: true, nodeTypes: ['secret-type-xyz'] });
    expect(m2).toContain('nodeTypes');
    expect(m2).not.toContain('secret-type-xyz');
    await refuse({ memoryRefs: [memoryId], allNodeTypes: true, nodeTypes: [] });
  });

  it('refuses on the empty-scope and the denied paths too: no ignored field', async () => {
    await refuse({ memoryRefs: [generateId()], allNodeTypes: true, nodeType: 'task' });
    const stranger = await db.user.create({ data: { githubId: 563702, githubUsername: 'at-stranger2', handle: 'at-stranger2', roles: [] } });
    await refuse({ memoryRefs: [memoryId], allNodeTypes: true, nodeTypes: ['task'] }, { db, userId: stranger.id, roles: ['READER'] } as Context);
  });

  it('false and null read as omitted: naming types works as before', async () => {
    for (const off of [false, null]) {
      const one = await findNodes({ filter: { memoryRefs: [memoryId], allNodeTypes: off, nodeType: 'system' } });
      expect(locs(one)).toEqual(['conv:sys']);
      const many = await findNodes({ filter: { memoryRefs: [memoryId], allNodeTypes: off, nodeTypes: ['task', 'chat-message'] } });
      expect(locs(many)).toEqual(['conv:chat', 'conv:task']);
    }
  });
});

describe('null names and the comment scope', () => {
  it('explicit null nodeType / nodeTypes beside allNodeTypes: true is not "naming": it works', async () => {
    const res = await findNodes({ filter: { memoryRefs: [memoryId], childrenOf: 'conv', allNodeTypes: true, nodeType: null, nodeTypes: null } });
    expect(locs(res)).toEqual(ALL);
  });

  it('contentScope still decides comments: COMMENTS returns only the comment, ALL adds it to the content', async () => {
    const target = await db.node.findFirstOrThrow({ where: { memoryId, loc: 'conv:info' } });
    await db.$transaction(async (tx) => {
      await tx.node.create({ data: { id: 'comment5637b', memoryId, loc: 'conv:cmt', name: 'comment marker', nodeType: 'comment', content: 'marker comment' } });
      await tx.commentMeta.create({ data: { nodeId: 'comment5637b', targetNodeId: target.id, threadState: 'OPEN', authorKey: 'u:5637' } });
      await tx.edge.create({ data: { memoryId, sourceId: 'comment5637b', targetId: target.id, loc: 'cmt-anchor-b', name: 'comment-anchor', governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'a'.repeat(64) } });
    });
    const only = await findNodes({ query: 'marker', mode: 'keyword', filter: { memoryRefs: [memoryId], allNodeTypes: true, contentScope: 'COMMENTS' } });
    expect(locs(only)).toEqual(['conv:cmt']);
    const both = await findNodes({ query: 'marker', mode: 'keyword', filter: { memoryRefs: [memoryId], allNodeTypes: true, contentScope: 'ALL' } });
    expect(locs(both)).toEqual(expect.arrayContaining(['conv:cmt', ...ALL]));
  });
});

describe('appNodes: accepted, changes nothing, the refusal applies', () => {
  let appId: string;
  beforeEach(async () => {
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: `${orgId}:at-agent`, name: 'at-agent' } });
    await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId, role: 'read-write' } });
    const { app } = await createDbAppWithKey(db, 'at-app', orgId);
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    appId = app.id;
  });

  it('the same answer with true, false, null and omitted', async () => {
    const base = await Q.appNodes(null, { appRef: appId, filter: {} }, admin());
    // Not vacuous: appNodes applies no node-type default, so the base answer holds the hidden types too.
    expect(base.map((n: any) => n.loc)).toEqual(expect.arrayContaining(['conv:sys', 'conv:chat', 'conv:info']));
    for (const allNodeTypes of [true, false, null]) {
      const res = await Q.appNodes(null, { appRef: appId, filter: { allNodeTypes } }, admin());
      expect(res.map((n: any) => n.loc).sort()).toEqual(base.map((n: any) => n.loc).sort());
    }
  });

  it('refuses naming plus all, also for an unknown App', async () => {
    const bad: Array<Record<string, unknown>> = [
      { allNodeTypes: true, nodeType: 'task' },
      { allNodeTypes: true, nodeType: '' },
      { allNodeTypes: true, nodeTypes: ['task'] },
      { allNodeTypes: true, nodeTypes: [] },
    ];
    for (const filter of bad) {
      for (const ref of [appId, generateId()]) {
        const err: any = await Q.appNodes(null, { appRef: ref, filter }, admin()).then(() => null, (e: unknown) => e);
        expect(err?.extensions?.code).toBe('BAD_USER_INPUT');
        expect(err.message).toContain('allNodeTypes');
      }
    }
  });
});

describe('vector and hybrid honour it the same way', () => {
  let sysId: string;
  beforeEach(async () => {
    process.env.EMBEDDING_API_URL = 'http://stub.local/api/embed';
    setEmbeddingClientForTests(stub);
    await db.memory.update({ where: { id: memoryId }, data: { vectorIndexEnabled: true, embeddingSource: 'contentChunks' } });
    const seed = async (loc: string, nodeType: string) => {
      const id = generateId();
      await db.node.create({ data: { id, memoryId, loc, name: loc, content: `vec ${loc}`, nodeType, embeddingWorkToken: randomUUID(), embeddingPendingAt: new Date() } as any });
      expect(await embedNode(db, id)).toBe('embedded');
      return id;
    };
    await seed('v.info', 'info');
    sysId = await seed('v.sys', 'system');
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(() => {
    resetEmbeddingClientForTests();
    delete process.env.EMBEDDING_API_URL;
  });

  it('vector: hidden types appear only with the option; total stays null', async () => {
    const base = await findNodes({ query: 'q', mode: 'vector', limit: 20, filter: { memoryRefs: [memoryId], locPrefix: 'v.' } });
    expect(locs(base)).toEqual(['v.info']);
    const all = await findNodes({ query: 'q', mode: 'vector', limit: 20, filter: { memoryRefs: [memoryId], locPrefix: 'v.', allNodeTypes: true } });
    expect(locs(all)).toEqual(['v.info', 'v.sys']);
    expect(all.total).toBeNull();
    expect(all.hits.map((h: any) => h.node.id)).toContain(sysId);
  });

  it('vector chunk granularity: the same', async () => {
    const all = await findNodes({ query: 'q', mode: 'vector', granularity: 'chunk', limit: 20, filter: { memoryRefs: [memoryId], locPrefix: 'v.', allNodeTypes: true } });
    expect(all.passages.map((p: any) => p.parentNodeId)).toContain(sysId);
    const base = await findNodes({ query: 'q', mode: 'vector', granularity: 'chunk', limit: 20, filter: { memoryRefs: [memoryId], locPrefix: 'v.' } });
    expect(base.passages.map((p: any) => p.parentNodeId)).not.toContain(sysId);
  });

  it('hybrid: the same', async () => {
    const all = await findNodes({ query: 'vec', mode: 'hybrid', limit: 20, filter: { memoryRefs: [memoryId], locPrefix: 'v.', allNodeTypes: true } });
    expect(locs(all)).toEqual(['v.info', 'v.sys']);
    const base = await findNodes({ query: 'vec', mode: 'hybrid', limit: 20, filter: { memoryRefs: [memoryId], locPrefix: 'v.' } });
    expect(locs(base)).toEqual(['v.info']);
  });
});
