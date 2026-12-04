/**
 * #5019 (Billing A11, cor:dmo:060:19 Proposed): a write that would leave a node over `NODE_CONTENT_MAX_BYTES` is refused
 * `NODE_CONTENT_TOO_LARGE` on every GraphQL content door, and nothing is written. RED on main: each "refused" case wrote.
 * The "still" cases pass on main and guard against over-refusal.
 * #5432 (cor:dmo:060:19 Decided, Holger answer A): a revision RESTORE is exempt — see the #5432 cases below; every
 * other door here still refuses.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { sessionKeyCache } from '../../../lib/sessionKeyCache.js';
import { parseDataKey } from '../../../../../shared/lib/crypto.js';
import { decryptNodeFieldsWithKey } from '../../../lib/nodeCrypto.js';
import { encryptWithSecret } from '../../../../platform/test/encryptMemoryWithSecret.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });
beforeAll(() => server.start());
afterAll(() => server.stop());
interface Result { data?: Record<string, any> | null; errors?: ReadonlyArray<{ message: string; extensions?: Record<string, unknown> }> }
let u: string, admin: string, orgId: string, mem: string;
async function gql(query: string, variables: Record<string, unknown>, ctx: Partial<Context> = {}): Promise<Result> {
  const contextValue = { db, userId: u, roles: ['READER'], ...ctx } as Context;
  const res = await server.executeOperation({ query, variables }, { contextValue });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  return res.body.singleResult as Result;
}
const CREATE = `mutation($input: CreateNodeInput!) { createNode(input: $input) { id } }`;
const UPDATE = `mutation($input: UpdateNodeInput!) { updateNode(input: $input) { id } }`;
const UPDATE_DATA = `mutation($ref: ID!, $data: JSON!) { updateNodeData(nodeRef: $ref, data: $data) { id } }`;
const UPDATE_PROPS = `mutation($ref: ID!, $p: JSON!) { updateNodeProperties(nodeRef: $ref, properties: $p) { id } }`;
const REPLACE = `mutation($input: SearchReplaceInNodesInput!) { searchReplaceInNodes(input: $input) { nodesChanged } }`;
const MERGE = `mutation($input: MergeNodesInput!) { mergeNodes(input: $input) { id } }`;
const RESTORE = `mutation($ref: String!) { restoreNodeRevision(nodeRevRef: $ref) { id } }`;
const IMPORT = `mutation($input: ImportNodeInput!) { importNode(input: $input) { status } }`;
const CLONE = `mutation($src: ID!, $urn: String!) { cloneNode(sourceRef: $src, targetUrn: $urn) { id } }`;
const DELETE = `mutation($ref: ID!) { deleteNode(nodeRef: $ref) }`;

const cap = (n: number | '') => vi.stubEnv('NODE_CONTENT_MAX_BYTES', String(n));
const a = (n: number) => 'a'.repeat(n);
/** A JSON object whose serialized form is exactly `n` bytes. */
const json = (n: number) => ({ k: a(n - 8) });
const refusedAt = (r: Result, maxBytes = 1000) => {
  expect(r.errors?.[0]?.extensions).toMatchObject({ code: 'NODE_CONTENT_TOO_LARGE', maxBytes });
  // Never the measured size: on an update it includes stored fields, and a writer may not be able to read them.
  expect(r.errors![0].extensions).not.toHaveProperty('bytes');
  expect(r.errors![0].message).toBe(`A node can hold at most ${maxBytes} bytes.`);
};
const ok = (r: Result) => expect(r.errors).toBeUndefined();
const node = (loc: string, extra: Record<string, unknown> = {}, memoryId = mem) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, ...extra } });
const row = (id: string) => db.node.findUniqueOrThrow({ where: { id } });
const create = (input: Record<string, unknown>) => gql(CREATE, { input: { memoryRef: mem, loc: 'n', name: 'n', ...input } });

