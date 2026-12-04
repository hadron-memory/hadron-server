/**
 * #3456 — memoryLocSegments (cor:api:090:05): the distinct next loc segments under a parent loc.
 * Scenarios S1-S8 of the spec, plus the readable-set parity with findNodes and the no-oracle rule.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const admin = (): Context => ({ db, roles: ['ADMIN'], userId: 'admin-3456' } as Context);
const stranger = (): Context => ({ db, roles: [], userId: 'leo-3456' } as Context);
const segs = (args: Record<string, unknown>, ctx: Context = admin()) =>
  (resolvers.Query as any).memoryLocSegments(null, args, ctx);
const findNodes = (args: Record<string, unknown>, ctx: Context = admin()) => (resolvers.Query as any).findNodes(null, args, ctx);
const names = (page: any): string[] => page.items.map((i: any) => i.segment);

let M: { id: string };
let M2: { id: string };
const mk = (loc: string, extra: Record<string, unknown> = {}, memoryId = M.id) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, ...extra } as any });

/** A whole comment node (node + meta + its one anchor), the only way the comment invariant admits one. */
const mkComment = async (loc: string) => {
  const target = await mk(`target-of-${loc.replace(/:/g, '-')}`, { deletedAt: new Date() });
  return db.$transaction(async (tx) => {
    const id = generateId();
    await tx.node.create({ data: { id, memoryId: M.id, loc, name: 'Comment', nodeType: 'comment', content: 'x' } });
    await tx.commentMeta.create({ data: { nodeId: id, targetNodeId: target.id, threadState: 'OPEN', authorKey: 'u:x' } });
    await tx.edge.create({ data: {
      memoryId: M.id, sourceId: id, targetId: target.id, loc: `${loc}-anchor`, name: 'comment-anchor',
      governedKind: 'COMMENT_ANCHOR', anchorRevNo: 1, anchorApprovalHash: 'a'.repeat(64),
    } });
    return id;
  });
};

beforeEach(async () => {
  await cleanDb(db);
  M = (await createDbOrgAndGraph(db, { orgName: 'seg-org', graphName: 'seg/m' })).graph as any;
  M2 = (await createDbOrgAndGraph(db, { orgName: 'seg-org2', graphName: 'seg/m2' })).graph as any;
});

describe('#3456 S1/S2: node-less branches are listed and marked', () => {
  beforeEach(async () => {
    await mk('findings:flaky-ci');
    await mk('findings:slow-db');
    await mk('ops');
    await mk('ops:alpha');
  });

  it('S1: the root lists findings (no node) and ops (node-backed), each naming the memory', async () => {
    const page = await segs({ memoryRefs: [M.id], parentLoc: '' });
    expect(page.items).toEqual([
      { segment: 'findings', hasNode: false, memoryId: M.id },
      { segment: 'ops', hasNode: true, memoryId: M.id },
    ]);
    expect(page.hasMore).toBe(false);
    expect(page.endCursor).toBeNull();
  });

  it('S2: under findings, both children are node-backed', async () => {
    const page = await segs({ memoryRefs: [M.id], parentLoc: 'findings' });
    expect(page.items).toEqual([
      { segment: 'flaky-ci', hasNode: true, memoryId: M.id },
      { segment: 'slow-db', hasNode: true, memoryId: M.id },
    ]);
  });

  it('lists one level only: no grandchildren, and a leaf has no segments below it', async () => {
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'ops' }))).toEqual(['alpha']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'ops:alpha' }))).toEqual([]);
  });
});

describe('#3456 S3: sibling order (ruling 0217)', () => {
  it('positioned node-backed first by position, then everything else by name, node-less branches among the rest', async () => {
    await mk('ops');
    await mk('ops:b', { seq: 1 });
    await mk('ops:a');
    await mk('ops:c:x');
    await mk('ops:z', { seq: 0 });
    const page = await segs({ memoryRefs: [M.id], parentLoc: 'ops' });
    expect(names(page)).toEqual(['z', 'b', 'a', 'c']);
    expect(page.items.map((i: any) => i.hasNode)).toEqual([true, true, true, false]);
  });

  it('equal positions fall back to name', async () => {
    await mk('p:b', { seq: 2 });
    await mk('p:a', { seq: 2 });
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'p' }))).toEqual(['a', 'b']);
  });
});

