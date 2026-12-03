/**
 * #6053 (cor:agt:080:35, V19; follow-up to #3030): over real HTTP, a request that NAMES a worker session whose binding
 * is refused (ended, hard-expired, dormant) is judged as that worker, never served as its holder. Each of the seven
 * Agent-management doors refuses it with AGENT_MANAGEMENT_WORKER_SESSION_REFUSED and writes nothing. The live-session
 * refusal (#3030) and a request with no session header (the person, who succeeds) are unchanged. A target that does
 * not resolve answers with the same refusal under a refused binding, as it does under a live one, so the answer is no
 * existence oracle.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { createServer as httpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../../test/helpers.js';
import { generateId } from '../../lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../test/startServerFixture.js';

vi.mock('../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const REFUSED = 'AGENT_MANAGEMENT_WORKER_SESSION_REFUSED';
const DAY = 24 * 60 * 60 * 1000;

let http: Server;
let base: string;
let raw: string;
let agentId: string;
let templateId: string;
let sessions: Record<'live' | 'ended' | 'expired' | 'dormant', string>;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });

async function gql(session: string | null, query: string, variables: Record<string, unknown>): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${raw}`, ...(session ? { 'x-hadron-session': session } : {}) },
    body: JSON.stringify({ query, variables }),
  });
  return res.json();
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Rb6053 http', urn: 'rb6053http.example' } });
  const user = await db.user.create({ data: { handle: 'rb6053-holder', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'ADMIN' } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Coordinator role', urn: 'rb6053http.example:agent' } })).id;
  const app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: 'rb6053http.example:team', sessionDormancyDays: 1 } });
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  const worker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Ada', slug: 'ada', heldByUserId: user.id },
  });
  const session = async (data: Record<string, unknown> = {}) =>
    (await db.session.create({ data: { id: generateId(), appId: app.id, userId: user.id, workerId: worker.id, agentId, ...data } })).id;
  const now = Date.now();
  sessions = {
    live: await session(),
    ended: await session({ endedAt: new Date(now - 60_000) }),
    expired: await session({ expiresAt: new Date(now - 60_000) }),
    dormant: await session({ startedAt: new Date(now - 10 * DAY) }),
  };
  // `updatedAt` is stamped by Prisma on every write; dormancy reads the latest of started, updated and usage.
  await db.$executeRaw`UPDATE sessions SET updated_at = ${new Date(now - 10 * DAY)} WHERE id = ${sessions.dormant}`;
  raw = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: user.id, oauthScopes: [], keyHash: hashUserApiKey(raw), keyPreview: raw.slice(-4) } });

  // The targets the update, delete and remove doors act on, made by the person (no session header).
  const t = await gql(null, 'mutation($a: String!) { createAgentTickerTemplate(agentRef: $a, input: { name: "base", cadenceSeconds: 600 }) { id } }', { a: agentId });
  expect(t.errors).toBeUndefined();
  templateId = t.data.createAgentTickerTemplate.id;
  expect((await gql(null, 'mutation($a: String!) { addAgentTickerSubscription(agentRef: $a, name: "kept") { changed } }', { a: agentId })).errors).toBeUndefined();
  expect((await gql(null, 'mutation($a: ID!) { setAgentModelGroup(agentRef: $a, name: "kept", patterns: ["claude-*"]) { name } }', { a: agentId })).errors).toBeUndefined();
});

const snapshot = async () => ({
  templates: await db.agentTickerTemplate.findMany({ orderBy: { id: 'asc' } }),
  subscriptions: await db.agentTickerSubscription.findMany({ orderBy: { id: 'asc' } }),
  groups: await db.modelGroup.findMany({ orderBy: { id: 'asc' } }),
});

/** The seven doors, each a write that succeeds for the person (no header) against the fixtures above. */
const DOORS: Array<[string, () => [string, Record<string, unknown>]]> = [
  ['addAgentTickerSubscription', () => ['mutation($a: String!) { addAgentTickerSubscription(agentRef: $a, name: "fresh") { changed } }', { a: agentId }]],
  ['removeAgentTickerSubscription', () => ['mutation($a: String!) { removeAgentTickerSubscription(agentRef: $a, name: "kept") { changed } }', { a: agentId }]],
  ['createAgentTickerTemplate', () => ['mutation($a: String!) { createAgentTickerTemplate(agentRef: $a, input: { name: "fresh", cadenceSeconds: 600 }) { id } }', { a: agentId }]],
  ['updateAgentTickerTemplate', () => ['mutation($i: ID!) { updateAgentTickerTemplate(id: $i, expectedRevision: 1, input: { cadenceSeconds: 1200 }) { id } }', { i: templateId }]],
  ['deleteAgentTickerTemplate', () => ['mutation($i: ID!) { deleteAgentTickerTemplate(id: $i, expectedRevision: 1) }', { i: templateId }]],
  ['setAgentModelGroup', () => ['mutation($a: ID!) { setAgentModelGroup(agentRef: $a, name: "fresh", patterns: ["gpt-*"]) { name } }', { a: agentId }]],
  ['deleteAgentModelGroup', () => ['mutation($a: ID!) { deleteAgentModelGroup(agentRef: $a, name: "kept") }', { a: agentId }]],
];

