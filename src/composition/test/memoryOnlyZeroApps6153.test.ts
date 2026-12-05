/**
 * #6153, level 1 of the memory-layer acceptance test: an organization with zero Apps uses memory.
 *
 * Through the real `/graphql` and `/mcp` handlers, with user API keys, an organization that never creates an App makes
 * knowledge, group and personal memories, writes, reads, searches, links, moves, deletes and restores nodes, and
 * manages members and shares. No App, Agent, worker, session or channel row exists before or after.
 *
 * This pins what works on the whole server today. The two later levels (a composition whose schema and tool list name
 * no App, and a deployment with no App table) wait for phases P3 and later of #6153.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../shared/integrations/db/client.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../modules/auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../shared/test/startServerFixture.js';

vi.mock('../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

let http: Server;
let base: string;

type Gql = { data: any; codes: string[] };
async function gql(key: string, query: string, variables: Record<string, unknown> = {}): Promise<Gql> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json()) as { data?: any; errors?: Array<{ extensions?: { code?: string } }> };
  return { data: json.data ?? null, codes: (json.errors ?? []).map((e) => e.extensions?.code ?? 'NO_CODE') };
}
/** A call that must succeed: returns its data. */
async function ok(key: string, query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const r = await gql(key, query, variables);
  expect(r.codes, query).toEqual([]);
  return r.data;
}