describe('#3456 S4: paging', () => {
  beforeEach(async () => {
    for (let i = 0; i < 45; i++) await mk(`k${String(i).padStart(2, '0')}:leaf`);
  });

  it('default page is 20, says more exists, and the continuation returns every segment exactly once', async () => {
    const seen: string[] = [];
    let page = await segs({ memoryRefs: [M.id], parentLoc: '' });
    expect(page.items.length).toBe(20);
    expect(page.hasMore).toBe(true);
    expect(page.endCursor).toEqual(expect.any(String));
    seen.push(...names(page));
    let guard = 0;
    while (page.hasMore && guard++ < 10) {
      page = await segs({ memoryRefs: [M.id], parentLoc: '', after: page.endCursor });
      seen.push(...names(page));
    }
    expect(seen.length).toBe(45);
    expect(new Set(seen).size).toBe(45);
    expect(page.endCursor).toBeNull();
  });

  it('a limit over the cap is served at the cap, never refused; 0 and negatives become 1', async () => {
    for (let i = 0; i < 210; i++) await mk(`big${String(i).padStart(3, '0')}`);
    expect((await segs({ memoryRefs: [M.id], parentLoc: '', limit: 100000 })).items.length).toBe(200);
    expect((await segs({ memoryRefs: [M.id], parentLoc: '', limit: 0 })).items.length).toBe(1);
    expect((await segs({ memoryRefs: [M.id], parentLoc: '', limit: -5 })).items.length).toBe(1);
  });

  it('pages across positioned and unpositioned rows without a repeat or a skip', async () => {
    for (let i = 0; i < 6; i++) await mk(`o:s${i}`, { seq: 10 - i });
    for (let i = 0; i < 6; i++) await mk(`o:t${i}`);
    await mk('o:u:deep');
    const all = names(await segs({ memoryRefs: [M.id], parentLoc: 'o', limit: 200 }));
    expect(all).toEqual(['s5', 's4', 's3', 's2', 's1', 's0', 't0', 't1', 't2', 't3', 't4', 't5', 'u']);
    const got: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 20; i++) {
      const p: any = await segs({ memoryRefs: [M.id], parentLoc: 'o', limit: 4, after });
      got.push(...names(p));
      if (!p.hasMore) break;
      after = p.endCursor;
    }
    expect(got).toEqual(all);
  });
});

describe('#3456 S6 and the findNodes defaults', () => {
  it('S6: a branch made only of soft-deleted nodes is not listed', async () => {
    await mk('old:x', { deletedAt: new Date() });
    await mk('keep:x');
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '' }))).toEqual(['keep']);
  });

  it('a branch made only of comment nodes is not listed (a system-type one is, #5639); a deleted node does not make hasNode true', async () => {
    await mkComment('c1:x');
    await mk('s1:x', { nodeType: 'system' });
    await mk('h', { deletedAt: new Date() });
    await mk('h:child');
    await mk('real');
    const page = await segs({ memoryRefs: [M.id], parentLoc: '' });
    expect(page.items).toEqual([
      { segment: 'h', hasNode: false, memoryId: M.id },
      { segment: 'real', hasNode: true, memoryId: M.id },
      { segment: 's1', hasNode: false, memoryId: M.id },
    ]);
  });

  it('the colon is the boundary and LIKE metacharacters are literal', async () => {
    await mk('findings:auth:oauth');
    await mk('findings:authz:x');
    await mk('a_b:c');
    await mk('axb:c');
    await mk('a%b:c');
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'findings:auth' }))).toEqual(['oauth']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'a_b' }))).toEqual(['c']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'a%b' }))).toEqual(['c']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'a' }))).toEqual([]);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '' })).sort()).toEqual(['a%b', 'a_b', 'axb', 'findings'].sort());
  });

  it('parity: the set of top segments equals the first segments of every loc findNodes returns for the same memory', async () => {
    for (const l of ['x:1', 'x:2:3', 'y', 'z:q:r', 'a_b:c', 'plain']) await mk(l);
    await mk('gone:1', { deletedAt: new Date() });
    await mkComment('cm:1');
    const fn = await findNodes({ filter: { memoryRefs: [M.id] }, limit: 200 });
    const expected = [...new Set<string>(fn.hits.map((h: any) => (h.node.loc as string).split(':')[0]))].sort();
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', limit: 200 })).sort()).toEqual(expected);
  });
});