beforeEach(async () => {
  await cleanDb(db);
  sessionKeyCache.clear();
  u = (await db.user.create({ data: { id: generateId(), handle: 'nc5019-u', email: 'nc5019-u@example.test', roles: ['READER'] } })).id;
  admin = (await db.user.create({ data: { id: generateId(), handle: 'nc5019-a', email: 'nc5019-a@example.test', roles: ['ADMIN'] } })).id;
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'nc5019', urn: 'nc5019-org' } })).id;
  for (const userId of [u, admin]) await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'OWNER' } });
  mem = (await db.memory.create({ data: { id: generateId(), name: 'm', urn: 'nc5019-org:m', class: 'knowledge', organizationId: orgId, vectorIndexEnabled: false } })).id;
  cap(1000);
});
afterEach(() => { vi.unstubAllEnvs(); sessionKeyCache.clear(); });

describe('#5019 create and update', () => {
  it('a create with 1,001 bytes is refused and writes nothing; 1,000 is accepted', async () => {
    refusedAt(await create({ content: a(1001) }));
    expect(await db.node.count({ where: { memoryId: mem } })).toBe(0);
    ok(await create({ content: a(1000) }));
  });

  it('bytes, not characters', async () => refusedAt(await create({ content: '€'.repeat(334) })));

  it.each(['data', 'description', 'properties'])('content plus %s are counted together', async (field) => {
    const value = field === 'description' ? a(600) : json(600);
    refusedAt(await create({ content: a(600), [field]: value }));
    ok(await create({ content: a(400), [field]: value }));
  });

  it('an update is refused and leaves the row and its revision unchanged', async () => {
    const n = await node('n', { content: 'before' });
    const before = await row(n.id);
    refusedAt(await gql(UPDATE, { input: { ref: n.id, content: a(1001) } }));
    expect(await row(n.id)).toEqual(before);
    expect(await db.nodeRevision.count({ where: { nodeId: n.id } })).toBe(0);
    ok(await gql(UPDATE, { input: { ref: n.id, content: a(1000) } }));
  });

  it('a partial update is judged on the resulting node', async () => {
    const n = await node('n', { content: a(600) });
    refusedAt(await gql(UPDATE, { input: { ref: n.id, data: json(600) } }));
    ok(await gql(UPDATE, { input: { ref: n.id, data: json(400) } }));
    ok(await gql(UPDATE, { input: { ref: n.id, content: null, data: json(1000) } }));
    // #5160: what was measured is what was written.
    expect(await row(n.id)).toMatchObject({ content: null, data: json(1000) });
  });

  it('reviving a tombstone counts the fields it keeps', async () => {
    await node('n', { data: json(600), deletedAt: new Date() });
    refusedAt(await create({ content: a(600) }));
    expect((await db.node.findFirstOrThrow({ where: { memoryId: mem, loc: 'n' } })).deletedAt).not.toBeNull();
  });

  it('applies to a platform admin too', async () => {
    refusedAt(await gql(CREATE, { input: { memoryRef: mem, loc: 'n', name: 'n', content: a(1001) } }, { userId: admin, roles: ['ADMIN'] as never }));
  });

  it('a node already over the ceiling: an edit that leaves it over is refused (a tag-only one too); shortening and deleting work', async () => {
    const n = await node('n', { content: a(2000) });
    refusedAt(await gql(UPDATE, { input: { ref: n.id, content: a(1500) } }));
    refusedAt(await gql(UPDATE, { input: { ref: n.id, tags: ['x'] } }));
    const t = await node('t', { loc: 't' });
    // An edge-only or unchanged save is not an edit of the node's content.
    ok(await gql(UPDATE, { input: { ref: n.id, edges: [{ targetRef: t.id, name: 'to' }] } }));
    ok(await gql(UPDATE, { input: { ref: n.id, content: a(2000) } }));
    expect((await gql(`query($r: ID!) { node(ref: $r) { content } }`, { r: n.id })).data!.node.content).toHaveLength(2000);
    ok(await gql(UPDATE, { input: { ref: n.id, content: a(900) } }));
    const over = await node('over', { content: a(2000) });
    ok(await gql(DELETE, { ref: over.id }));
  });

  it('unset: a 2 MB node is written as today', async () => {
    cap('');
    ok(await create({ content: a(2 * 1024 * 1024) }));
  });
});

