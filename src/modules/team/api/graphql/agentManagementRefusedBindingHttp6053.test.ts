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
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../platform/lib/workerSignature.js';
import { USER_API_KEY_PREFIX, hashUserApiKey } from '../../../auth/middleware/auth.js';
import { closeServerIfStarted, createServerOnCleanDb } from '../../../../composition/test/startServerFixture.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const REFUSED = 'AGENT_MANAGEMENT_WORKER_SESSION_REFUSED';
const DAY = 24 * 60 * 60 * 1000;

let http: Server;
let base: string;
let raw: string;
let agentId: string;
let templateId: string;
let sessions: Record<'live' | 'ended' | 'expired' | 'dormant', string>;
let readerKey: string;
let readerSession: string;

beforeAll(async () => {
  http = httpServer(await createServerOnCleanDb());
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(async () => { await closeServerIfStarted(http); });

async function gql(session: string | null, query: string, variables: Record<string, unknown>, key = raw): Promise<any> {
  const res = await fetch(`${base}/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...(session ? { 'x-hadron-session': session } : {}) },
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
  // A second holder who reads the Agent (an org member) but does not manage it, with an ended session of its own.
  const reader = await db.user.create({ data: { handle: 'rb6053-reader', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
  const readerWorker = await db.worker.create({
    data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name: 'Bea', slug: 'bea', heldByUserId: reader.id },
  });
  readerSession = (await db.session.create({
    data: { id: generateId(), appId: app.id, userId: reader.id, workerId: readerWorker.id, agentId, endedAt: new Date(now - 60_000) },
  })).id;
  readerKey = `${USER_API_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  await db.userApiKey.create({ data: { userId: reader.id, oauthScopes: [], keyHash: hashUserApiKey(readerKey), keyPreview: readerKey.slice(-4) } });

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

/**
 * BLIND F1-F3 on #6071: under a refused binding every door answers the one refusal FIRST, before the target lookup, the
 * ADMIN check and input validation, so neither a present target with invalid input, nor a missing target, nor a target
 * the holder reads but does not manage answers differently.
 */
const MISSING_AGENT = 'rb6053http.example:no-such-agent';
const MISSING_TEMPLATE = generateId();
type Shape = (target: 'present' | 'missing', input: 'valid' | 'invalid') => [string, Record<string, unknown>];
const SHAPES: Array<[string, Shape]> = [
  ['addAgentTickerSubscription', (t, i) => ['mutation($a: String!, $n: String!) { addAgentTickerSubscription(agentRef: $a, name: $n) { changed } }',
    { a: t === 'present' ? agentId : MISSING_AGENT, n: i === 'valid' ? 'fresh' : '   ' }]],
  ['removeAgentTickerSubscription', (t, i) => ['mutation($a: String!, $n: String!) { removeAgentTickerSubscription(agentRef: $a, name: $n) { changed } }',
    { a: t === 'present' ? agentId : MISSING_AGENT, n: i === 'valid' ? 'kept' : '   ' }]],
  ['createAgentTickerTemplate', (t, i) => ['mutation($a: String!, $c: Int!) { createAgentTickerTemplate(agentRef: $a, input: { name: "fresh", cadenceSeconds: $c }) { id } }',
    { a: t === 'present' ? agentId : MISSING_AGENT, c: i === 'valid' ? 600 : 0 }]],
  ['updateAgentTickerTemplate', (t, i) => [i === 'valid'
    ? 'mutation($i: ID!) { updateAgentTickerTemplate(id: $i, expectedRevision: 1, input: { cadenceSeconds: 1200 }) { id } }'
    : 'mutation($i: ID!) { updateAgentTickerTemplate(id: $i, expectedRevision: 1, input: {}) { id } }',
  { i: t === 'present' ? templateId : MISSING_TEMPLATE }]],
  ['deleteAgentTickerTemplate', (t, i) => ['mutation($i: ID!, $r: Int!) { deleteAgentTickerTemplate(id: $i, expectedRevision: $r) }',
    { i: t === 'present' ? templateId : MISSING_TEMPLATE, r: i === 'valid' ? 1 : 99 }]],
  ['setAgentModelGroup', (t, i) => ['mutation($a: ID!, $n: String!) { setAgentModelGroup(agentRef: $a, name: $n, patterns: ["gpt-*"]) { name } }',
    { a: t === 'present' ? agentId : MISSING_AGENT, n: i === 'valid' ? 'fresh' : '   ' }]],
  ['deleteAgentModelGroup', (t, i) => ['mutation($a: ID!, $n: String!) { deleteAgentModelGroup(agentRef: $a, name: $n) }',
    { a: t === 'present' ? agentId : MISSING_AGENT, n: i === 'valid' ? 'kept' : '   ' }]],
];

describe.each(SHAPES)('#6053 %s answers one refusal under a refused binding', (op, shape) => {
  it.each([
    ['ended', 'present', 'invalid'], ['ended', 'missing', 'valid'], ['ended', 'missing', 'invalid'],
    ['expired', 'missing', 'valid'], ['dormant', 'missing', 'valid'], ['unknown', 'present', 'valid'], ['unknown', 'missing', 'invalid'],
  ] as const)('a %s session, %s target, %s input', async (state, target, input) => {
    const before = await snapshot();
    const [query, variables] = shape(target, input);
    const res = await gql(state === 'unknown' ? generateId() : sessions[state], query, variables);
    expect(res.errors?.[0]?.extensions?.code).toBe(REFUSED);
    expect(res.errors?.[0]?.extensions?.op).toBe(op);
    expect(await snapshot()).toEqual(before);
  });

  it('the person with no header sees the input refusal on a present target (the invalid input is really invalid)', async () => {
    const [query, variables] = shape('present', 'invalid');
    const res = await gql(null, query, variables);
    expect(res.errors?.[0]?.extensions?.code).toBeDefined();
    expect(res.errors?.[0]?.extensions?.code).not.toBe(REFUSED);
  });

  it('a holder who reads but does not manage the Agent gets the refusal, not FORBIDDEN, on present and missing targets', async () => {
    for (const target of ['present', 'missing'] as const) {
      const [query, variables] = shape(target, 'valid');
      const res = await gql(readerSession, query, variables, readerKey);
      expect(res.errors?.[0]?.extensions?.code).toBe(REFUSED);
    }
    const [query, variables] = shape('present', 'valid');
    expect((await gql(null, query, variables, readerKey)).errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });
});

describe('#6053 the capability field', () => {
  const VIEWER = 'query($a: ID!) { agent(ref: $a) { viewerMayEditTickerTemplates } }';
  it.each(['ended', 'expired', 'dormant'] as const)('answers false under a %s session, true with no header', async (state) => {
    expect((await gql(sessions[state], VIEWER, { a: agentId })).data?.agent?.viewerMayEditTickerTemplates).toBe(false);
    expect((await gql(null, VIEWER, { a: agentId })).data?.agent?.viewerMayEditTickerTemplates).toBe(true);
  });
});