describe('#3456 S8: several memories', () => {
  it('rows are grouped by memory id, sibling order inside each, and a segment in two memories gives two rows', async () => {
    await mk('notes', { seq: 1 });
    await mk('alpha');
    await mk('notes:x', {}, M2.id);
    await mk('beta', {}, M2.id);
    const page = await segs({ memoryRefs: [M.id, M2.id], parentLoc: '', limit: 200 });
    const byMem = (id: string) => page.items.filter((i: any) => i.memoryId === id).map((i: any) => [i.segment, i.hasNode]);
    expect(byMem(M.id)).toEqual([['notes', true], ['alpha', true]]);
    expect(byMem(M2.id)).toEqual([['beta', true], ['notes', false]]);
    const order = page.items.map((i: any) => i.memoryId);
    expect(order).toEqual([...order].sort());
  });
});

describe('#3456 S5/S7: no existence oracle, never the default scope', () => {
  beforeEach(async () => {
    await mk('secret:one');
    await mk('mine'); // unreadable to the stranger as well: the stranger owns nothing
  });

  it('S5: an unreadable memory, an empty memory and a missing one give the identical empty page', async () => {
    const empty = { items: [], hasMore: false, endCursor: null };
    expect(await segs({ memoryRefs: [M.id], parentLoc: '' }, stranger())).toEqual(empty);
    expect(await segs({ memoryRefs: [M2.id], parentLoc: '' }, stranger())).toEqual(empty);
    expect(await segs({ memoryRefs: [generateId()], parentLoc: '' }, stranger())).toEqual(empty);
    expect(await segs({ memoryRefs: ['seg-org:seg/nowhere'], parentLoc: '' }, stranger())).toEqual(empty);
    expect(await segs({ memoryRefs: [M2.id], parentLoc: '' })).toEqual(empty); // admin, empty readable memory
    expect(await segs({ memoryRefs: [M.id], parentLoc: 'no:such' })).toEqual(empty); // parent with nothing below
  });

  it('S7: naming only an unreadable memory never falls back to the memories the caller can read', async () => {
    // The admin can read both; the stranger can read neither, so use a mixed ask: the readable one is named
    // alongside an unresolvable ref, and the unresolvable ref adds nothing and widens nothing.
    const mixed = await segs({ memoryRefs: [M.id, generateId()], parentLoc: '' });
    expect(new Set(mixed.items.map((i: any) => i.memoryId))).toEqual(new Set([M.id]));
    const onlyBad = await segs({ memoryRefs: [generateId()], parentLoc: '' });
    expect(onlyBad.items).toEqual([]);
  });

  it('an omitted or empty memoryIds is refused with BAD_USER_INPUT, before any read', async () => {
    await expect(segs({ memoryRefs: [], parentLoc: '' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    await expect(segs({ parentLoc: '' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
  });
});

describe('#3456 input validation', () => {
  it('a malformed parent loc and a foreign cursor are refused, without echoing the value', async () => {
    for (const bad of [':a', 'a:', 'a::b']) {
      await expect(segs({ memoryRefs: [M.id], parentLoc: bad })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    }
    const err = await segs({ memoryRefs: [M.id], parentLoc: '', after: 'not-a-cursor' }).catch((e: any) => e);
    expect(err.extensions.code).toBe('BAD_USER_INPUT');
    expect(String(err.message)).not.toContain('not-a-cursor');
  });
});

describe('#3586 review folds', () => {
  it('a memory named more than once (same id repeated) is read once: each row once, and paging returns every row once', async () => {
    await mk('a'); await mk('b'); await mk('c');
    const once = await segs({ memoryRefs: [M.id], parentLoc: '' });
    const rep = await segs({ memoryRefs: [M.id, M.id, M.id], parentLoc: '' });
    expect(rep.items).toEqual(once.items);
    const seen: string[] = [];
    let after: string | null = null;
    for (let i = 0; i < 5; i++) {
      const pg: any = await segs({ memoryRefs: [M.id, M.id], parentLoc: '', limit: 2, after });
      seen.push(...names(pg));
      if (!pg.hasMore) break;
      after = pg.endCursor;
    }
    expect(seen).toEqual(['a', 'b', 'c']);
  });

  it('the same memory named by id and by its URN is read once', async () => {
    await mk('a'); await mk('b');
    const m = await db.memory.findUniqueOrThrow({ where: { id: M.id } });
    const page = await segs({ memoryRefs: [M.id, (m as any).urn], parentLoc: '' });
    expect(names(page)).toEqual(['a', 'b']);
  });

  it('a parent loc with an astral-plane character keeps the first character of each segment', async () => {
    await mk('𝕏:alpha'); await mk('𝕏:beta:deep');
    const page = await segs({ memoryRefs: [M.id], parentLoc: '𝕏' });
    expect(page.items.map((i: any) => [i.segment, i.hasNode])).toEqual([['alpha', true], ['beta', false]]);
  });

  it('a cursor Postgres could not take (int4 overflow, NUL) is a refused cursor, not an internal error', async () => {
    const enc = (v: unknown[]) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64url');
    for (const bad of [[M.id, 2147483648, 'a'], [M.id, -2147483649, 'a'], [M.id, null, 'a\u0000b'], ['m\u0000', 1, 'a']]) {
      await expect(segs({ memoryRefs: [M.id], parentLoc: '', after: enc(bad) })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
    }
  });

  it('a system-type node that sorts first under the prefix is a segment (first probe; #5639 every type by default), and a types list leaves it out', async () => {
    await mk('0sys:x', { nodeType: 'system' });
    await mk('real');
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '' }))).toEqual(['0sys', 'real']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['info'] }))).toEqual(['real']);
    await mk('p:0sys', { nodeType: 'system' });
    await mk('p:real');
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'p' }))).toEqual(['0sys', 'real']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'p', nodeTypes: ['info'] }))).toEqual(['real']);
  });
});

