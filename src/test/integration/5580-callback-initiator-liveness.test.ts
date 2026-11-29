/**
 * #5580 — the mailbox-connect CALLBACK judges the initiator's liveness with the SHARED deleted-user check
 * (`getCurrentUserRoles`), on all four providers (one shared route layer, src/integrations/mailboxConnect.ts).
 *
 * The gap (Rook P3-3 on #5576, pre-existing): the callback re-read the initiator with `findUnique` and no
 * `deletedAt` filter, then handed the RETAINED roles to `requireOrgRole`, whose platform-ADMIN short-circuit
 * trusts them — so a platform admin deleted mid-OAuth (after the link-open check, before the provider redirects
 * back) still connected. cor:aut:020:03: the credential cutoff at deletion is immediate for every credential
 * kind; a deleted initiator holds no authority at the callback.
 *
 * FIT guidance (Victor, binding — issue #5580 comment): refuse before anything is persisted — before the code
 * exchange where the flow allows (it does here: the re-check already precedes `createToolConnection`), no
 * `ExchangeConnection` row, no kept exchanged token — and answer with the callback's EXISTING generic failure
 * (`not_authorized`, the same code a membership revoked mid-flow gets); no new refusal code.
 *
 * Staging isolates the LIVENESS guard: the initiator is a platform ADMIN with a LIVE org-ADMIN membership, and
 * only the user row is soft-deleted. That way the pin stays red under every mutant that stops judging user
 * liveness — a mutant that drops the deleted-user refusal but keeps the membership check would still connect
 * through the live membership, and one that restores the old `findUnique` read connects through the retained
 * ADMIN roles. (The production `deleteUser` soft-deletes memberships in the same transaction; a deleted
 * non-platform-admin is therefore already refused by the membership check on main — not a red case, not pinned.)
 *
 * Real Express app over HTTP, real database; the provider tool (emailClient) is mocked and the callback is
 * driven with a fabricated `code`, as in the #2913 suite.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { createServer as createHttpServer, type Server } from 'node:http';

vi.mock('../../lib/emailClient.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/emailClient.js')>()),
  createToolConnection: vi.fn(),
  deleteToolConnection: vi.fn(async () => {}),
  subscribeToolFolder: vi.fn(async () => ({})),
}));

import { createServer } from '../../server.js';
import { db } from '../../integrations/db/client.js';
import { cleanDb } from '../helpers.js';
import { confirmConnect } from '../connectInterstitial.js';
import { signJwt } from '../../auth/index.js';
import { createToolConnection } from '../../lib/emailClient.js';

/** One leg per mounted provider trio: the GraphQL enum, the route name, and a distinct mailbox. */
const PROVIDERS = [
  { enum: 'MS_EXCHANGE', provider: 'ms-exchange', route: 'microsoft', email: 'deleted@microsoft.example' },
  { enum: 'GMAIL', provider: 'gmail', route: 'gmail', email: 'deleted@gmail.example' },
  { enum: 'GOOGLE_CAL', provider: 'google-cal', route: 'google-cal', email: 'deleted@gcal.example' },
  { enum: 'GOOGLE_DRIVE', provider: 'google-drive', route: 'google-drive', email: 'deleted@gdrive.example' },
] as const;

const CLIENT_ID_ENV = {
  'ms-exchange': 'MICROSOFT_CLIENT_ID',
  gmail: 'GMAIL_CLIENT_ID',
  'google-cal': 'GOOGLE_CAL_CLIENT_ID',
  'google-drive': 'GOOGLE_DRIVE_CLIENT_ID',
} as const;

let server: Server | undefined;
let baseUrl: string;
let adminId: string;
let orgId: string;
const savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  for (const varName of Object.values(CLIENT_ID_ENV)) savedEnv[varName] = process.env[varName];
  savedEnv.BASE_URL = process.env.BASE_URL;
  await cleanDb(db);
  const app = await createServer();
  const listening = createHttpServer(app);
  server = listening;
  await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  process.env.BASE_URL = baseUrl;
});