describe('#5019 an encrypted memory is measured in plaintext', () => {
  it('accepts 1,000 bytes and refuses 1,001, on create and on a partial update', async () => {
    const dataKey = Buffer.alloc(32, 7).toString('base64');
    mem = (await db.memory.create({ data: { id: generateId(), name: 'p', urn: 'nc5019-u:p', class: 'private', userId: u, ownerUserId: u, vectorIndexEnabled: false } })).id;
    await encryptWithSecret(null, { memoryRef: mem, dataKey }, { db, userId: u, roles: ['READER'] } as Context);
    sessionKeyCache.set('nc5019', mem, parseDataKey(dataKey));
    ok(await create({ content: a(1000) }));
    refusedAt(await create({ loc: 'n2', content: a(1001) }));
    const n = await db.node.findFirstOrThrow({ where: { memoryId: mem, loc: 'n' } });
    expect(n.content!.length).toBeGreaterThan(1000);
    refusedAt(await gql(UPDATE, { input: { ref: n.id, description: 'd' } }));
    ok(await gql(UPDATE, { input: { ref: n.id, content: a(990), description: a(10) } }));
    // A merge of a plaintext field needs no session key: the stored body is measured from its envelope.
    // Fits only in plaintext: the stored ciphertext alone is over the ceiling.
    ok(await gql(UPDATE, { input: { ref: n.id, description: a(5) } }));
    const src = await node('src', { description: a(20) });
    const small = await node('small', { description: 'b' });
    sessionKeyCache.clear();
    ok(await gql(MERGE, { input: { source: small.id, target: n.id, include: ['DESCRIPTION'] } }));
    refusedAt(await gql(MERGE, { input: { source: src.id, target: n.id, include: ['DESCRIPTION'] } }));
  });
});

describe('#5432 restoreNodeRevision in an encrypted memory', () => {
  it('is exempt from the ceiling: a revision over a lowered cap restores, and round-trips decrypted', async () => {
    const dataKey = Buffer.alloc(32, 7).toString('base64');
    mem = (await db.memory.create({ data: { id: generateId(), name: 'p', urn: 'nc5019-u:p', class: 'private', userId: u, ownerUserId: u, vectorIndexEnabled: false } })).id;
    await encryptWithSecret(null, { memoryRef: mem, dataKey }, { db, userId: u, roles: ['READER'] } as Context);
    sessionKeyCache.set('nc5019', mem, parseDataKey(dataKey));
    cap('');
    const restorable = async (loc: string, bytes: number) => {
      ok(await create({ loc, content: a(bytes) }));
      const n = await db.node.findFirstOrThrow({ where: { memoryId: mem, loc } });
      ok(await gql(UPDATE, { input: { ref: n.id, content: 'short' } }));
      return { n, rev: await db.nodeRevision.findFirstOrThrow({ where: { nodeId: n.id } }) };
    };
    const fits = await restorable('fits', 1000);
    const over = await restorable('over', 1001);
    cap(1000);
    // cor:dmo:060:19 (Decided, Holger answer A): a restore adds nothing new — exempt from the
    // ceiling, an encrypted memory no less than a plaintext one (the old pin refused 1,001 here).
    ok(await gql(RESTORE, { ref: over.rev.id }));
    // The restored body is written as stored (still ciphertext at rest) and decrypts back to
    // exactly the revision's plaintext — no truncation, no re-measure.
    const raw = await row(over.n.id);
    // Exactly the revision's stored ciphertext LENGTH (not `> 1001`): the envelope is re-sealed under a fresh
    // nonce, so the bytes differ, but its size is fixed by the plaintext, so any truncation shows here.
    expect(raw.content!.length).toBe(over.rev.content!.length);
    expect(decryptNodeFieldsWithKey({ ...raw }, parseDataKey(dataKey)).content).toBe(a(1001));
    ok(await gql(RESTORE, { ref: fits.rev.id }));
  });
});