// #5639 (cor:api:090:05, D-2026-11-30-R4) reverses #2836 for browsing: chat-message nodes are shown by default,
// unlike search, and a nodeTypes list leaves them out. Each pin targets one walk leg: reverting the seed
// leg alone fails the first, reverting the recursive leg alone fails the second.
describe('#5639: chat-message nodes are shown by default (they were a default exclusion under #2836)', () => {
  const msg = (loc: string, seq = 1) => mk(loc, { nodeType: 'chat-message', seq });

  it('seed leg: a message-only branch that sorts first under the prefix is a segment; a types list leaves it out', async () => {
    await msg('0chat:messages:001');
    await msg('0chat:messages:002', 2);
    await mk('real');
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '' }))).toEqual(['0chat', 'real']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['info'] }))).toEqual(['real']);
    await msg('p:0msgs:001');
    await mk('p:real');
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'p' }))).toEqual(['0msgs', 'real']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'p', nodeTypes: ['info'] }))).toEqual(['real']);
  });

  it('recursive leg: message-only and message-rooted branches after an eligible one; siblings, record and hasNode controls', async () => {
    await mk('doc');
    await mk('team-chat', { nodeType: 'chat' });
    for (let i = 1; i <= 3; i++) await msg(`team-chat:messages:00${i}`, i);
    await msg('mid-chat:messages:001');
    await msg('mixed:msgs:001');
    await msg('mixed:msgs:002', 2);
    await mk('mixed:note');
    // A message at the segment's own loc makes it node-backed now.
    await msg('withnode');
    await mk('withnode:x');
    await mk('zz-rec', { nodeType: 'record' });

    const root = await segs({ memoryRefs: [M.id], parentLoc: '' });
    // withnode is a chat-message with a position (seq 1), and positioned segments come first (ruling 0217).
    expect(root.items).toEqual([
      { segment: 'withnode', hasNode: true, memoryId: M.id },
      { segment: 'doc', hasNode: true, memoryId: M.id },
      { segment: 'mid-chat', hasNode: false, memoryId: M.id },
      { segment: 'mixed', hasNode: false, memoryId: M.id },
      { segment: 'team-chat', hasNode: true, memoryId: M.id },
      { segment: 'zz-rec', hasNode: true, memoryId: M.id },
    ]);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'team-chat:messages' }))).toEqual(['001', '002', '003']);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: 'mixed' }))).toEqual(['msgs', 'note']);
    // Narrowed to info: the message-only branches are gone, a branch with one listed node stays, withnode is no longer node-backed.
    const narrowed = await segs({ memoryRefs: [M.id], parentLoc: '', nodeTypes: ['info'] });
    expect(narrowed.items).toEqual([
      { segment: 'doc', hasNode: true, memoryId: M.id },
      { segment: 'mixed', hasNode: false, memoryId: M.id },
      { segment: 'withnode', hasNode: false, memoryId: M.id },
    ]);
  });

  it('the browse read is wider than search by design: findNodes\' unqualified read leaves the messages out, segments show them', async () => {
    await msg('team-chat:messages:001');
    const fn = await findNodes({ filter: { memoryRefs: [M.id] }, limit: 10 });
    expect(fn.hits.map((h: any) => h.node.loc)).toEqual([]);
    expect(names(await segs({ memoryRefs: [M.id], parentLoc: '' }))).toEqual(['team-chat']);
  });
});
