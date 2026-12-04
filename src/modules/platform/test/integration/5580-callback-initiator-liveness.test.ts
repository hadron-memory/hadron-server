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
 * ADMIN roles. (The production `deleteUser` soft-deletes memberships in the same transaction, so a deleted
 * non-platform-admin is normally refused by the membership check too; the stale-membership shape, a deleted
 * plain org ADMIN whose membership row is still live, is pinned separately: the membership arm is not the
 * liveness check.)
 *
 * Real Express app over HTTP, real database; the provider tool (emailClient) is mocked and the callback is
 * driven with a fabricated `code`, as in the #2913 suite.
 *
 * SEC10 follow-up (Rook P2-1 on #5590, CHANGES_REQUESTED): liveness judged only BEFORE the tool exchange is
 * a once-only check. An account deletion committing while `createToolConnection` is in flight has already run
 * its connection sweep, so the upsert then writes a LIVE ExchangeConnection for the deleted user and keeps the
 * exchanged token (reproduced with the real `deleteUserAccount`). The pins below drive that interleave two
 * ways — the deletion runs inside the mocked tool call (deterministic), and a second connection holds the
 * authority anchors exclusive with an uncommitted soft-delete (the write must WAIT on the anchors and
 * re-judge under them, then discard the minted tool connection: the FIT's "discard the exchanged token" arm).
 * Plus a no-membership platform-ADMIN control (Rook P3-1) that kills the `roles: []` mutant, a
 * membership-revocation leg (Rook F1 on the #5590 delta: a plain org ADMIN whose membership is
 * revoked while the write waits — the in-tx requireOrgRole arm's only pin), and a provider-error
 * pin (Gaia P2 on the same delta): a refusal is folded by its TYPED shape, never by message text,
 * so a provider error reading 'Forbidden' stays an operational fault.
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

import { createServer } from '../../../../composition/server.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { confirmConnect } from '../../../../shared/test/connectInterstitial.js';
import { signJwt } from '../../../auth/auth/index.js';
import { createToolConnection, deleteToolConnection, subscribeToolFolder } from '../../lib/emailClient.js';
import { deleteUserAccount } from '../../../auth/controller/operations/deleteUser.js';
import { holdInTransaction } from '../../../../shared/test/lockHold.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { deadline, waitBlocked, within } from '../../../../shared/test/lockObserver.js';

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
/** Fixture GitHub ids are derived from this one base so no leg hard-codes its own. */
const INITIATOR_GITHUB_ID = 558001;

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
  // Rook P3-2: `clearAllMocks` wipes call history but NOT a queued `mockResolvedValueOnce`, so a
  // failed test's armed-but-unconsumed once-mock would answer the NEXT test's exchange. `mockReset`
  // drops the queue too; each test arms exactly the mock it drives.
  vi.mocked(createToolConnection).mockReset();
  await cleanDb(db);
  for (const varName of Object.values(CLIENT_ID_ENV)) process.env[varName] = `${varName.toLowerCase()}-test-client`;
  // The initiator: a platform ADMIN (whose retained roles are exactly what passed the short-circuit on main)
  // with a LIVE org-ADMIN membership, so the staging isolates the user-liveness guard (header comment).
  const admin = await db.user.create({ data: { githubId: INITIATOR_GITHUB_ID, githubUsername: 'liveness-admin', roles: ['ADMIN'] } });
  adminId = admin.id;
  const org = await db.organization.create({ data: { name: 'Liveness Org', urn: 'liveness-org' } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: adminId, role: 'ADMIN' } });
});

type GqlResult = {
  data?: Record<string, unknown> | null;
  errors?: { message: string; extensions?: Record<string, unknown> }[];
};

