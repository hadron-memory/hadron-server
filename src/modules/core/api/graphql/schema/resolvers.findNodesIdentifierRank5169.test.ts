/**
 * #5169 — a query shaped like a node URN or a loc finds the node it names ahead of the nodes that only mention it.
 *
 * Scope (re-gate CHECKED 2026-11-29): a URN-or-loc query is read as an optional memory scope (the `hrn:mem:` half,
 * the existing memory filter, hrn:node:hadronmemory.com:specs:cor:api:090:02) plus a `loc` term matched against the
 * already searchable `loc` field, ranked with a weight order that favours the identifier classes (a Tunable of
 * hrn:node:hadronmemory.com:specs:cor:rag:010:02). No field is added to the lexical index and no mode is added
 * (hrn:node:hadronmemory.com:specs:cor:api:090:01, :03). An ordinary query ranks exactly as before.
 *
 * The fixture has no embedding client, so the default (hybrid) mode runs its keyword-only fallback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const ROOT = 'rank5169.example';
let reader: string;
let outsider: string;
let dev: string;
let notes: string;
let secret: string;
let target: string;
let deepTarget: string;
let manyMentions: string;
let oneMention: string;
let urnQuoter: string;

const ctx = (userId: string): Context => ({ db, userId, roles: [] });
const findNodes = (args: Record<string, unknown>, userId = reader) => (resolvers.Query as any).findNodes(null, args, ctx(userId));
const ids = (r: { hits: { node: { id: string } }[] }) => r.hits.map((h) => h.node.id);

const node = async (memoryId: string, loc: string, data: { name?: string; content?: string } = {}) =>
  (await db.node.create({ data: { id: generateId(), memoryId, loc, name: data.name ?? loc, content: data.content ?? null } })).id;

afterEach(() => { vi.restoreAllMocks(); });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Rank Org', urn: ROOT } });
  const otherOrg = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'other5169.example' } });
  reader = (await db.user.create({ data: { id: generateId(), handle: `reader-${generateId().slice(-6)}` } })).id;
  outsider = (await db.user.create({ data: { id: generateId(), handle: `outsider-${generateId().slice(-6)}` } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'CONTRIBUTOR' } });
  await db.orgMember.create({ data: { organizationId: otherOrg.id, userId: outsider, role: 'CONTRIBUTOR' } });
  dev = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${ROOT}:dev`, name: 'Dev', class: 'knowledge' } })).id;
  notes = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${ROOT}:notes`, name: 'Notes', class: 'knowledge' } })).id;
  // A memory the reader cannot read (another organization's).
  secret = (await db.memory.create({ data: { id: generateId(), organizationId: otherOrg.id, urn: 'other5169.example:vault', name: 'Vault', class: 'knowledge' } })).id;

  // The node whose loc IS the query. Its name and content do not mention the query terms.
  target = await node(dev, 'dev:preflight', { name: 'Routing index' });
  deepTarget = await node(dev, 'ops:alpha:db-access', { name: 'Access recipe' });
  // Content-only mentions, in another memory. One has the terms many more times than the loc has them.
  manyMentions = await node(notes, 'notes:checklist', {
    name: 'Checklist',
    content: 'Run dev:preflight first. Then dev:preflight again, and read dev:preflight before every dev:preflight change.',
  });
  oneMention = await node(notes, 'notes:aside', { name: 'Aside', content: 'see dev:preflight' });
  // Content that quotes the target's full URN, the only shape a full-URN query could match before #5169.
  urnQuoter = await node(notes, 'notes:links', {
    name: 'Links',
    content: `Links: hrn:node:${ROOT}:dev:dev:preflight and hrn:node:${ROOT}:dev:ops:alpha:db-access`,
  });
  await node(secret, 'dev:preflight', { name: 'Vault preflight' });
});

describe('#5169: a partial loc ranks the loc match above content mentions', () => {
  it('keyword mode: the loc match comes first, above a content hit that repeats the terms four times', async () => {
    const r = await findNodes({ query: 'dev:preflight', mode: 'keyword' });
    expect(ids(r)[0]).toBe(target);
    expect(ids(r)).toEqual(expect.arrayContaining([manyMentions, oneMention]));
  });

  it('default mode (hybrid, keyword-only fallback here): the loc match comes first', async () => {
    const r = await findNodes({ query: 'dev:preflight' });
    expect(ids(r)[0]).toBe(target);
  });

  it('a multi-segment loc fragment finds its node first too', async () => {
    const r = await findNodes({ query: 'alpha:db-access', mode: 'keyword' });
    expect(ids(r)[0]).toBe(deepTarget);
  });

  it('fields still mask the score: with fields [content] the loc-only match scores 0 and sorts below the content hits', async () => {
    const r = await findNodes({ query: 'dev:preflight', mode: 'keyword', fields: ['content'] });
    const byId = new Map(r.hits.map((h: { node: { id: string }; score: number }) => [h.node.id, h.score]));
    expect(byId.get(target)).toBe(0);
    expect(ids(r).indexOf(target)).toBeGreaterThan(ids(r).indexOf(oneMention));
  });
});

describe('#5169: a full node URN, or a memory URN plus a loc fragment, returns the node first', () => {
  it('hrn:node:<root>:<memory>:<loc> returns that node first, and no node of another memory above it', async () => {
    const r = await findNodes({ query: `hrn:node:${ROOT}:dev:dev:preflight`, mode: 'keyword' });
    expect(ids(r)[0]).toBe(target);
    expect(ids(r)).not.toContain(urnQuoter);
    expect(ids(r)).not.toContain(manyMentions);
  });

  it('the same in the default mode', async () => {
    const r = await findNodes({ query: `hrn:node:${ROOT}:dev:ops:alpha:db-access` });
    expect(ids(r)[0]).toBe(deepTarget);
    expect(ids(r)).not.toContain(urnQuoter);
  });

  it('hrn:mem:<root>:<memory> plus a loc fragment returns the node first, scoped to that memory', async () => {
    const r = await findNodes({ query: `hrn:mem:${ROOT}:dev dev:preflight`, mode: 'keyword' });
    expect(ids(r)[0]).toBe(target);
    expect(ids(r)).not.toContain(manyMentions);
    expect(ids(r)).not.toContain(oneMention);
  });
});

describe('#5169: the URN half only narrows', () => {
  it('a URN naming a memory the caller cannot read returns nothing, the same as a memory that does not exist', async () => {
    const unreadable = await findNodes({ query: 'hrn:node:other5169.example:vault:dev:preflight', mode: 'keyword' });
    const missing = await findNodes({ query: `hrn:node:${ROOT}:nosuch:dev:preflight`, mode: 'keyword' });
    expect(ids(unreadable)).toEqual([]);
    // The whole envelope, not only the hits: an unreadable memory and a missing one answer identically.
    expect(unreadable).toEqual(missing);
    expect(missing).toEqual({ hits: [], passages: [], total: 0, reason: null, degraded: null });
  });

  it('the same holds in the default mode and with a memory URN plus a fragment', async () => {
    for (const mode of [undefined, 'keyword', 'hybrid']) {
      const unreadable = await findNodes({ query: 'hrn:mem:other5169.example:vault dev:preflight', mode });
      const missing = await findNodes({ query: `hrn:mem:${ROOT}:nosuch dev:preflight`, mode });
      expect(unreadable).toEqual(missing);
      expect(ids(missing)).toEqual([]);
    }
  });

  it('a failure resolving the memory is an error, never a clean empty answer', async () => {
    vi.spyOn(db.memory, 'findFirst').mockRejectedValueOnce(new Error('connection reset'));
    await expect(findNodes({ query: `hrn:node:${ROOT}:dev:dev:preflight`, mode: 'keyword' })).rejects.toThrow('connection reset');
  });

  it('a URN naming a system memory makes it explicit, as filter.memoryRefs does; access still bounds it', async () => {
    const org = await db.organization.findFirstOrThrow({ where: { urn: ROOT } });
    const sys = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${ROOT}:sys`, name: 'Sys', class: 'system' } })).id;
    const sysNode = await node(sys, 'dev:preflight', { name: 'System preflight' });
    const byUrn = await findNodes({ query: `hrn:node:${ROOT}:sys:dev:preflight`, mode: 'keyword' });
    const byFilter = await findNodes({ query: 'dev:preflight', mode: 'keyword', filter: { memoryRefs: [sys] } });
    expect(ids(byUrn)).toEqual(ids(byFilter));
    // Reader cannot read the bare system memory: the URN changes nothing about who may read it.
    const reachable = ids(byFilter).includes(sysNode);
    expect(ids(byUrn).includes(sysNode)).toBe(reachable);
    // An unqualified loc query still hides system memories, as before.
    expect(ids(await findNodes({ query: 'dev:preflight', mode: 'keyword' }))).not.toContain(sysNode);
  });

  it('the memory owner still finds the node by its URN (the empty answer above is the gate, not a dead fixture)', async () => {
    const r = await findNodes({ query: 'hrn:node:other5169.example:vault:dev:preflight', mode: 'keyword' }, outsider);
    expect(r.hits).toHaveLength(1);
  });

  it('a URN intersects an explicit memory filter: another memory named in filter.memoryRefs leaves nothing', async () => {
    const r = await findNodes({ query: `hrn:node:${ROOT}:dev:dev:preflight`, mode: 'keyword', filter: { memoryRefs: [notes] } });
    expect(ids(r)).toEqual([]);
    const same = await findNodes({ query: `hrn:node:${ROOT}:dev:dev:preflight`, mode: 'keyword', filter: { memoryRefs: [dev, notes] } });
    expect(ids(same)[0]).toBe(target);
    expect(ids(same)).not.toContain(urnQuoter);
  });
});

describe('#5169: queries with no URN or loc shape rank exactly as before', () => {
  it('a plain word keeps the main ordering and scores (content mentions above the loc match)', async () => {
    const r = await findNodes({ query: 'preflight', mode: 'keyword' });
    const scored = r.hits.map((h: { node: { id: string }; score: number }) => [h.node.id, Number(h.score.toFixed(4))]);
    // Weights {D 0.1, C 0.2, B 0.4, A 1.0}: four one-term content covers (4 x 0.1) tie one loc cover (0.4), and the
    // tie breaks on loc ASC (`dev:preflight` before `notes:checklist`). The ordering main gives, pinned unchanged.
    expect(scored).toEqual([
      [target, 0.4],
      [manyMentions, 0.4],
      [oneMention, 0.1],
      [urnQuoter, 0.1],
    ]);
  });

  it('a phrase with a colon and whitespace is free text, not a loc', async () => {
    const r = await findNodes({ query: 'run dev:preflight', mode: 'keyword' });
    expect(ids(r)[0]).toBe(manyMentions);
  });

  it('regex mode is never reinterpreted', async () => {
    const r = await findNodes({ query: 'dev:preflight', mode: 'regex' });
    expect(ids(r)).toEqual(expect.arrayContaining([target, manyMentions, oneMention, urnQuoter]));
  });

  it('regex mode keeps a full node URN as its pattern, with no memory scope taken from it', async () => {
    const r = await findNodes({ query: `hrn:node:${ROOT}:dev:dev:preflight`, mode: 'regex' });
    expect(ids(r)).toEqual([urnQuoter]);
  });
});