describe.each(DOORS)('#6053 %s', (op, door) => {
  it.each(['ended', 'expired', 'dormant', 'live'] as const)('a request naming a %s session is refused and writes nothing', async (state) => {
    const before = await snapshot();
    const [query, variables] = door();
    const res = await gql(sessions[state], query, variables);
    expect(res.errors?.[0]?.extensions?.code).toBe(REFUSED);
    expect(res.errors?.[0]?.extensions?.op).toBe(op);
    expect(await snapshot()).toEqual(before);
  });

  it('the same credential with no session header acts as the person and succeeds', async () => {
    const [query, variables] = door();
    const res = await gql(null, query, variables);
    expect(res.errors).toBeUndefined();
  });
});

describe('#6053 no existence oracle under a refused binding', () => {
  const missingAgent = 'rb6053http.example:no-such-agent';
  const missingTemplate = generateId();
  it.each([
    ['createAgentTickerTemplate', 'mutation($a: String!) { createAgentTickerTemplate(agentRef: $a, input: { name: "x", cadenceSeconds: 600 }) { id } }', { a: missingAgent }],
    ['addAgentTickerSubscription', 'mutation($a: String!) { addAgentTickerSubscription(agentRef: $a, name: "x") { changed } }', { a: missingAgent }],
    ['updateAgentTickerTemplate', 'mutation($i: ID!) { updateAgentTickerTemplate(id: $i, expectedRevision: 1, input: { cadenceSeconds: 1200 }) { id } }', { i: missingTemplate }],
    ['setAgentModelGroup', 'mutation($a: ID!) { setAgentModelGroup(agentRef: $a, name: "x", patterns: ["gpt-*"]) { name } }', { a: missingAgent }],
  ] as Array<[string, string, Record<string, unknown>]>)('%s on a target that does not resolve answers the same refusal', async (_op, query, variables) => {
    const res = await gql(sessions.ended, query, variables);
    expect(res.errors?.[0]?.extensions?.code).toBe(REFUSED);
  });
});

describe('#6053 the capability field', () => {
  const VIEWER = 'query($a: ID!) { agent(ref: $a) { viewerMayEditTickerTemplates } }';
  it.each(['ended', 'expired', 'dormant'] as const)('answers false under a %s session, true with no header', async (state) => {
    expect((await gql(sessions[state], VIEWER, { a: agentId })).data?.agent?.viewerMayEditTickerTemplates).toBe(false);
    expect((await gql(null, VIEWER, { a: agentId })).data?.agent?.viewerMayEditTickerTemplates).toBe(true);
  });
});