async function gql(query: string, userId: string | null, roles: string[] = ['ADMIN']): Promise<GqlResult> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  // The token's roles claim is not authority (the gates re-read roles from the database); callers that stage a
  // plain member sign `roles: []` so the claim cannot stand in for the platform role.
  if (userId) headers.authorization = `Bearer ${await signJwt({ sub: userId, roles })}`;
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
    // token was exchanged or kept, nothing minted to discard, and no subscription was created.
    expect(vi.mocked(createToolConnection)).not.toHaveBeenCalled();
    expect(vi.mocked(deleteToolConnection)).not.toHaveBeenCalled();
    expect(vi.mocked(subscribeToolFolder)).not.toHaveBeenCalled();
    // Nothing persisted: no ExchangeConnection row for the org.
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
    // The flow settles FAILED with the same code the done page shows (the GraphQL `status` is DERIVED from these
    // columns: failureCode set ⇒ FAILED). Read directly: the starter is deleted, and this pin is about the settle,
    // not the reader gate.
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.settledAt).not.toBeNull();
    expect(flow?.failureCode).toBe('not_authorized');
    expect(flow?.connectionId).toBeNull();
  });

  it('a NON-admin initiator deleted mid-OAuth with a LIVE org-ADMIN membership is refused before the exchange — the membership arm is not the liveness check', async () => {
    // F5 (Gaia, blind on #5590): every other liveness leg stages a platform ADMIN. Here the initiator is a plain
    // org ADMIN (no platform role) whose USER row is soft-deleted while the membership row stays LIVE (production's
    // `deleteUser` soft-deletes memberships in the same transaction, so this is the stale-membership shape a
    // mid-flight race or a partial failure leaves behind). requireOrgRole's membership arm would admit them; only
    // the shared deleted-user check refuses, so the pin goes red the moment that check is dropped (cor:aut:020:03).
    const member = await db.user.create({ data: { githubId: INITIATOR_GITHUB_ID + 96, githubUsername: 'liveness-nonadmin' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: member.id, role: 'ADMIN' } });
    const started = await gql(START(providerEnum), member.id, []);
    expect(started.errors).toBeUndefined();
    const s = started.data!.startConnection as { flowId: string; authorizeUrl: string };
    const opened = await confirmConnect(s.authorizeUrl);
    expect(opened.status).toBe(302);
    const state = new URL(opened.headers.get('location')!).searchParams.get('state')!;
    await db.user.update({ where: { id: member.id }, data: { deletedAt: new Date() } });
    // The membership row is untouched: this is what isolates the liveness guard from the membership arm.
    expect(await db.orgMember.count({ where: { organizationId: orgId, userId: member.id, deletedAt: null } })).toBe(1);
    mockTool(provider, `nonadmin-${email}`, `tool-nonadmin-${route}`);

    const cb = await fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });

    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain('not_authorized');
    // Refused BEFORE the exchange: no tool call, nothing minted to discard, no subscription, no row.
    expect(vi.mocked(createToolConnection)).not.toHaveBeenCalled();
    expect(vi.mocked(deleteToolConnection)).not.toHaveBeenCalled();
    expect(vi.mocked(subscribeToolFolder)).not.toHaveBeenCalled();
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.settledAt).not.toBeNull();
    expect(flow?.failureCode).toBe('not_authorized');
    expect(flow?.connectionId).toBeNull();
  });

  it('an initiator deleted DURING the tool exchange is refused at the write — the minted token is discarded, no row, flow FAILED not_authorized', async () => {
    // The org survives the deletion (a second OWNER), so the flow row and the org FK stay live and the pin
    // stays about the callback, not the sole-member org-death policy.
    const survivor = await db.user.create({ data: { githubId: INITIATOR_GITHUB_ID + 98, githubUsername: 'liveness-survivor' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: survivor.id, role: 'OWNER' } });
    const s = await start(providerEnum);
    const opened = await confirmConnect(s.authorizeUrl);
    expect(opened.status).toBe(302);
    const state = new URL(opened.headers.get('location')!).searchParams.get('state')!;
    // Rook P2-1's case: the exchange is an external call, and the account deletion commits while it is in
    // flight — its own connection sweep has ALREADY run, so nothing later removes what this callback writes.
    // The mock runs the real deletion and then answers with the freshly minted tool identity.
    vi.mocked(createToolConnection).mockImplementationOnce(async () => {
      await deleteUserAccount(db, { targetUserId: adminId, actorUserId: adminId });
      return {
        id: `tool-raced-${route}`,
        provider,
        mailboxEmail: email,
        displayName: email,
      } as Awaited<ReturnType<typeof createToolConnection>>;
    });

    const cb = await fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });

    // The same generic authority failure, now on the AFTER-exchange arm (FIT: no new refusal code).
    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain('not_authorized');
    // The FIT's "discard the exchanged token" arm: the minted tool connection is torn down (exactly once —
    // the deletion's own sweep found no rows to tear down).
    expect(vi.mocked(deleteToolConnection)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deleteToolConnection)).toHaveBeenCalledWith(provider, `tool-raced-${route}`);
    expect(vi.mocked(subscribeToolFolder)).not.toHaveBeenCalled();
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.settledAt).not.toBeNull();
    expect(flow?.failureCode).toBe('not_authorized');
    expect(flow?.connectionId).toBeNull();
  });

  it('the write WAITS on the org+user authority anchors and re-judges under them — a deletion committing while it waits refuses and discards the token', { timeout: 20_000 }, async () => {
    const s = await start(providerEnum);
    const opened = await confirmConnect(s.authorizeUrl);
    expect(opened.status).toBe(302);
    const state = new URL(opened.headers.get('location')!).searchParams.get('state')!;
    mockTool(provider, `wait-${email}`, `tool-wait-${route}`);

    // A second connection stands in for the deletion transaction: the SAME authority anchors (org + user)
    // held EXCLUSIVE, with an UNCOMMITTED soft-delete of the initiator behind them.
    const hold = await holdInTransaction(db, async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: orgId }, { kind: 'user', id: adminId }], 'exclusive');
      await tx.user.update({ where: { id: adminId }, data: { deletedAt: new Date() } });
    });

    const dl = deadline(10_000);
    let cb!: Response;
    const racing = (async () => {
      cb = await fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });
    })();
    try {
      // The upsert's authority wait is blocked by the holder's backend: the write must WAIT on the
      // holder, not slip past it (on the unfixed path nothing waits and this times out red). No
      // query-text filter on purpose (Gaia P3 on the #5590 delta): the holder owns only the advisory
      // anchors — MVCC reads never block on its uncommitted user-row write — so whatever statement
      // of the callback's connection it blocks IS the authority wait; the pin states the property,
      // not the lock mechanism's SQL spelling.
      await waitBlocked(db, dl, { blockedBy: [hold.pid] });
    } finally {
      hold.release();
    }
    await within(dl, 'callback after the anchor wait', racing);

    // The hold committed the soft-delete while the write waited; the re-judge under the anchors refuses.
    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain('not_authorized');
    expect(vi.mocked(deleteToolConnection)).toHaveBeenCalledWith(provider, `tool-wait-${route}`);
    expect(vi.mocked(subscribeToolFolder)).not.toHaveBeenCalled();
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.settledAt).not.toBeNull();
    expect(flow?.failureCode).toBe('not_authorized');
    expect(flow?.connectionId).toBeNull();
  });

  it('a membership REVOKED while the write waits on the anchors is refused by the in-tx re-judge — not_authorized, no row, token discarded', async () => {
    // Rook F1 (SEC10 delta on #5590): every other leg stages a platform ADMIN (to isolate the liveness arm),
    // so removing the in-tx requireOrgRole re-judge entirely survived 156/156 — no leg revokes a membership.
    // This leg isolates the MEMBERSHIP arm: the initiator is a plain org ADMIN with no platform role, so
    // only the live membership admits them, and the revoking transaction (the same authority anchors held
    // exclusive, an uncommitted membership soft-delete behind them) commits while the write waits.
    const member = await db.user.create({ data: { githubId: INITIATOR_GITHUB_ID + 97, githubUsername: 'liveness-member' } });
    await db.orgMember.create({ data: { organizationId: orgId, userId: member.id, role: 'ADMIN' } });
    // Signed as the member (roles re-read from the DB at every gate — the token claim is not authority).
    const started = await gql(START(providerEnum), member.id, []);
    expect(started.errors).toBeUndefined();
    const s = started.data!.startConnection as { flowId: string; authorizeUrl: string };
    const opened = await confirmConnect(s.authorizeUrl);
    expect(opened.status).toBe(302);
    const state = new URL(opened.headers.get('location')!).searchParams.get('state')!;
    mockTool(provider, `revoked-${email}`, `tool-revoked-${route}`);

    // The revoking transaction: the SAME authority anchors held EXCLUSIVE, with an UNCOMMITTED
    // soft-delete of the initiator's membership behind them.
    const hold = await holdInTransaction(db, async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'org', id: orgId }, { kind: 'user', id: member.id }], 'exclusive');
      await tx.orgMember.updateMany({ where: { organizationId: orgId, userId: member.id }, data: { deletedAt: new Date() } });
    });

    const dl = deadline(10_000);
    let cb!: Response;
    const racing = (async () => {
      cb = await fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });
    })();
    try {
      // Same property as the deletion leg: the write WAITS on the holder, then re-judges under the anchors.
      await waitBlocked(db, dl, { blockedBy: [hold.pid] });
    } finally {
      hold.release();
    }
    await within(dl, 'callback after the anchor wait', racing);

    // The revocation committed while the write waited; the in-tx membership re-judge refuses.
    expect(cb.status).toBe(200);
    expect(await cb.text()).toContain('not_authorized');
    expect(vi.mocked(deleteToolConnection)).toHaveBeenCalledWith(provider, `tool-revoked-${route}`);
    expect(vi.mocked(subscribeToolFolder)).not.toHaveBeenCalled();
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.settledAt).not.toBeNull();
    expect(flow?.failureCode).toBe('not_authorized');
    expect(flow?.connectionId).toBeNull();
  });

  it('a PROVIDER error whose message happens to be "Forbidden" is an operational fault — connection_failed, logged — not an authority refusal', async () => {
    // Gaia P2 on the #5590 delta: the catch must fold a TYPED denial (a GraphQLError carrying the
    // FORBIDDEN code, the #4971 spelling), never the message text. This try wraps the provider tool
    // call, and a provider error whose text is 'Forbidden' (an HTTP 403 body) classified by text
    // would answer not_authorized AND skip the operational log — a mislabelled, silenced fault.
    const s = await start(providerEnum);
    const opened = await confirmConnect(s.authorizeUrl);
    const state = new URL(opened.headers.get('location')!).searchParams.get('state')!;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.mocked(createToolConnection).mockRejectedValueOnce(new Error('Forbidden'));
      const cb = await fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });
      expect(cb.status).toBe(200);
      const body = await cb.text();
      expect(body).toContain('connection_failed');
      expect(body).not.toContain('not_authorized');
      // An operational fault is logged, never silenced by the authority-refusal arm.
      expect(errSpy).toHaveBeenCalled();
      // Nothing was minted, so nothing is torn down; no row, and the flow keeps its generic fault code.
      expect(vi.mocked(deleteToolConnection)).not.toHaveBeenCalled();
      expect(vi.mocked(subscribeToolFolder)).not.toHaveBeenCalled();
      expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
      const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
      expect(flow?.settledAt).not.toBeNull();
      expect(flow?.failureCode).toBe('connection_failed');
      expect(flow?.connectionId).toBeNull();
    } finally {
      errSpy.mockRestore();
    }
  });

  it('control: a LIVE platform ADMIN with NO membership connects through the platform short-circuit (kills the roles: [] mutant)', async () => {
    // Rook P3-1: every other pin stages an admin who also holds a LIVE membership, so a mutant that hands
    // requireOrgRole `roles: []` still passes through that membership (failing closed, undetected). Here the
    // initiator has NO membership row: only the platform-ADMIN short-circuit admits them — at /start, at the
    // interstitial, at the pre-exchange check and at the in-tx re-judge — so `roles: []` refuses and goes red.
    await db.orgMember.deleteMany({ where: { userId: adminId } });
    const s = await start(providerEnum);
    mockTool(provider, `nomember-${email}`, `tool-nomember-${route}`);
    const cb = await arriveAtCallback(route, s.authorizeUrl);
    expect(cb.status).toBe(200);
    expect(vi.mocked(createToolConnection)).toHaveBeenCalledTimes(1);
    const row = await db.exchangeConnection.findFirstOrThrow({ where: { mailboxEmail: `nomember-${email}` } });
    const flow = await db.connectionFlow.findUnique({ where: { id: s.flowId } });
    expect(flow?.connectionId).toBe(row.id); // the derived status is CONNECTED
    expect(flow?.failureCode).toBeNull();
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

// One PORTAL-origin leg (Jessie's P3 on #5590): the refusal's redirect arm (`exchangeError=not_authorized`)
// shares the catch with the graphql done page, and the fix head's after-exchange refusal is what maps it.
// The route layer is shared by all four providers (the describe.each covers provider breadth); origin
// breadth needs one leg.
describe('#5580 callback initiator liveness (portal origin, ms-exchange)', () => {
  it('an initiator deleted during the exchange is refused on the PORTAL arm too — redirect exchangeError=not_authorized, token discarded, no row', async () => {
    const { provider, route, email } = PROVIDERS[0];
    // The portal start: POST /auth/<route>/start with the initiator's Bearer JWT (origin 'portal', no flow row).
    const startRes = await fetch(`${baseUrl}/auth/${route}/start`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${await signJwt({ sub: adminId, roles: ['ADMIN'] })}`,
      },
      body: JSON.stringify({ orgId }),
    });
    expect(startRes.status).toBe(200);
    const { nonce } = (await startRes.json()) as { nonce: string };
    const opened = await confirmConnect(`${baseUrl}/auth/${route}?nonce=${nonce}`);
    expect(opened.status).toBe(302);
    const state = new URL(opened.headers.get('location')!).searchParams.get('state')!;
    // The deletion commits while the exchange is in flight; the mock then answers with the minted identity.
    vi.mocked(createToolConnection).mockImplementationOnce(async () => {
      await db.user.update({ where: { id: adminId }, data: { deletedAt: new Date() } });
      return {
        id: 'tool-portal',
        provider,
        mailboxEmail: email,
        displayName: email,
      } as Awaited<ReturnType<typeof createToolConnection>>;
    });

    const cb = await fetch(`${baseUrl}/auth/${route}/callback?code=c1&state=${state}`, { redirect: 'manual' });

    // The portal arm answers the SAME generic authority failure as a query parameter on the redirect
    // (the pre-#5590 code echoed err.message here; the refusal now maps to not_authorized like the page does).
    expect(cb.status).toBe(302);
    const loc = new URL(cb.headers.get('location')!);
    expect(loc.searchParams.get('exchangeError')).toBe('not_authorized');
    expect(loc.searchParams.get('provider')).toBe(provider);
    expect(vi.mocked(deleteToolConnection)).toHaveBeenCalledWith(provider, 'tool-portal');
    expect(vi.mocked(subscribeToolFolder)).not.toHaveBeenCalled();
    expect(await db.exchangeConnection.count({ where: { organizationId: orgId } })).toBe(0);
  });
});