let rpcId = 1;
async function mcp(key: string, body: Record<string, unknown>, session?: string): Promise<{ status: number; session: string | null; json: any }> {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
      ...(session ? { 'mcp-session-id': session } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const dataLine = text.split('\n').find((l) => l.startsWith('data: '));
  let json: any = null;
  try {
    json = JSON.parse(dataLine ? dataLine.slice(6) : text);
  } catch {
    /* a notification has no body */
  }
  return { status: res.status, session: res.headers.get('mcp-session-id'), json };
}
/** A tool call that must succeed: returns its text. */
async function tool(key: string, session: string, name: string, args: Record<string, unknown>): Promise<string> {
  const r = await mcp(key, { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name, arguments: args } }, session);
  const text = (r.json?.result?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('\n');
  expect([r.status, r.json?.error ?? null, r.json?.result?.isError ?? false], `${name}: ${text}`).toEqual([200, null, false]);
  return text;
}

/**
 * Rows per table of everything an App, an Agent or their runtime owns. The names it must select are asserted, so a
 * renamed table cannot turn this into a count of nothing.
 */
const APP_LAYER_TABLE = /^(apps|agents|app_.*|agent_.*|workers|sessions|channels)$/;
async function appLayerRows(): Promise<{ tables: string[]; nonEmpty: string[] }> {
  const names = (
    await db.$queryRawUnsafe<Array<{ t: string }>>(
      `SELECT c.relname AS t FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = 'public' AND c.relkind = 'r'`,
    )
  )
    .map((r) => r.t)
    .filter((t) => APP_LAYER_TABLE.test(t))
    .sort();
  const nonEmpty: string[] = [];
  for (const t of names) {
    const [row] = await db.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "${t}"`);
    if (Number(row!.n) > 0) nonEmpty.push(`${t}=${row!.n}`);
  }
  return { tables: names, nonEmpty };
}

const keys: Record<'owner' | 'member' | 'outsider', string> = { owner: '', member: '', outsider: '' };
const users: Record<'owner' | 'member' | 'outsider', string> = { owner: '', member: '', outsider: '' };
// Filled by the tests in order: each later test reads what an earlier one made.
const made: { orgId?: string; docs?: { id: string; urn: string }; install?: { id: string; urn: string }; upgradeId?: string } = {};
const nodeUrn = (loc: string): string => `${made.docs!.urn.replace('hrn:mem:', 'hrn:node:')}:${loc}`;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
  // The one step outside the API: three people and their keys exist (sign-in is not what this test is about).
  for (const name of ['owner', 'member', 'outsider'] as const) {
    const user = await db.user.create({ data: { handle: `mo-${name}`, roles: ['READER'], email: `mo-${name}@example.test` } });
    users[name] = user.id;
    keys[name] = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
    await db.userApiKey.create({ data: { userId: user.id, oauthScopes: [], keyHash: hashUserApiKey(keys[name]), keyPreview: keys[name].slice(-4) } });
  }
});
afterAll(async () => {
  await closeServerIfStarted(http);
});

describe('#6153 an organization with zero Apps uses memory', () => {
  it('starts with no App, Agent, worker, session or channel row', async () => {
    const { tables, nonEmpty } = await appLayerRows();
    expect(tables).toEqual(expect.arrayContaining(['agent_tasks', 'agents', 'app_members', 'app_runs', 'apps', 'channels', 'sessions', 'workers']));
    expect(nonEmpty).toEqual([]);
  });

  it('writes, reads, searches, links, moves, deletes and restores nodes in a knowledge memory of the organization', async () => {
    const O = keys.owner;
    const org = (await ok(O, 'mutation { createOrganization(name: "Memory Only Co", urn: "memonly.example") { id urn } }')).createOrganization;
    expect(org.urn).toBe('hrn:org:memonly.example');
    made.orgId = org.id;
    expect((await ok(O, 'mutation($o: ID!, $u: ID!) { addOrgMember(orgRef: $o, userRef: $u, role: CONTRIBUTOR) { role } }', { o: org.id, u: users.member })).addOrgMember).toEqual({ role: 'CONTRIBUTOR' });

    const docs = (await ok(O, 'mutation($o: ID) { createMemory(orgRef: $o, name: "Product Docs", slug: "docs", memoryClass: knowledge) { id urn class } }', { o: org.id })).createMemory;
    expect(docs).toMatchObject({ urn: 'hrn:mem:memonly.example:docs', class: 'knowledge' });
    made.docs = docs;

    const create = async (loc: string, name: string, content: string): Promise<{ id: string; urn: string; loc: string; revision: number }> =>
      (await ok(O, 'mutation($i: CreateNodeInput!) { createNode(input: $i) { id urn loc revision } }', { i: { memoryRef: docs.id, loc, name, content } })).createNode;
    expect(await create('guides', 'Guides', 'All guides.')).toMatchObject({ urn: nodeUrn('guides'), revision: 1 });
    const install = await create('guides:install', 'Install', 'Install the widget with the blue lever.');
    const upgrade = await create('guides:upgrade', 'Upgrade', 'Upgrade the widget every spring.');
    made.install = install;
    made.upgradeId = upgrade.id;

    expect((await ok(O, 'query($r: ID!) { node(ref: $r) { loc name content } }', { r: install.urn })).node).toEqual({ loc: 'guides:install', name: 'Install', content: 'Install the widget with the blue lever.' });
    expect((await ok(O, 'query($r: ID!, $m: ID) { node(ref: $r, memoryRef: $m) { loc name } }', { r: 'guides:upgrade', m: docs.id })).node).toEqual({ loc: 'guides:upgrade', name: 'Upgrade' });
    const locs = (d: any): string[] => d.findNodes.hits.map((h: { node: { loc: string } }) => h.node.loc);
    expect(locs(await ok(O, 'query($m: [ID!]) { findNodes(query: "lever", filter: { memoryRefs: $m }) { hits { node { loc } } } }', { m: [docs.id] }))).toEqual(['guides:install']);
    expect(locs(await ok(O, 'query($m: [ID!]) { findNodes(filter: { memoryRefs: $m, childrenOf: "guides" }) { hits { node { loc } } } }', { m: [docs.id] }))).toEqual(['guides:install', 'guides:upgrade']);

    expect((await ok(O, 'mutation($i: UpdateNodeInput!) { updateNode(input: $i) { loc revision content } }', { i: { ref: install.id, content: 'Install the widget with the red lever.' } })).updateNode).toEqual({ loc: 'guides:install', revision: 2, content: 'Install the widget with the red lever.' });
    expect((await ok(O, 'mutation($s: ID!, $t: ID!) { createEdge(sourceRef: $s, targetRef: $t, name: "next") { id } }', { s: install.id, t: upgrade.id })).createEdge.id).toEqual(expect.any(String));
    expect((await ok(O, 'mutation($s: ID!, $t: String) { moveNode(sourceRef: $s, targetUrn: $t) { loc urn } }', { s: upgrade.id, t: nodeUrn('guides:maintain') })).moveNode).toEqual({ loc: 'guides:maintain', urn: nodeUrn('guides:maintain') });
    expect((await ok(O, 'mutation($n: ID!) { deleteNode(nodeRef: $n) }', { n: upgrade.id })).deleteNode).toBe(true);
    expect((await ok(O, 'query($r: ID!) { node(ref: $r) { loc } }', { r: nodeUrn('guides:maintain') })).node).toBeNull();
    expect((await ok(O, 'mutation($n: ID!) { restoreNode(nodeRef: $n) { loc } }', { n: upgrade.id })).restoreNode).toEqual({ loc: 'guides:maintain' });

    expect((await ok(O, 'query { memories { total items { urn name class } } }')).memories).toEqual({ total: 1, items: [{ urn: docs.urn, name: 'Product Docs', class: 'knowledge' }] });
    expect((await ok(O, 'query($r: ID!) { memory(ref: $r) { urn name class } }', { r: docs.urn })).memory).toEqual({ urn: docs.urn, name: 'Product Docs', class: 'knowledge' });
  });

  it('lets an organization member read and write, and shows a stranger nothing', async () => {
    const M = keys.member;
    const X = keys.outsider;
    expect((await ok(M, 'query($r: ID!) { node(ref: $r) { loc content } }', { r: made.install!.urn })).node).toEqual({ loc: 'guides:install', content: 'Install the widget with the red lever.' });
    expect((await ok(M, 'mutation($i: CreateNodeInput!) { createNode(input: $i) { loc } }', { i: { memoryRef: made.docs!.id, loc: 'guides:faq', name: 'FAQ', content: 'Asked often.' } })).createNode).toEqual({ loc: 'guides:faq' });

    // A stranger's read answers as a missing node, the search finds nothing, and the write is refused as a missing memory.
    expect(await gql(X, 'query($r: ID!) { node(ref: $r) { loc content } }', { r: made.install!.urn })).toEqual({ data: { node: null }, codes: [] });
    expect((await ok(X, 'query($m: [ID!]) { findNodes(query: "lever", filter: { memoryRefs: $m }) { total hits { node { loc } } } }', { m: [made.docs!.id] })).findNodes).toEqual({ total: 0, hits: [] });
    const write = await gql(X, 'mutation($i: CreateNodeInput!) { createNode(input: $i) { loc } }', { i: { memoryRef: made.docs!.id, loc: 'guides:stranger', name: 'x', content: 'x' } });
    expect(write.codes).toEqual(['MEMORY_NOT_FOUND']);
    expect(await db.node.count({ where: { memoryId: made.docs!.id, loc: 'guides:stranger' } })).toBe(0);
  });

  it('gives a group memory its own members, and takes the access away with the membership', async () => {
    const O = keys.owner;
    const X = keys.outsider;
    const notes = (await ok(O, 'mutation($o: ID) { createMemory(orgRef: $o, name: "Team Notes", slug: "notes", memoryClass: group) { id urn } }', { o: made.orgId })).createMemory;
    expect(notes.urn).toBe('hrn:mem:memonly.example:notes');
    await ok(O, 'mutation($i: CreateNodeInput!) { createNode(input: $i) { loc } }', { i: { memoryRef: notes.id, loc: 'n1', name: 'Note', content: 'A shared note.' } });
    const read = 'query($r: ID!, $m: ID) { node(ref: $r, memoryRef: $m) { loc content } }';

    expect((await gql(X, read, { r: 'n1', m: notes.id })).codes).toEqual(['MEMORY_NOT_FOUND']);
    await ok(O, 'mutation($m: ID!, $u: ID!) { addMemoryMember(memoryRef: $m, userRef: $u, role: reader) { __typename } }', { m: notes.id, u: users.outsider });
    expect((await ok(X, read, { r: 'n1', m: notes.id })).node).toEqual({ loc: 'n1', content: 'A shared note.' });
    await ok(O, 'mutation($m: ID!, $u: ID!) { removeMemoryMember(memoryRef: $m, userRef: $u) { __typename } }', { m: notes.id, u: users.outsider });
    expect((await gql(X, read, { r: 'n1', m: notes.id })).codes).toEqual(['MEMORY_NOT_FOUND']);
  });

  it("shares a person's own memory, which has no organization, with one other person", async () => {
    const O = keys.owner;
    const mine = (await ok(O, 'mutation { createMemory(name: "My Notes", slug: "mine", memoryClass: personal) { id urn } }')).createMemory;
    expect(mine.urn).toBe('hrn:mem:mo-owner:mine');
    await ok(O, 'mutation($i: CreateNodeInput!) { createNode(input: $i) { loc } }', { i: { memoryRef: mine.id, loc: 'p1', name: 'Mine', content: 'Private thought.' } });
    const read = 'query($r: ID!, $m: ID) { node(ref: $r, memoryRef: $m) { loc content } }';

    expect((await gql(keys.member, read, { r: 'p1', m: mine.id })).codes).toEqual(['MEMORY_NOT_FOUND']);
    await ok(O, 'mutation($m: ID!, $g: ID!) { createMemoryShare(memoryRef: $m, granteeRef: $g, role: reader) { __typename } }', { m: mine.id, g: users.member });
    expect((await ok(keys.member, read, { r: 'p1', m: mine.id })).node).toEqual({ loc: 'p1', content: 'Private thought.' });
    expect((await gql(keys.outsider, read, { r: 'p1', m: mine.id })).codes).toEqual(['MEMORY_NOT_FOUND']);
  });

  it('mints a second key for a backend of the organization, and that key reads the memory', async () => {
    const minted = (await ok(keys.owner, 'mutation { createUserApiKey(label: "backend") { rawKey userApiKey { label } } }')).createUserApiKey;
    expect(minted.userApiKey).toEqual({ label: 'backend' });
    expect((await ok(minted.rawKey, 'query($r: ID!) { node(ref: $r) { loc } }', { r: made.install!.urn })).node).toEqual({ loc: 'guides:install' });
  });

  it('does the same through /mcp', async () => {
    const O = keys.owner;
    const init = await mcp(O, { jsonrpc: '2.0', id: rpcId++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'memory-only-6153', version: '1' } } });
    expect(init.status).toBe(200);
    const session = init.session!;
    expect(session).toEqual(expect.any(String));
    await mcp(O, { jsonrpc: '2.0', method: 'notifications/initialized' }, session);

    const whoami = await tool(O, session, 'hadron_whoami', {});
    expect(whoami).toContain('signed in as: @mo-owner — orgs: hrn:org:memonly.example (Memory Only Co)');
    expect(whoami).toContain('You have no open sessions.');
    const memories = await tool(O, session, 'hadron_list_memories', {});
    for (const urn of ['hrn:mem:memonly.example:docs', 'hrn:mem:memonly.example:notes', 'hrn:mem:mo-owner:mine']) expect(memories).toContain(urn);

    expect(await tool(O, session, 'hadron_create_node', { urn: nodeUrn('guides:mcp'), name: 'Via MCP', content: 'Written through the MCP door.' })).toContain(`Node saved: ${nodeUrn('guides:mcp')}`);
    expect(await tool(O, session, 'hadron_get_node', { urn: nodeUrn('guides:mcp') })).toContain('Written through the MCP door.');
    const found = await tool(O, session, 'hadron_find_nodes', { query: 'lever', memoryUrn: made.docs!.urn });
    expect(found).toContain('Found 1 node(s)');
    expect(found).toContain(nodeUrn('guides:install'));
    const tree = await tool(O, session, 'hadron_list_nodes', { memoryUrn: made.docs!.urn });
    // The listing shows the top level: install, maintain, faq and mcp are the four children.
    expect(tree).toContain(`${nodeUrn('guides')} — Guides [info] (4 children)`);

    // A stranger's connection reads nothing of it.
    const strangerInit = await mcp(keys.outsider, { jsonrpc: '2.0', id: rpcId++, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'memory-only-6153', version: '1' } } });
    await mcp(keys.outsider, { jsonrpc: '2.0', method: 'notifications/initialized' }, strangerInit.session!);
    const refused = await mcp(keys.outsider, { jsonrpc: '2.0', id: rpcId++, method: 'tools/call', params: { name: 'hadron_get_node', arguments: { urn: nodeUrn('guides:mcp') } } }, strangerInit.session!);
    const refusedText = (refused.json?.result?.content ?? []).map((c: { text?: string }) => c.text ?? '').join('\n');
    expect(refused.json?.result?.isError).toBe(true);
    expect(refusedText).not.toContain('Written through the MCP door.');
  });

  it('ends with no App, Agent, worker, session or channel row', async () => {
    expect((await appLayerRows()).nonEmpty).toEqual([]);
    // What the scenario did leave: the three memories and their nodes.
    expect(await db.memory.count()).toBe(3);
    expect(await db.node.count({ where: { deletedAt: null } })).toBe(7);
  });
});