describe('#5160 a revive is judged by the role gates before the ceiling', () => {
  // Over the ceiling only with the fields the tombstone keeps, so a refusal for size would tell a refused writer its stored size.
  const revive = async (role: string, rule: Record<string, unknown>, input: Record<string, unknown> = {}) => {
    const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId: mem } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role, ...rule } });
    await node('n', { role, data: json(600), deletedAt: new Date() });
    return create({ content: a(600), ...input });
  };
  const code = (r: Result) => r.errors?.[0]?.extensions?.code;
  it('the role-declared gate', async () => {
    expect(code(await revive('doc', { strictSubRoles: true }, { role: 'doc.unknown' }))).toBe('ROLE_NOT_DECLARED');
  });
  it('the role-writer gate', async () => {
    await db.orgMember.updateMany({ where: { userId: u }, data: { role: 'CONTRIBUTOR' } });
    expect(code(await revive('policy', { writers: 'ADMIN' }))).toBe('ROLE_WRITER_LEVEL_REQUIRED');
  });
  it('the authoring gate', async () => {
    const task = await node('author-task', { isRunnable: true, content: 'instructions' });
    expect(code(await revive('guide', { authorTaskId: task.id, authorTaskRequired: true }))).toBe('AUTHORING_ATTESTATION_MISSING');
  });
  it('a new node too', async () => {
    await db.orgMember.updateMany({ where: { userId: u }, data: { role: 'CONTRIBUTOR' } });
    const config = await db.memoryConfig.create({ data: { id: generateId(), memoryId: mem } });
    await db.nodeRoleRule.create({ data: { id: generateId(), configId: config.id, role: 'policy', writers: 'ADMIN' } });
    expect(code(await create({ role: 'policy', content: a(1001) }))).toBe('ROLE_WRITER_LEVEL_REQUIRED');
  });
});

