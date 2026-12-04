/**
 * #5498 (cor:api:090:01): while another server instance holds a caller's regex slot, GraphQL `findNodes` and MCP
 * `hadron_find_nodes` both refuse the caller's regex search the same way: RATE_LIMITED, fieldClass REGEX_SEARCH,
 * retryAfterSeconds = the statement budget in whole seconds, and the pattern nowhere in the refusal.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { FixtureLifetime } from '../../../shared/test/fixtureLifetime.js';
import { closeFixtureResources } from '../../../shared/test/fixtureResources.js';
import { createServer } from '../../../composition/server.js';
import { signJwt } from '../../auth/auth/jwt.js';
import { generateId } from '../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

let server: Server | undefined, client: Client | undefined;
const lifetime = new FixtureLifetime();
const resources = {
  get client() { return client; }, set client(value: Client | undefined) { client = value; },
  get server() { return server; }, set server(value: Server | undefined) { server = value; },
};
const closeResources = () => closeFixtureResources(resources);
beforeEach(async () => { await lifetime.drain(closeResources); client = undefined; server = undefined; await cleanDb(db); });
afterEach(() => lifetime.drain(closeResources));

it('#5498 GraphQL and MCP refuse a regex search identically while another instance holds the caller\'s slot', () => lifetime.run(async () => {
  const u = await db.user.create({ data: { githubId: 549801, githubUsername: 'rx-fleet', roles: [] } });
  const org = await db.organization.create({ data: { id: generateId(), name: 'Rx Fleet MCP', urn: 'rx5498mcp.example' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: 'ADMIN' } });
  const ctx: Context = { db, userId: u.id, roles: [] };
  const memory = await (resolvers.Mutation as any).createMemory(null, { orgRef: org.id, name: 'rxm' }, ctx);
  await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'doc:1', name: 'Doc', content: 'foo bar' } });

  server = httpServer(await createServer()); await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const token = await signJwt({ sub: u.id, githubId: u.githubId!, githubUsername: u.githubUsername!, roles: [] });
  client = new Client({ name: 'rx5498', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));

  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let held!: () => void;
  const isHeld = new Promise<void>((r) => { held = r; });
  const holder = db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`regex-search:USER:${u.id}`}, 0))`;
    held(); await gate;
  }, { timeout: 30_000 });
  await isHeld;
  try {
    const mcp = await client.callTool({ name: 'hadron_find_nodes', arguments: { query: 'zqfoo', mode: 'regex', memoryUrns: [(await db.memory.findUniqueOrThrow({ where: { id: memory.id } })).urn], limit: 5 } });
    expect(mcp).toMatchObject({ isError: true, structuredContent: { error: { code: 'RATE_LIMITED', fieldClass: 'REGEX_SEARCH', retryAfterSeconds: 5 } } });
    expect(JSON.stringify(mcp)).not.toContain('zqfoo');
    const r = await fetch(base + '/graphql', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ query: 'query($f: NodeFilter) { findNodes(query: "zqfoo", mode: regex, filter: $f, limit: 5) { total } }', variables: { f: { memoryRefs: [memory.id] } } }),
    });
    const body = (await r.json()) as { errors?: Array<{ extensions: Record<string, unknown> }> };
    expect(body.errors?.[0]?.extensions).toMatchObject({ code: 'RATE_LIMITED', fieldClass: 'REGEX_SEARCH', retryAfterSeconds: 5 });
    expect(JSON.stringify(body)).not.toContain('zqfoo');
  } finally { release(); await holder; }
}), 60_000);
