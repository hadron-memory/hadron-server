/**
 * #6081 (hrn:node:hadronmemory.com:specs:cor:urn:010:01: "a slug the caller supplies is never retried and keeps its door's own
 * refusal"): a SUPPLIED memory or App identifier whose holder commits AFTER the door's pre-check read, and before its insert,
 * answers the door's existing CONFLICT, byte-equal to the answer the pre-check gives once the holder is visible. Before #6081
 * the insert's unique violation (P2002) escaped and GraphQL answered INTERNAL_SERVER_ERROR.
 *
 * Every case goes through real HTTP POST /graphql on a loopback server. The race is injected by a spy on the door's pre-check
 * read: it lets the read return what it saw (nothing), then writes the winner, so the insert is what meets the holder. Each
 * race case then repeats the same create, which now meets the winner at the pre-check, and compares the two error bodies.
 * createAgent's AGENT_URN_TAKEN is the control: that door's own refusal, unchanged.
 */
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { signJwt } from '../../../../auth/auth/jwt.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createServer } from '../../../../../composition/server.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { closeServerIfStarted } from '../../../../../composition/test/startServerFixture.js';

const ORG_URN = 'race6081.test';
const SLUG = 'race';
const URN = `${ORG_URN}:${SLUG}`;

let server: Server | undefined;
let base = '';
let org: { id: string };
let agent: { id: string };
let headers: Record<string, string>;

beforeAll(async () => {
  await cleanDb(db);
  server = httpServer(await createServer());
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(server); });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org', urn: ORG_URN } });
  const admin = await db.user.create({ data: { handle: 'admin6081' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  agent = await db.agent.create({ data: { id: generateId(), name: 'coach', urn: `${ORG_URN}:coach`, organizationId: org.id } });
  headers = { authorization: `Bearer ${await signJwt({ sub: admin.id, roles: [] })}`, 'content-type': 'application/json' };
});
afterEach(() => { vi.restoreAllMocks(); });

type GqlError = { message: string; extensions?: { code?: string } };
async function gql(query: string, variables: Record<string, unknown>): Promise<{ status: number; data: unknown; errors?: GqlError[] }> {
  const r = await fetch(`${base}/graphql`, { method: 'POST', headers, body: JSON.stringify({ query, variables }) });
  return { status: r.status, ...(await r.json()) as { data: unknown; errors?: GqlError[] } };
}
/** The part of the first error a client reads: code and message. */
const answer = (r: { errors?: GqlError[] }) => ({ code: r.errors?.[0]?.extensions?.code, message: r.errors?.[0]?.message });

const CREATE_MEMORY = 'mutation($o: ID, $s: String) { createMemory(orgRef: $o, name: "Anything", slug: $s) { id urn } }';
const CREATE_APP = 'mutation($o: ID, $a: ID!, $u: String) { createApp(orgRef: $o, agentRef: $a, name: "Anything", urn: $u) { id urn } }';
const CREATE_AGENT = 'mutation($o: ID, $s: String) { createAgent(orgRef: $o, name: "Anything", slug: $s) { id urn } }';

/**
 * Wraps `method` so that its next call whose `where.urn` is `URN` returns what it read, after `winner` has committed. Returns
 * a probe: `reached()` says the injection ran, so a race case cannot pass by never reaching its window.
 */
function raceAfterRead(delegate: object, method: string, winner: () => Promise<unknown>) {
  const original = (delegate as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!.bind(delegate);
  let fired = false;
  (vi.spyOn(delegate as Record<string, (...a: unknown[]) => Promise<unknown>>, method) as unknown as {
    mockImplementation: (fn: (args: { where?: { urn?: unknown } }) => Promise<unknown>) => void;
  }).mockImplementation((async (args: { where?: { urn?: unknown } }) => {
    const r = await original(args);
    if (!fired && args?.where?.urn === URN) {
      fired = true;
      await winner();
    }
    return r;
  }) as never);
  return { reached: () => fired };
}

const memoryWinner = () => db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: URN, name: 'winner', class: 'knowledge' } as never });
const appWinner = () => db.app.create({ data: { organizationId: org.id, urn: URN, name: 'winner' } });
const agentWinner = () => db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: URN, name: 'winner' } });

describe('#6081 createMemory: a supplied slug whose holder commits after the pre-check', () => {
  it('answers CONFLICT, byte-equal to the pre-check answer, with no retry and no suffixed row', async () => {
    const probe = raceAfterRead(db.memory, 'findUnique', memoryWinner);
    const raced = await gql(CREATE_MEMORY, { o: org.id, s: SLUG });
    expect(probe.reached()).toBe(true);
    expect(raced.status).toBe(200);
    expect(answer(raced)).toEqual({ code: 'CONFLICT', message: `A memory with URN "${URN}" already exists` });

    vi.restoreAllMocks();
    const prechecked = await gql(CREATE_MEMORY, { o: org.id, s: SLUG }); // the control: the holder is visible to the pre-check
    expect(answer(prechecked)).toEqual({ code: 'CONFLICT', message: `A memory with URN "${URN}" already exists` });
    expect(raced.errors![0]).toEqual(prechecked.errors![0]); // the whole error body, not just the code

    expect(await db.memory.count({ where: { urn: { startsWith: `${URN}-` } } })).toBe(0);
    expect(await db.memory.count({ where: { urn: URN } })).toBe(1); // the winner only
  });
});

describe('#6081 createApp: a supplied URN whose active holder commits after the pre-check', () => {
  it('answers CONFLICT, byte-equal to the pre-check answer, with no retry and no suffixed row', async () => {
    const probe = raceAfterRead(db.app, 'findFirst', appWinner);
    const raced = await gql(CREATE_APP, { o: org.id, a: agent.id, u: SLUG });
    expect(probe.reached()).toBe(true);
    expect(raced.status).toBe(200);
    expect(answer(raced)).toEqual({ code: 'CONFLICT', message: `An app with URN "${URN}" already exists` });

    vi.restoreAllMocks();
    const prechecked = await gql(CREATE_APP, { o: org.id, a: agent.id, u: SLUG });
    expect(answer(prechecked)).toEqual({ code: 'CONFLICT', message: `An app with URN "${URN}" already exists` });
    expect(raced.errors![0]).toEqual(prechecked.errors![0]);

    expect(await db.app.count({ where: { urn: { startsWith: `${URN}-` } } })).toBe(0);
    expect(await db.app.count({ where: { urn: URN } })).toBe(1);
  });
});

describe('#6081 control: createAgent keeps its own refusal for the same race', () => {
  it('answers AGENT_URN_TAKEN, unchanged, and creates no suffixed Agent', async () => {
    const probe = raceAfterRead(db.agent, 'findUnique', agentWinner);
    const raced = await gql(CREATE_AGENT, { o: org.id, s: SLUG });
    expect(probe.reached()).toBe(true);
    expect(answer(raced)).toEqual({ code: 'AGENT_URN_TAKEN', message: `An agent with URN "${URN}" already exists` });
    expect(await db.agent.count({ where: { urn: { startsWith: `${URN}-` } } })).toBe(0);
  });
});