afterAll(async () => {
  try {
    const listening = server;
    if (listening) await new Promise<void>((resolve, reject) => listening.close((err) => (err ? reject(err) : resolve())));
  } finally {
    for (const [varName, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[varName];
      else process.env[varName] = value;
    }
    await cleanDb(db);
  }
});

beforeEach(async () => {
  vi.clearAllMocks();
  await cleanDb(db);
  for (const varName of Object.values(CLIENT_ID_ENV)) process.env[varName] = `${varName.toLowerCase()}-test-client`;
  // The initiator: a platform ADMIN (whose retained roles are exactly what passed the short-circuit on main)
  // with a LIVE org-ADMIN membership, so the staging isolates the user-liveness guard (header comment).
  const admin = await db.user.create({ data: { githubId: 558001, githubUsername: 'liveness-admin', roles: ['ADMIN'] } });
  adminId = admin.id;
  const org = await db.organization.create({ data: { name: 'Liveness Org', urn: 'liveness-org' } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
});

type GqlResult = {
  data?: Record<string, any> | null;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
};

async function gql(query: string, userId: string | null): Promise<GqlResult> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (userId) headers.authorization = `Bearer ${await signJwt({ sub: userId, roles: ['ADMIN'] })}`;
  const res = await fetch(`${baseUrl}/graphql`, { method: 'POST', headers, body: JSON.stringify({ query }) });
  return (await res.json()) as GqlResult;
}

const START = (provider: string) =>
  `mutation { startConnection(provider: ${provider}, orgRef: "liveness-org") { flowId authorizeUrl } }`;

async function start(provider: string): Promise<{ flowId: string; authorizeUrl: string }> {
  const r = await gql(START(provider), adminId);
  expect(r.errors).toBeUndefined();
  return r.data!.startConnection as { flowId: string; authorizeUrl: string };
}

function mockTool(provider: string, email: string, id: string) {
  vi.mocked(createToolConnection).mockResolvedValueOnce({
    id,
    provider,
    mailboxEmail: email,
    displayName: email,
  } as Awaited<ReturnType<typeof createToolConnection>>);
}

/** Open + confirm the interstitial, then arrive at the callback with a fabricated code. */
async function arriveAtCallback(route: string, authorizeUrl: string): Promise<Response> {
  const res = await confirmConnect(authorizeUrl);
  expect(res.status).toBe(302);
  const state = new URL(res.headers.get('location')!).searchParams.get('state')!;
  return fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });
}

describe.each(PROVIDERS)('#5580 callback initiator liveness ($enum)', ({ enum: providerEnum, provider, route, email }) => {
  it('an initiator deleted mid-OAuth is refused at the callback before the exchange — no tool call, no row, flow FAILED not_authorized', async () => {
    const s = await start(providerEnum);
    // The interstitial is opened and confirmed while the initiator is live (that judgement is #5576's surface);
    // the account is deleted in the OAuth round-trip window, before the provider redirects back.
    const opened = await confirmConnect(s.authorizeUrl);
    expect(opened.status).toBe(302);
    const state = new URL(opened.headers.get('location')!).searchParams.get('state')!;
    await db.user.update({ where: { id: adminId }, data: { deletedAt: new Date() } });
    // The mock is ARMED: on the unfixed path the exchange happens and the connection row is written, so every
    // assertion below fails for the reason the issue describes (tool called, row exists, flow CONNECTED).
    mockTool(provider, email, `tool-${route}`);

    const cb = await fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });

    // The callback's existing generic authority failure (FIT: no new refusal code), on the graphql-origin done page.
    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain('not_authorized');
    // Refused BEFORE the code exchange (FIT: the flow allows judging here) — the tool was never called, so no
    // token was exchanged or kept.
    expect(vi.mocked(createToolConnection)).not.toHaveBeenCalled();
    // Nothing persisted: no ExchangeConnection row for the org.
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
    // The flow settles FAILED with the same code the done page shows (the GraphQL `status` is DERIVED from these
    // columns: failureCode set ⇒ FAILED). Read directly: the starter is deleted, and this pin is about the settle,
    // not the reader gate.
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.settledAt).not.toBeNull();
    expect(flow?.failureCode).toBe('not_authorized');
    expect(flow?.connectionId).toBeNull();
    // Disarm the armed-but-unconsumed once-mock: the refusal (rightly) never called it, and
    // `vi.clearAllMocks()` clears call history but NOT a queued `mockResolvedValueOnce`, whose
    // leftover would answer the NEXT test's exchange with this test's identity.
    vi.mocked(createToolConnection).mockReset();
  });

  it('control: a LIVE platform-admin initiator still connects through the same judgement', async () => {
    const s = await start(providerEnum);
    mockTool(provider, `live-${email}`, `tool-live-${route}`);
    const cb = await arriveAtCallback(route, s.authorizeUrl);
    expect(cb.status).toBe(200);
    expect(vi.mocked(createToolConnection)).toHaveBeenCalledTimes(1);
    const row = await db.exchangeConnection.findFirstOrThrow({ where: { mailboxEmail: `live-${email}` } });
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.connectionId).toBe(row.id); // the derived status is CONNECTED
    expect(flow?.failureCode).toBeNull();
  });
});