describe('#5019 the other content doors', () => {
  it('updateNodeData and updateNodeProperties measure the merged object', async () => {
    const n = await node('n', { data: { first: a(600) }, properties: { first: a(300) } });
    refusedAt(await gql(UPDATE_DATA, { ref: n.id, data: { second: a(600) } }));
    refusedAt(await gql(UPDATE_PROPS, { ref: n.id, p: { second: a(600) } }));
    ok(await gql(UPDATE_DATA, { ref: n.id, data: { first: a(5) } }));
  });

  it('searchReplaceInNodes refuses the whole batch and writes nothing; #5223: a dry run previews the over-size change', async () => {
    const small = await node('a-small', { content: 'cat' });
    const big = await node('b-big', { content: `cat${a(990)}` });
    const input = { oldText: 'cat', newText: a(20), nodeRefs: [small.id, big.id], fields: ['content'] };
    // A dry run cannot run the authoring gate (read-only), so it no longer answers the size bit at all (#5223).
    const dry = await gql(REPLACE, { input: { ...input, dryRun: true } });
    expect(dry.errors).toBeUndefined();
    expect(dry.data!.searchReplaceInNodes.nodesChanged).toBe(2);
    refusedAt(await gql(REPLACE, { input }));
    expect((await row(small.id)).content).toBe('cat');
    expect(await db.nodeRevision.count({ where: { nodeId: { in: [small.id, big.id] } } })).toBe(0);
    ok(await gql(REPLACE, { input: { ...input, nodeRefs: [small.id] } }));
  });

  it('mergeNodes measures the merged target and writes nothing on refusal', async () => {
    const s = await node('s', { content: a(600) });
    const t = await node('t', { content: a(600) });
    refusedAt(await gql(MERGE, { input: { source: s.id, target: t.id, deleteSource: true } }));
    expect((await row(t.id)).content).toBe(a(600));
    expect((await row(s.id)).deletedAt).toBeNull();
    expect(await db.nodeRevision.count({ where: { nodeId: t.id } })).toBe(0);
  });

  it('#5432 a revision over a lowered ceiling restores; a larger ordinary update is still refused', async () => {
    cap('');
    const n = await node('n', { content: a(2000) });
    ok(await gql(UPDATE, { input: { ref: n.id, content: 'short' } }));
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: n.id } });
    cap(1000);
    // cor:dmo:060:19 (Decided, Holger answer A): the restore is NOT checked — it is
    // byte-identical to the revision it came from and adds nothing new, so history stays
    // recoverable even after the ceiling was lowered below what that version stored.
    ok(await gql(RESTORE, { ref: rev.id }));
    expect((await row(n.id)).content).toBe(a(2000));
    // Every OTHER write to the node is still checked: the same body, sent as an ordinary
    // update, refuses NODE_CONTENT_TOO_LARGE and writes nothing. (One byte different from
    // the stored a(2000): an UNCHANGED save is not an edit of the content and is admitted
    // by design — pinned above in the '#5019 create and update' block.)
    const before = await row(n.id);
    refusedAt(await gql(UPDATE, { input: { ref: n.id, content: a(2001) } }));
    expect(await row(n.id)).toEqual(before);
  });

  it('#5432 a truncating restore (truncate: true) over a lowered ceiling is exempt too, and still collapses the history', async () => {
    cap('');
    const n = await node('n', { content: a(2000) });
    ok(await gql(UPDATE, { input: { ref: n.id, content: 'short' } }));
    ok(await gql(UPDATE, { input: { ref: n.id, content: 'shorter' } }));
    const oldest = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: n.id }, orderBy: { createdAt: 'asc' } });
    expect(oldest.content).toBe(a(2000));
    cap(1000);
    // Same exemption as the plain restore above: truncate only decides what happens to the history.
    const res = await gql(`mutation($ref: String!) { restoreNodeRevision(nodeRevRef: $ref, truncate: true) { id } }`, { ref: oldest.id });
    ok(res);
    expect((await row(n.id)).content).toBe(a(2000));
    // The selected revision is kept as the baseline; every newer snapshot is gone.
    expect(await db.nodeRevision.count({ where: { nodeId: n.id, createdAt: { gt: oldest.createdAt } } })).toBe(0);
    expect(await db.nodeRevision.count({ where: { id: oldest.id } })).toBe(1);
    // And the node is still bound by the ceiling for an ordinary write.
    refusedAt(await gql(UPDATE, { input: { ref: n.id, content: a(2001) } }));
  });

  it('searchReplaceInSpecNodes is refused on apply and writes nothing; #5223: a dry run previews the over-size change', async () => {
    const draft = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'specs-draft', draftCorpus: true } as never, { db, roles: ['ADMIN'], userId: admin } as Context) as { id: string };
    const spec = await node('pas:010:01', { content: `cat ${a(990)}`, role: 'spec' }, draft.id);
    const input = { memoryRef: draft.id, nodeRefs: [spec.id], oldText: 'cat', newText: a(20), fields: ['content'], dryRun: true };
    const run = (extra = {}) => resolvers.Mutation.searchReplaceInSpecNodes(null, { input: { ...input, ...extra } } as never, { db, roles: ['ADMIN'], userId: admin } as Context);
    cap('');
    const { plan, nodesChanged } = await run() as { plan: string; nodesChanged: number };
    cap(1000);
    // A dry run cannot run the authoring gate (read-only), so it no longer answers the size bit at all (#5223).
    const dry = await run() as { nodesChanged: number };
    expect(dry.nodesChanged).toBe(nodesChanged);
    await expect(run({ dryRun: false, expectedPlan: plan })).rejects.toMatchObject({ extensions: { code: 'NODE_CONTENT_TOO_LARGE', maxBytes: 1000 } });
    expect((await row(spec.id)).content).toContain('cat');
  });

  it('importNode is refused and writes nothing', async () => {
    refusedAt(await gql(IMPORT, { input: { memoryRef: mem, loc: 'i', name: 'i', content: a(1001), contentType: 'text/markdown' } }));
    expect(await db.node.count({ where: { memoryId: mem, loc: 'i' } })).toBe(0);
  });

  it('#5160: importNode over a live node counts the fields it keeps, and leaves the row unchanged', async () => {
    const n = await node('i', { content: 'before', data: json(600) });
    const before = await row(n.id);
    refusedAt(await gql(IMPORT, { input: { memoryRef: mem, loc: 'i', name: 'i', content: a(600), contentType: 'text/markdown' } }));
    expect(await row(n.id)).toEqual(before);
    expect(await db.nodeRevision.count({ where: { nodeId: n.id } })).toBe(0);
    ok(await gql(IMPORT, { input: { memoryRef: mem, loc: 'i', name: 'i', content: a(100), contentType: 'text/markdown' } }));
  });

  it('a copy is not checked: cloneNode of a node over the ceiling still works', async () => {
    const n = await node('n', { content: a(2000) });
    ok(await gql(CLONE, { src: n.id, urn: "hrn:node:nc5019-org:m:copy" }));
    expect((await db.node.findFirstOrThrow({ where: { memoryId: mem, loc: 'copy' } })).content).toHaveLength(2000);
  });
});
