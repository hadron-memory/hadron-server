/**
 * #3222 (#2213 S3, cor:api:120:04) — `specBacklinksPage` and `specUnresolvedReferencesPage`. Their unbounded siblings
 * are removed (#5711), so the oracle for gate, refusals, order and totals is the whole list each page slices
 * (`specBacklinksOf` / `specUnresolvedReferencesOf`).
 *
 * Pins (gate: Xanthos 6569295349):
 *   - each page field calls the SAME `loadScannableCorpus` gate as its whole list: an unreadable and a missing corpus
 *     get that gate's refusal byte for byte (name, message, extensions), never an empty page;
 *   - (#5767) both pages answer the gate's refusals as literals: not-found for an unreadable, a missing and an
 *     unreadable encrypted corpus alike, SPEC_CORPUS_ENCRYPTED_UNSUPPORTED for a readable encrypted one;
 *   - over 20 references: page 1 has 20 items, hasMore true and total the full count; the last page has hasMore
 *     false; the pages concatenated equal the whole list exactly, order included, with no duplicate or gap;
 *   - ties: rows identical in every output field (one URN cited many times in one field) straddle the page
 *     boundaries and the order is the same on every request;
 *   - limit 201 is served as 200; limit 0 is count-only; omitted is 20;
 *   - the whole lists hold every row.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { specBacklinksOf, specUnresolvedReferencesOf } from './resolvers.specCorpus.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let admin: { id: string };
let outsider: { id: string };
let org: { id: string; urn: string };
let draft: { id: string; urn: string };

const as = (userId = admin.id): Context => ({ db, userId, roles: [] });
const urnOf = (loc: string) => `hrn:node:${draft.urn}:${loc}`;
const repeat = (loc: string, n: number) => Array.from({ length: n }, () => urnOf(loc)).join(' and ');
const spec = (loc: string, content: string | null) => db.node.create({
  data: { id: generateId(), memoryId: draft.id, loc, name: `Spec [${loc}]`, content, role: 'spec', nodeType: 'info' },
});
/** The thrown error as everything a client could observe of it. */
const refusalOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    const err = e as Error & { extensions?: unknown };
    return JSON.stringify({ name: err.name, message: err.message, extensions: err.extensions ?? null });
  }
};
type Page = { items: unknown[]; total: number; hasMore: boolean };
const Q = () => resolvers.Query as unknown as Record<string, (p: null, a: Record<string, unknown>, c: Context) => Promise<Page>>;
const backlinksPage = (args: Record<string, unknown>, ctx = as()) => Q().specBacklinksPage(null, { memoryRef: draft.id, loc: 'pas:010', ...args }, ctx);
const unresolvedPage = (args: Record<string, unknown>, ctx = as()) => Q().specUnresolvedReferencesPage(null, { memoryRef: draft.id, ...args }, ctx);

/** Walk every page at `limit`, asserting the envelope on each. */
async function walk(fetchPage: (a: Record<string, unknown>) => Promise<Page>, limit: number) {
  const all: unknown[] = [];
  for (let offset = 0; ; offset += limit) {
    const page = await fetchPage({ limit, offset });
    all.push(...page.items);
    expect(page.hasMore).toBe(offset + page.items.length < page.total);
    if (!page.hasMore) return { all, total: page.total };
  }
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Pages Org', urn: 'pages3222.example' } });
  admin = await db.user.create({ data: { githubId: 322201, githubUsername: 'pages-admin', roles: [] } });
  outsider = await db.user.create({ data: { githubId: 322202, githubUsername: 'pages-outsider', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  draft = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'specs-draft', draftCorpus: true }, as());

  const target = await spec('pas:010', 'The target.');
  await resolvers.Mutation.reserveSpecCitation(null, { memoryRef: draft.id, loc: 'pas:030' }, as());
  const placeholder = await db.node.findFirstOrThrow({ where: { memoryId: draft.id, loc: 'pas:030' } });
  // Ties: one source cites pas:010 13 times in content and pas:099 (missing) 13 times, every row identical in
  // every output field; a second source repeats the shape in another field; edges follow the text rows.
  const a = await spec('pas:020', `${repeat('pas:010', 13)}; ${repeat('pas:099', 13)}`);
  const b = await db.node.create({ data: {
    id: generateId(), memoryId: draft.id, loc: 'pas:040', name: `Spec ${repeat('pas:010', 4)}`,
    content: `${repeat('pas:010', 6)} ${repeat('pas:030', 5)}`, role: 'spec', nodeType: 'info',
  } });
  for (const [src, name] of [[a, 'depends-on'], [b, 'depends-on'], [b, 'cites']] as const) {
    await db.edge.create({ data: { memoryId: draft.id, sourceId: src.id, targetId: target.id, loc: `${src.id}:${name}:pas:010`, name } });
    await db.edge.create({ data: { memoryId: draft.id, sourceId: src.id, targetId: placeholder.id, loc: `${src.id}:${name}:pas:030`, name } });
  }
});

describe('the page fields keep the whole lists\' gate and refusals', () => {
  it('an unreadable corpus refuses byte-identically to the whole list, never an empty page', async () => {
    const wholeB = await refusalOf(specBacklinksOf(as(outsider.id), draft.id, 'pas:010'));
    expect(wholeB).not.toBe('NO_ERROR');
    expect(await refusalOf(backlinksPage({}, as(outsider.id)))).toBe(wholeB);
    const wholeU = await refusalOf(specUnresolvedReferencesOf(as(outsider.id), draft.id));
    expect(wholeU).not.toBe('NO_ERROR');
    expect(await refusalOf(unresolvedPage({}, as(outsider.id)))).toBe(wholeU);
  });

  it('a missing corpus refuses byte-identically to the whole list', async () => {
    const memoryRef = `hrn:mem:${org.urn}:no-such`;
    const wholeB = await refusalOf(specBacklinksOf(as(), memoryRef, 'pas:010'));
    expect(wholeB).not.toBe('NO_ERROR');
    expect(await refusalOf(backlinksPage({ memoryRef }))).toBe(wholeB);
    const wholeU = await refusalOf(specUnresolvedReferencesOf(as(), memoryRef));
    expect(wholeU).not.toBe('NO_ERROR');
    expect(await refusalOf(unresolvedPage({ memoryRef }))).toBe(wholeU);
  });
});

/**
 * #5767 item 4 — the refusals written out literally, for both pages, so a change to the shared gate's answer shows
 * here and not only as two sides that still agree (hrn:node:hadronmemory.com:specs:cor:api:140:03: an unreadable memory
 * answers as a missing one). These hold on the code as it is; each is proved by a mutant of `loadScannableCorpus`.
 */
const NOT_FOUND = {
  name: 'MemoryNotFoundError', message: 'MEMORY_NOT_FOUND: nothing found for the given ref.', extensions: null,
};
const encryptedRefusal = (memoryId: string) => ({
  name: 'GraphQLError', message: 'Reference scans do not support encrypted memories.',
  extensions: { code: 'SPEC_CORPUS_ENCRYPTED_UNSUPPORTED', memoryId },
});
/** The refusal's fields as values (#5837 blind P3: the contract is the values, not the serialized key order). */
const refusalFields = async (p: Promise<unknown>) => {
  const r = await refusalOf(p);
  expect(r).not.toBe('NO_ERROR');
  return JSON.parse(r) as unknown;
};

describe.each([
  ['specBacklinksPage', backlinksPage],
  ['specUnresolvedReferencesPage', unresolvedPage],
] as const)('%s refuses with the literal gate answers (#5767)', (_name, page) => {
  it('an unreadable and a missing corpus answer the same literal not-found refusal', async () => {
    const unreadable = await refusalFields(page({}, as(outsider.id)));
    const missing = await refusalFields(page({ memoryRef: `hrn:mem:${org.urn}:no-such` }));
    expect(unreadable).toStrictEqual(NOT_FOUND);
    expect(missing).toStrictEqual(NOT_FOUND);
  });

  it('an encrypted corpus the caller can read refuses SPEC_CORPUS_ENCRYPTED_UNSUPPORTED', async () => {
    await db.memory.update({ where: { id: draft.id }, data: { isEncrypted: true, vectorIndexEnabled: false } });
    expect(await refusalFields(page({}))).toStrictEqual(encryptedRefusal(draft.id));
  });

  it('an encrypted corpus the caller cannot read answers not-found: readability is judged first', async () => {
    await db.memory.update({ where: { id: draft.id }, data: { isEncrypted: true, vectorIndexEnabled: false } });
    expect(await refusalFields(page({}, as(outsider.id)))).toStrictEqual(NOT_FOUND);
  });
});

describe.each([
  ['specBacklinksPage', () => specBacklinksOf(as(), draft.id, 'pas:010'), backlinksPage],
  ['specUnresolvedReferencesPage', () => specUnresolvedReferencesOf(as(), draft.id), unresolvedPage],
] as const)('%s pages the whole list', (_name, wholeList, page) => {
  it('page 1 is 20 with the full total; the pages concatenate to the whole list, order included', async () => {
    const full = await wholeList();
    expect(full.length).toBeGreaterThan(20);
    const first = await page({});
    expect(first.items).toHaveLength(20);
    expect(first).toMatchObject({ total: full.length, hasMore: true });
    expect(first.items).toEqual(full.slice(0, 20));
    for (const limit of [7, 20]) {
      const { all, total } = await walk(page, limit);
      expect(total).toBe(full.length);
      expect(all).toEqual(full);
    }
  });

  it('rows identical in every output field straddle a page boundary in a stable order', async () => {
    const full = await wholeList();
    const keys = full.map((r) => JSON.stringify(r));
    expect(new Set(keys).size).toBeLessThan(keys.length);
    const twice = [await walk(page, 5), await walk(page, 5)];
    expect(twice[0].all).toEqual(twice[1].all);
    expect(twice[0].all).toEqual(full);
  });

  it('limit 201 is served as 200, 0 is count-only, past the end is empty', async () => {
    await spec('pas:050', `${repeat('pas:010', 220)} ${repeat('pas:099', 220)}`);
    const full = await wholeList();
    expect(full.length).toBeGreaterThan(201);
    expect(await page({ limit: 201 })).toEqual({ items: full.slice(0, 200), total: full.length, hasMore: true });
    expect(await page({ limit: 0 })).toEqual({ items: [], total: full.length, hasMore: full.length > 0 });
    expect(await page({ offset: full.length })).toEqual({ items: [], total: full.length, hasMore: false });
  });
});

describe('the whole lists behind the pages', () => {
  it('hold every row', async () => {
    const backlinks = await specBacklinksOf(as(), draft.id, 'pas:010');
    // 13 + 4 + 6 text references, then 3 edges.
    expect(backlinks).toHaveLength(26);
    expect(backlinks.slice(-3).map((r) => r.kind)).toEqual(['EDGE', 'EDGE', 'EDGE']);
    const unresolved = await specUnresolvedReferencesOf(as(), draft.id);
    // 13 MISSING + 5 PLACEHOLDER text references, then 3 edges to the placeholder.
    expect(unresolved).toHaveLength(21);
  });
});
