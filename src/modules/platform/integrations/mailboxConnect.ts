/**
 * Mailbox-connect OAuth flow — the ONE implementation of the
 * start-nonce → authorize-redirect → callback trio, mounted once per email
 * provider (Microsoft, Gmail). Extracted verbatim from the Microsoft block
 * in server.ts (#580) so the second provider cannot drift from the review
 * fixes baked into the first (#477 nonce handoff, both #506 org-ADMIN
 * gates, superseded-connection teardown, ownership transfer + soft-delete
 * revival, orphaned-tool-connection cleanup).
 *
 * Per provider, the config supplies only the user-facing OAuth pieces
 * (authorize URL, redirect URI) and the emailClient dispatch key — the
 * provider tool holds the client secret and does the code exchange.
 */
import type { PrismaClient, Role } from '../../../generated/prisma/index.js';
import crypto from 'crypto';
import { buildAuthRateAdmission } from '../../auth/auth/authRate.js';
import express, { type Express, type Response } from 'express';
import { GraphQLError } from 'graphql';
import {
  EXCHANGE_START_TTL_MS,
  connectInterstitialToken,
  connectInterstitialTokenValid,
  issueExchangeStartNonce,
  peekExchangeStartNonce,
  redeemExchangeStartNonce,
  type ExchangeStartOrigin,
} from '../../auth/auth/authHandoff.js';
import { verifyAuthenticatedJwt } from '../../auth/auth/index.js';
import { getCurrentUserRoles } from '../../auth/middleware/auth.js';
import { authorizationDenied, AUTHORIZATION_DENIED_CODE } from '../../auth/lib/auth/authorizationDenied.js';
import { lockAuthorityAnchors } from '../../auth/lib/auth/authorityAnchors.js';
import { requireOrgRole } from '../../core/api/graphql/schema/resolvers.helpers.js';
import { createToolConnection, deleteToolConnection, subscribeToolFolder } from '../lib/emailClient.js';
import { db } from '../../../shared/integrations/db/client.js';
import { faultRequestId, logInternalFault, respondInternalFault } from '../../../shared/lib/internalFault.js';
import { collapseLineBreaks } from '../../../shared/lib/collapseLineBreaks.js';
import { isPortalPath, portalPathOrRoot } from '../../auth/integrations/portalRedirect.js';

export interface MailboxConnectConfig {
  /** emailClient PROVIDER_TOOLS key; stored on ExchangeConnection.provider. */
  provider: string;
  /** Route segment: /auth/<routeName>/start, /auth/<routeName>, /auth/<routeName>/callback. */
  routeName: string;
  /**
   * Build the provider's authorize URL for a state value. The second argument is the #2948 account
   * hint (present only on the Google providers, only when the start verified it): appended as the
   * provider's account-hint parameter (`login_hint`). A provider that cannot use a hint simply
   * never receives one — the start refuses it first.
   */
  buildAuthUrl: (state: string, loginHint?: string) => string;
  /** The registered redirect URI — the tool's token exchange repeats it verbatim. */
  getRedirectUri: () => string;
  /** Log prefix, e.g. `microsoft-oauth`. */
  logPrefix: string;
  /**
   * When false, the start/redirect routes answer 503 instead of redirecting
   * to a misconfigured provider (#582 posture). Checked BEFORE the nonce is
   * redeemed so a retry after configuration still works. Required so every
   * provider fails the same way — an unset client id must never surface as
   * an unhandled throw inside the authorize redirect.
   */
  isConfigured: () => boolean;
  /**
   * Whether the callback subscribes the connection's inbox to the provider
   * event plane (default true — the email tools). Providers whose tool has
   * no folder-subscription surface (hadrontool-google-cal: calendar, no
   * event plane in v1) set false so every connect doesn't log a spurious
   * best-effort failure.
   */
  subscribeInbox?: boolean;
  /**
   * #2948 (rulings 0155/0156): this provider's start accepts an optional account hint and passes
   * it to the provider as `login_hint` — the Google providers (gmail, google-cal, google-drive),
   * whose accounts are shared across their services. A hint on any other provider is refused with
   * the same typed 400 as an out-of-scope hint: silently ignoring it would hand the caller a full
   * account picker they asked to skip.
   */
  acceptsLoginHint?: boolean;
}

/** The provider's connect flow is not configured on this server (REST 503, GraphQL CONNECTION_PROVIDER_NOT_CONFIGURED). */
export class ConnectProviderNotConfiguredError extends Error {
  constructor(public readonly provider: string) {
    super(`${provider} connections are not configured on this server`);
    this.name = 'ConnectProviderNotConfiguredError';
  }
}

/**
 * #2948 (ruling 0156): the account hint was refused at the start — malformed, on a provider that
 * takes no hint, or not the `mailboxEmail` of a live Google connection the CALLER holds in THAT
 * org. One refusal for every cause (REST 400 `{ error: 'invalid_account_hint' }`), raised BEFORE
 * any nonce or flow row exists, so it answers nothing about which check failed or whether the
 * address is connected for anyone else.
 */
export class ConnectAccountHintRefusedError extends Error {
  constructor() {
    super('invalid_account_hint');
    this.name = 'ConnectAccountHintRefusedError';
  }
}

/** The providers whose accounts are shared across Google services — the hint's scope (ruling 0156). */
const GOOGLE_LOGIN_HINT_PROVIDERS = ['gmail', 'google-cal', 'google-drive'];

/** RFC-adjacent shape + length bound: the real gate is equality with a connected mailboxEmail; this keeps garbage out of the check. */
const HINT_EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * #2948: judge an account hint against the caller's own connections. Accepted only when it equals
 * the `mailboxEmail` of a LIVE connection (soft-deleted counts as missing, cor:dmo:080:04) with a
 * Google provider that the caller holds in this org. Anything else is the one
 * {@link ConnectAccountHintRefusedError} — same answer for a malformed value, a stranger's
 * address, another member's connected address and the caller's own address in another org.
 * Returns the validated hint (a string, by construction).
 */
async function judgeAccountHint(
  cfg: MailboxConnectConfig,
  args: { userId: string; orgId: string },
  hint: unknown,
): Promise<string> {
  if (typeof hint !== 'string' || hint === '' || hint.length > 254 || !HINT_EMAIL_PATTERN.test(hint)) {
    throw new ConnectAccountHintRefusedError();
  }
  if (!cfg.acceptsLoginHint) throw new ConnectAccountHintRefusedError();
  const own = await db.exchangeConnection.findFirst({
    where: {
      userId: args.userId,
      organizationId: args.orgId,
      mailboxEmail: hint,
      provider: { in: GOOGLE_LOGIN_HINT_PROVIDERS },
      deletedAt: null,
    },
    select: { id: true },
  });
  if (!own) throw new ConnectAccountHintRefusedError();
  return hint;
}

const connectProviders = new Map<string, MailboxConnectConfig>();

/** The mounted connect flow for an emailClient provider key, or undefined when none is mounted. */
export function getConnectProvider(provider: string): MailboxConnectConfig | undefined {
  return connectProviders.get(provider);
}

export interface ConnectStart {
  nonce: string;
  expiresAt: Date;
  /** #2913: the flow id a GraphQL start returns; null for a portal start (it has no flow to find). */
  flowId: string | null;
}

/** How long a flow id resolves, from its start (cor:dmo:080:04, V12): longer than the 2-minute link on purpose. */
export const CONNECTION_FLOW_TTL_MS = 60 * 60 * 1000;
/** Flow rows are kept a day past their hour, then swept by the next start; nothing reads them after the hour. */
const CONNECTION_FLOW_RETENTION_MS = 24 * 60 * 60 * 1000;
/**
 * The callback's connection upsert may WAIT on the org+user authority anchors while a concurrent account
 * deletion holds them exclusive (deleteUserAccount's own transaction, #5590's in-tx re-judge). Prisma's
 * default interactive-transaction timeout is 5 s — shorter than a deletion in flight — which would abort
 * the connect as `connection_failed` instead of waiting the deletion out and re-judging under it. The wait
 * is the only leg this window adds; nothing else in the transaction stretches with it.
 */
const CONNECT_TX_TIMEOUT_MS = 30_000;

/** Where a settle writes: the shared client, or the transaction that also records the connection. */
type FlowWriter = Pick<typeof db, 'connectionFlow'>;

/**
 * Settle a flow once: the guard is the unsettled row, so a replayed callback or a second outcome changes nothing.
 * Inside a transaction (`client` given) a failed write throws, so the connection it would have announced is rolled
 * back with it. Outside one, a failed write is retried once and then logged: the browser already has its answer.
 */
async function settleConnectionFlow(
  flowId: string | null | undefined,
  outcome: { connectionId: string } | { failureCode: string },
  client?: FlowWriter,
): Promise<void> {
  if (!flowId) return;
  const write = () =>
    (client ?? db).connectionFlow.updateMany({
      where: { id: flowId, settledAt: null },
      data: { ...outcome, settledAt: new Date() },
    });
  if (client) {
    await write();
    return;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await write();
      return;
    } catch (err) {
      if (attempt === 1) console.error('connection flow settle failed:', err instanceof Error ? err.message : err);
    }
  }
}

/**
 * The ONE start of a mailbox/calendar/Drive connect flow (#477, #506, #2897), shared by `POST /auth/{provider}/start`
 * and the GraphQL `startConnection`: the caller must be an ADMIN of the org (#506), the provider must be configured,
 * and the result is a single-use, short-TTL nonce bound to this provider. The caller has already authenticated the
 * principal; this decides what that principal may start.
 *
 * Role first, configuration second: a caller who may not connect in this org learns nothing about whether the
 * provider is configured. Throws the org gate's own error, or {@link ConnectProviderNotConfiguredError}.
 */
export async function issueConnectStart(
  cfg: MailboxConnectConfig,
  args: {
    userId: string;
    roles: Role[] | undefined;
    orgId: string;
    redirect: string;
    origin: ExchangeStartOrigin;
    /**
     * #2948: the optional account hint, exactly as the caller sent it (undefined/null/'' mean no
     * hint). Judged BEFORE the flow row or the nonce exists: a refused hint writes nothing.
     */
    accountHint?: unknown;
  },
): Promise<ConnectStart> {
  await requireOrgRole({ db, userId: args.userId, roles: args.roles }, args.orgId, 'ADMIN');
  if (!cfg.isConfigured()) throw new ConnectProviderNotConfiguredError(cfg.routeName);
  // #2948: role first, configuration second, the hint third — a caller who may not connect in
  // this org learns nothing about the hint rules, and a refused hint writes no row of any kind.
  const loginHint =
    args.accountHint === undefined || args.accountHint === null || args.accountHint === ''
      ? undefined
      : await judgeAccountHint(cfg, args, args.accountHint);
  const issuedAt = Date.now();
  // #2913: a GraphQL start also opens the flow row its caller will read. Created before the nonce, so a nonce that
  // exists always names a flow that does. Expired rows are swept here, never on a read (a read writes nothing).
  let flowId: string | null = null;
  if (args.origin === 'graphql') {
    flowId = crypto.randomBytes(16).toString('hex');
    await db.connectionFlow.deleteMany({ where: { startedAt: { lt: new Date(issuedAt - CONNECTION_FLOW_RETENTION_MS) } } });
    await db.connectionFlow.create({
      data: { id: flowId, userId: args.userId, organizationId: args.orgId, provider: cfg.provider },
    });
  }
  const nonce = await issueExchangeStartNonce({
    userId: args.userId,
    orgId: args.orgId,
    redirect: args.redirect,
    provider: cfg.provider,
    origin: args.origin,
    flowId: flowId ?? undefined,
    loginHint,
  });
  return { nonce, expiresAt: new Date(issuedAt + EXCHANGE_START_TTL_MS), flowId };
}

const PROVIDER_LABELS: Record<string, string> = {
  'ms-exchange': 'Microsoft 365',
  gmail: 'Gmail',
  'google-cal': 'Google Calendar',
  'google-drive': 'Google Drive',
};

/** RFC 6749 §4.1.2.1 and OIDC error codes; anything else a provider sends is shown as `provider_error`. */
const STABLE_PROVIDER_ERRORS = new Set([
  'access_denied',
  'invalid_request',
  'unauthorized_client',
  'unsupported_response_type',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'interaction_required',
  'login_required',
  'consent_required',
]);

/** The Arabic letter mark (U+061C), LRM, RLM, the embeddings and overrides (U+202A-U+202E) and the isolates (U+2066-U+2069). */
const BIDI_FORMAT_CHARACTERS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** The longest provider `error` value the callback logs, in characters (code points); stated in #5770. */
export const PROVIDER_ERROR_LOG_MAX = 200;

/**
 * #5770 (cor:api:260:01): the log form of an unmapped provider `error` query value — caller-typed text, so it is made
 * safe before it reaches the log. A repeated parameter arrives as an array (or, with bracket syntax, an object), so a
 * non-string is serialized as JSON instead of failing the callback; anything JSON cannot serialize becomes a constant.
 * Control characters (C0, DEL, C1, U+2028/U+2029) collapse to a space through the shared `collapseLineBreaks`, so the
 * value cannot plant a log line of its own, and bidi format characters collapse the same way; then it is cut at {@link PROVIDER_ERROR_LOG_MAX} code points (never inside a
 * surrogate pair). `sanitizedCodePointLength` is the length, in code points, of the serialized and sanitized value
 * before the cut.
 */
export function providerErrorForLog(value: string | string[] | Record<string, unknown>): {
  error: string;
  sanitizedCodePointLength: number;
  truncated: boolean;
} {
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value) ?? '[unserializable]';
    } catch {
      text = '[unserializable]';
    }
  }
  // Bidi format characters cannot plant a line but can visually reorder the value in a log viewer (SEC F2): spaces too.
  const points = Array.from(collapseLineBreaks(text).replace(BIDI_FORMAT_CHARACTERS, ' '));
  return {
    error: points.slice(0, PROVIDER_ERROR_LOG_MAX).join(''),
    sanitizedCodePointLength: points.length,
    truncated: points.length > PROVIDER_ERROR_LOG_MAX,
  };
}

/** The request id this response carries in `X-Request-Id` (set on arrival), or a fresh one outside a request. */
function callbackRequestId(res: Response): string {
  return typeof res.locals?.requestId === 'string' ? res.locals.requestId : faultRequestId();
}

const escapeHtml = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/**
 * The server-hosted end of a flow started from GraphQL (#2897): plain HTML with no portal dependency. Success names
 * the provider and the org; the error form shows only a generic sentence and a stable code, never provider text, a
 * thrown message or a token. The CLI confirms by listing connections, so this page is informational.
 */
function sendConnectDonePage(
  res: Response,
  page: { provider: string; ok: true; orgName: string | null } | { provider: string; ok: false; code: string },
): void {
  const label = escapeHtml(PROVIDER_LABELS[page.provider] ?? page.provider);
  const body = page.ok
    ? `<h1>${label} connected</h1><p>${page.orgName ? `Connected to <strong>${escapeHtml(page.orgName)}</strong>. ` : ''}You can close this tab and return to the terminal.</p>`
    : `<h1>${label} was not connected</h1><p>The connection could not be completed. You can close this tab and return to the terminal.</p><p>Error code: <code>${escapeHtml(page.code)}</code></p>`;
  res
    .status(200)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    })
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${label}</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}code{background:#eee;padding:0 .25rem}</style></head><body>${body}</body></html>`,
    );
}

const BINDING_COOKIE = 'hadron_connect_bind';
const BINDING_PATTERN = /^[0-9a-f]{32}$/;

/** The browser-binding value a request carries, or null (absent or malformed). Cookies are parsed by hand: no parser is mounted. */
function readBindingCookie(header: string | undefined): string | null {
  for (const part of (header ?? '').split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name === BINDING_COOKIE) {
      const value = rest.join('=');
      return BINDING_PATTERN.test(value) ? value : null;
    }
  }
  return null;
}

/**
 * The connect confirmation page (#2908): server-hosted HTML naming the provider, the organization and who asked, with
 * one Continue button that POSTs the nonce and a per-page token back. Every interpolated value is escaped. No
 * `form-action` directive: Chromium enforces it on the whole redirect chain after the POST, which ends at the provider.
 */
function sendConnectConfirmPage(
  res: Response,
  page: { provider: string; action: string; nonce: string; token: string; binding: string; orgName: string; initiator: string },
): void {
  const label = escapeHtml(PROVIDER_LABELS[page.provider] ?? page.provider);
  res
    .status(200)
    .set({
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      'X-Frame-Options': 'DENY',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      // Strict: the confirming POST is same-site from this very page, and a cross-site form post must not carry it.
      'Set-Cookie': `${BINDING_COOKIE}=${page.binding}; Path=${page.action}; Max-Age=${Math.ceil(EXCHANGE_START_TTL_MS / 1000)}; HttpOnly; SameSite=Strict${(process.env.BASE_URL ?? '').startsWith('https://') ? '; Secure' : ''}`,
    })
    .send(
      `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect ${label}</title><style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5}button{font:inherit;padding:.5rem 1rem}</style></head><body><h1>Connect ${label}</h1><p><strong>${escapeHtml(page.initiator)}</strong> asked to connect ${label} to <strong>${escapeHtml(page.orgName)}</strong>.</p><p>Continue only if you expect this. You will be sent to ${label} to sign in and approve.</p><form method="post" action="${escapeHtml(page.action)}"><input type="hidden" name="nonce" value="${escapeHtml(page.nonce)}"><input type="hidden" name="token" value="${escapeHtml(page.token)}"><button type="submit">Continue</button></form></body></html>`,
    );
}

/** Mount the three mailbox-connect routes for one provider. */
export function mountMailboxConnectRoutes(app: Express, cfg: MailboxConnectConfig): void {
  connectProviders.set(cfg.provider, cfg);
  const authRate = buildAuthRateAdmission(db, { protocol: 'rest', credential: 'none', form: 'json' });
  const startAuthRate = buildAuthRateAdmission(db, { protocol: 'rest', credential: 'bearer', form: 'json' });
  const pendingStates = new Map<
    string,
    { orgId: string; userId: string; redirect: string; origin: ExchangeStartOrigin; flowId: string | null; expiresAt: number }
  >();

  // #477 Sink 2 — mailbox-connect OAuth start. The portal calls this
  // server-to-server (Bearer-authed, NOT a browser redirect) and gets back a
  // single-use, short-TTL nonce. The 30-day JWT authenticates the initiating
  // user HERE, over a header on a server-to-server POST — it never rides in
  // the browser redirect URL (where it would land in access logs + history).
  app.post(`/auth/${cfg.routeName}/start`, startAuthRate, async (req, res) => {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      res.status(401).json({ error: 'No token provided' });
      return;
    }
    let userId: string;
    let roles: Role[] | undefined;
    try {
      const payload = await verifyAuthenticatedJwt(authHeader.slice(7), db);
      // Admin impersonation: read-only sessions cannot start a mailbox
      // connection (a state-changing OAuth flow as the target).
      if (payload.imp) {
        res.status(401).json({ error: 'Impersonation tokens are not accepted here' });
        return;
      }
      // A subject that is not a non-empty string would make the liveness read below match anything (Prisma drops an undefined filter).
      if (typeof payload.sub !== 'string' || payload.sub === '') throw new Error('bad subject');
      userId = payload.sub;
    } catch {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }
    // #5572 (cor:aut:020:03, "Immediate credential cutoff"): the subject is judged against the database before anything is minted,
    // by the shared check `resolveJwt` and the MCP boundary use. A soft-deleted user (null) and an unknown subject get the bad-token
    // answer; a live user's roles are read from the row, never from the token's claim, so a demotion cuts off at once. A failed read
    // is NOT that answer (the account's state is unknown): it is a 500 that mints nothing.
    let current: Role[] | null;
    try {
      current = await getCurrentUserRoles(db, { userId });
    } catch {
      console.error('mailbox_connect.liveness_read_failed');
      res.status(500).json({ error: 'Could not verify the account' });
      return;
    }
    if (current === null) {
      res.status(401).json({ error: 'Invalid or expired token' });
      return;
    }
    roles = current;

    if (!cfg.isConfigured()) {
      res.status(503).json({ error: `${cfg.routeName} connections are not configured on this server` });
      return;
    }

    const body = (req.body ?? {}) as { orgId?: unknown; redirect?: unknown; accountHint?: unknown };
    const orgId = typeof body.orgId === 'string' ? body.orgId : '';
    if (!orgId) {
      res.status(400).json({ error: 'orgId is required' });
      return;
    }
    // #2909: the value lands in the callback's browser redirect, so it must be a path inside the portal. Refused
    // before the org gate and before any nonce exists. Omitted or empty keeps meaning the portal root.
    const provided = body.redirect === undefined || body.redirect === null || body.redirect === '' ? '/' : body.redirect;
    if (!isPortalPath(provided, process.env.FRONTEND_URL || 'http://localhost:5173')) {
      res.status(400).json({ error: 'redirect must be a path inside the portal, such as /app/dashboard' });
      return;
    }
    const redirect = provided;

    // #506: the Bearer JWT authenticates the caller but says nothing about
    // which org they may act on. Without this gate any authenticated user
    // could attach their own mailbox to an ARBITRARY org (the nonce carries
    // orgId straight to the callback's ExchangeConnection upsert). Require
    // org ADMIN — the same role deleteExchangeConnection enforces.
    // requireOrgRole short-circuits for platform ADMIN/OWNER and rejects
    // revoked (soft-deleted) members. The gate and the provider-bound nonce
    // are the shared start (#2897), the same one GraphQL `startConnection` uses.
    try {
      const { nonce } = await issueConnectStart(cfg, { userId, roles, orgId, redirect, origin: 'portal', accountHint: body.accountHint });
      res.json({ nonce });
    } catch (err) {
      if (err instanceof ConnectProviderNotConfiguredError) {
        res.status(503).json({ error: `${cfg.routeName} connections are not configured on this server` });
        return;
      }
      // #2948 (ruling 0156): one typed 400 for every out-of-scope hint, raised before any nonce
      // existed — the answer says nothing about which check failed.
      if (err instanceof ConnectAccountHintRefusedError) {
        res.status(400).json({ error: 'invalid_account_hint' });
        return;
      }
      // Only the explicit authorization failure is a 403 — an unexpected
      // fault (DB outage, transient Prisma error) must surface as 500, not
      // masquerade as "not an admin" (PR-509 Copilot review).
      if (err instanceof Error && err.message === 'Forbidden') {
        res.status(403).json({ error: 'Forbidden: you must be an admin of this organization.' });
        return;
      }
      respondInternalFault(res, `${cfg.routeName}/start`, err);
    }
  });

  // One refusal for every shape (unknown, expired, redeemed, wrong provider, deleted org or user, ex-admin): same
  // status, body and headers, so the response says nothing about which one it was.
  const refuseNonce = (res: Response): void => {
    res.status(400).json({ error: 'Invalid or expired nonce' });
  };

  /**
   * Whether the nonce's initiator may still connect into its org, judged BEFORE anything is consumed or shown (#506
   * again: authority can narrow between start and the browser arriving). Returns what the page names, or null.
   */
  const judgeNonce = async (
    started: { userId: string; orgId: string },
  ): Promise<{ orgName: string; initiator: string } | null> => {
    const [initiator, org] = await Promise.all([
      db.user.findFirst({
        where: { id: started.userId, deletedAt: null },
        select: { roles: true, name: true, handle: true },
      }),
      db.organization.findFirst({ where: { id: started.orgId, deletedAt: null }, select: { name: true } }),
    ]);
    if (!initiator || !org) return null;
    try {
      await requireOrgRole(
        { db, userId: started.userId, roles: initiator.roles },
        started.orgId,
        'ADMIN',
      );
    } catch (err) {
      if (err instanceof Error && err.message === 'Forbidden') return null;
      throw err;
    }
    return { orgName: org.name, initiator: initiator.name?.trim() || `@${initiator.handle}` };
  };

  // #2908: opening the link is a read. The browser arrives with a single-use nonce (minted by POST
  // /auth/<provider>/start or GraphQL `startConnection`); this page names the organization and who asked, and the
  // person confirms with a button. A link preview or a prefetch that only GETs consumes nothing and starts nothing.
  app.get(`/auth/${cfg.routeName}`, authRate, async (req, res) => {
    const nonce = typeof req.query.nonce === 'string' ? req.query.nonce : undefined;
    if (!nonce) {
      res.status(400).json({ error: 'Missing nonce' });
      return;
    }
    if (!cfg.isConfigured()) {
      res.status(503).json({ error: `${cfg.routeName} connections are not configured on this server` });
      return;
    }
    try {
      const started = await peekExchangeStartNonce(nonce, cfg.provider);
      const who = started ? await judgeNonce(started) : null;
      if (!who) {
        refuseNonce(res);
        return;
      }
      // A second tab in the same browser reuses the binding, so the first page's token keeps working.
      const binding = readBindingCookie(req.headers.cookie) ?? crypto.randomBytes(16).toString('hex');
      sendConnectConfirmPage(res, {
        provider: cfg.provider,
        action: `/auth/${cfg.routeName}`,
        nonce,
        token: connectInterstitialToken(cfg.provider, nonce, binding),
        binding,
        orgName: who.orgName,
        initiator: who.initiator,
      });
    } catch (err) {
      respondInternalFault(res, `${cfg.routeName}/confirm`, err);
    }
  });

  app.post(`/auth/${cfg.routeName}`, authRate, express.urlencoded({ extended: false }), async (req, res) => {
    const body = (req.body ?? {}) as { nonce?: unknown; token?: unknown };
    const nonce = typeof body.nonce === 'string' ? body.nonce : undefined;
    if (!nonce) {
      res.status(400).json({ error: 'Missing nonce' });
      return;
    }
    if (!cfg.isConfigured()) {
      res.status(503).json({ error: `${cfg.routeName} connections are not configured on this server` });
      return;
    }
    let started: Awaited<ReturnType<typeof redeemExchangeStartNonce>>;
    try {
      // A wrong or missing token or browser binding, or an initiator who may no longer connect, is refused before the claim, so it
      // does not burn a nonce the right page could still use.
      const binding = readBindingCookie(req.headers.cookie);
      if (!binding || !connectInterstitialTokenValid(cfg.provider, nonce, binding, body.token)) {
        refuseNonce(res);
        return;
      }
      const peeked = await peekExchangeStartNonce(nonce, cfg.provider);
      if (!peeked || !(await judgeNonce(peeked))) {
        refuseNonce(res);
        return;
      }
      started = await redeemExchangeStartNonce(nonce, cfg.provider);
    } catch (err) {
      respondInternalFault(res, `${cfg.routeName}/confirm`, err);
      return;
    }
    if (!started) {
      refuseNonce(res);
      return;
    }

    // Evict expired pending states — abandoned consent screens would
    // otherwise grow the map unboundedly (the sibling login flows prune the
    // same way).
    const now = Date.now();
    const evicted: string[] = [];
    for (const [key, value] of pendingStates) {
      if (value.expiresAt < now) {
        pendingStates.delete(key);
        // An evicted state can never reach its callback, so a GraphQL flow riding on it ends here, not at PENDING.
        if (value.origin === 'graphql' && value.flowId) evicted.push(value.flowId);
      }
    }
    for (const flowId of evicted) await settleConnectionFlow(flowId, { failureCode: 'state_expired' });

    const state = crypto.randomBytes(16).toString('hex');
    pendingStates.set(state, {
      orgId: started.orgId,
      userId: started.userId,
      redirect: started.redirect,
      origin: started.origin,
      flowId: started.flowId,
      expiresAt: Date.now() + 10 * 60 * 1000,
    });

    // #2948: the hint's ONLY URL appearance is this provider redirect (Google's login_hint); it
    // rode the DB-backed nonce here and rides nothing else.
    res.redirect(cfg.buildAuthUrl(state, started.loginHint ?? undefined));
  });

  app.get(`/auth/${cfg.routeName}/callback`, authRate, async (req, res) => {
    const { code, state, error: oauthError } = req.query as {
      code?: string;
      state?: string;
      // A repeated `error` parameter arrives as an array (#5770): only ever compared against the stable set or logged
      // through providerErrorForLog, never used as a string.
      error?: unknown;
    };

    const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:5173';

    if (oauthError) {
      const stable = typeof oauthError === 'string' && STABLE_PROVIDER_ERRORS.has(oauthError) ? oauthError : null;
      // A refused flow consumes its state too, so it cannot be replayed into a success. #2897: the origin lives on
      // the pending state, so a GraphQL-started flow ends on the server page instead of the portal.
      const refused = state ? pendingStates.get(state) : undefined;
      if (state) pendingStates.delete(state);
      if (stable === null && refused && refused.expiresAt >= Date.now()) {
        // #5770 (cor:api:260:01): the caller sees `provider_error`; the value goes to the log, made safe, and nothing
        // else from the query (not `code`, not `state`). Only for a known, live pending state, so a request that names
        // no flow (missing, unknown, expired or replayed state) cannot write to the log at all. A provider's own error
        // is not our fault, so a warning, not an internal_fault line. ONE serialized line: an object argument would be
        // rendered by the console's inspector, which can break it across lines.
        // eslint-disable-next-line no-console
        console.warn(
          `[${cfg.logPrefix}] provider_error_unmapped ${JSON.stringify({
            requestId: callbackRequestId(res),
            site: `${cfg.routeName}/callback`,
            ...providerErrorForLog(oauthError as string | string[] | Record<string, unknown>),
          })}`,
        );
      }
      if (refused?.origin === 'graphql') {
        const failureCode = stable ?? 'provider_error';
        await settleConnectionFlow(refused.flowId, { failureCode });
        sendConnectDonePage(res, { provider: cfg.provider, ok: false, code: failureCode });
        return;
      }
      // #5612 (cor:api:260:01): a stable code, never the caller-typed value, the same mapping the graphql arm uses.
      const errorUrl = new URL('/app/dashboard', frontendUrl);
      errorUrl.searchParams.set('exchangeError', stable ?? 'provider_error');
      errorUrl.searchParams.set('provider', cfg.provider);
      res.redirect(errorUrl.toString());
      return;
    }

    if (!code || !state) {
      res.status(400).json({ error: 'Missing code or state' });
      return;
    }

    const pending = pendingStates.get(state);
    pendingStates.delete(state);

    if (pending && pending.expiresAt < Date.now() && pending.origin === 'graphql') {
      // A known state that ran out is consumed and can never finish, so its flow ends here instead of reading
      // PENDING until its hour is up. An unknown state names no flow and settles nothing.
      await settleConnectionFlow(pending.flowId, { failureCode: 'state_expired' });
    }
    if (!pending || pending.expiresAt < Date.now()) {
      res.status(400).json({ error: 'Invalid or expired state' });
      return;
    }

    // #506 defense-in-depth: /start already gated on org ADMIN, but authority
    // can narrow during the OAuth round-trip (the ~2-min nonce window — e.g.
    // the user's membership is revoked, or the account itself is deleted).
    // Re-verify before writing the connection. Roles aren't carried on this
    // browser redirect, so fetch them for requireOrgRole's platform-admin
    // short-circuit.
    try {
      // #5580 (cor:aut:020:03, "immediate for every credential kind"): judge the
      // initiator's LIVENESS with the shared deleted-user check — the same read
      // #5572 puts on /start — not a bespoke one. The old findUnique had no
      // deletedAt filter, so a soft-deleted initiator's RETAINED roles reached
      // requireOrgRole's platform-admin short-circuit, and a platform admin
      // deleted mid-flow still connected (Rook P3-3 on #5576). `null` IS the
      // deleted user: no authority at the callback, and refused here — BEFORE
      // the code exchange, so no token is exchanged or kept and nothing is
      // persisted (the FIT's binding guidance). The membership arm of
      // requireOrgRole is not the liveness check: a deleted initiator may
      // still hold a live membership row.
      const roles = await getCurrentUserRoles(db, { userId: pending.userId });
      if (roles === null) throw authorizationDenied();
      await requireOrgRole(
        {
          db,
          userId: pending.userId,
          roles,
        },
        pending.orgId,
        'ADMIN',
      );
    } catch (err) {
      // Distinguish the authorization failure from an operational fault so a
      // DB outage doesn't masquerade as "not authorized" (PR-509 Copilot
      // review).
      const forbidden = err instanceof Error && err.message === 'Forbidden';
      // #5770: an operational fault goes through the shared fault log with the request id; a refusal logs nothing.
      if (!forbidden) logInternalFault(cfg.logPrefix, `${cfg.routeName}/callback/re-check`, callbackRequestId(res), err);
      if (pending.origin === 'graphql') {
        const failureCode = forbidden ? 'not_authorized' : 'server_error';
        await settleConnectionFlow(pending.flowId, { failureCode });
        sendConnectDonePage(res, { provider: cfg.provider, ok: false, code: failureCode });
        return;
      }
      const errorUrl = new URL('/app/dashboard', frontendUrl);
      errorUrl.searchParams.set('exchangeError', forbidden ? 'not_authorized' : 'server_error');
      errorUrl.searchParams.set('provider', cfg.provider);
      res.redirect(errorUrl.toString());
      return;
    }

    // #396: core does NOT exchange the code — the provider tool holds the
    // client secret. Forward the code (with the SAME redirect URI the
    // authorize URL carried); the tool exchanges it, derives the mailbox
    // identity, stores the encrypted refresh token, and returns the identity
    // (shape-validated by emailClient). Core stores only that identity.
    let identity: Awaited<ReturnType<typeof createToolConnection>> | undefined;
    try {
      identity = await createToolConnection(cfg.provider, {
        code,
        redirectUri: cfg.getRedirectUri(),
      });

      // Reconnecting an existing connection mints a NEW tool connection;
      // tear down the superseded one so it doesn't keep a live token +
      // subscriptions on the tool side. Fire-and-forget (never throws) —
      // the browser redirect must not wait on the tool. The key is
      // PROVIDER-SCOPED: a calendar connect for an address that already has
      // a mail connection (same Google account) must never tear down or
      // overwrite the mail row (PR-638 Codex P1).
      const existing = await db.exchangeConnection.findUnique({
        where: {
          organizationId_provider_mailboxEmail: {
            organizationId: pending.orgId,
            provider: cfg.provider,
            mailboxEmail: identity.mailboxEmail,
          },
        },
        select: { toolConnectionId: true, provider: true },
      });
      // Its teardown waits for the commit below: a rollback keeps the row on this old tool connection.
      const superseded =
        existing?.toolConnectionId && existing.toolConnectionId !== identity.id
          ? { provider: existing.provider, id: existing.toolConnectionId }
          : null;

      const minted = identity;
      const connection = await db.$transaction(async (tx) => {
        // #5580 SEC10 (Rook P2-1 on #5590): the re-check above is a once-only judgement, and the tool exchange
        // between it and this write is an external call — an account deletion can commit while it is in flight,
        // its own connection sweep already run. Re-judge INSIDE the write's transaction, under the same org+user
        // authority anchors a deletion holds EXCLUSIVE (deleteUserAccount), so either the deletion committed
        // first (this re-check sees the tombstone and refuses — no ExchangeConnection row, and the catch below
        // discards the exchanged token, the FIT's two arms) or it waits for this write to commit and its sweep
        // sees the row. SHARED: two concurrent connects for one org may proceed together. The gates run on the
        // transaction client (`tx`), never the request's `db` — the same rule withAuthorizedTx states.
        await lockAuthorityAnchors(tx, [
          { kind: 'org', id: pending.orgId },
          { kind: 'user', id: pending.userId },
        ], 'shared');
        // The shared gates declare `db: PrismaClient`; a Prisma transaction client is the same runtime
        // object minus the denied admin methods ($disconnect and kin), none of which the gates touch —
        // so one documented cast here, at the boundary (Gaia P3 on the #5590 delta). The alternative,
        // narrowing the gates' own signatures to `Pick<Prisma.TransactionClient, …>` workerName-style,
        // is a production change in the gates' files, outside this delta.
        const txDb = tx as unknown as PrismaClient;
        const freshRoles = await getCurrentUserRoles(txDb, { userId: pending.userId });
        if (freshRoles === null) throw authorizationDenied();
        await requireOrgRole(
          { db: txDb, userId: pending.userId, roles: freshRoles },
          pending.orgId,
          'ADMIN',
        );
        const row = await tx.exchangeConnection.upsert({
          where: {
            organizationId_provider_mailboxEmail: {
              organizationId: pending.orgId,
              provider: cfg.provider,
              mailboxEmail: minted.mailboxEmail,
            },
          },
          create: {
            organizationId: pending.orgId,
            userId: pending.userId,
            mailboxEmail: minted.mailboxEmail,
            displayName: minted.displayName,
            provider: minted.provider,
            toolConnectionId: minted.id,
            syncStatus: 'OK',
            lastSyncAt: new Date(),
            createdBy: pending.userId,
          },
          update: {
            displayName: minted.displayName,
            provider: minted.provider,
            toolConnectionId: minted.id,
            // Reconnect transfers OWNERSHIP: mail operations are owner-only,
            // and the initiator just proved control of the mailbox via OAuth
            // (and passed the #506 org-ADMIN gate). Without this, a reconnect
            // by a different user would strand the row on the old owner.
            userId: pending.userId,
            // A reconnect also REVIVES a previously-disconnected row —
            // otherwise the flow reports success while the row stays
            // soft-deleted and invisible.
            deletedAt: null,
            deletedBy: null,
            // The legacy core-held token (if any) is superseded by the tool's.
            refreshTokenEncrypted: null,
            syncStatus: 'OK',
            lastSyncAt: new Date(),
            lastError: null,
            updatedBy: pending.userId,
          },
        });
        // The flow settles in the same transaction as the connection it announces: both land or neither does.
        if (pending.origin === 'graphql') await settleConnectionFlow(pending.flowId, { connectionId: row.id }, tx);
        return row;
      }, { timeout: CONNECT_TX_TIMEOUT_MS });

      if (superseded) void deleteToolConnection(superseded.provider, superseded.id);

      // Subscribe the inbox to provider change notifications (the event
      // plane). Best-effort: until the tool's public ingress route is
      // configured this fails, and the connection is still fully usable for
      // request/reply operations. Skipped for providers without a
      // folder-subscription surface (subscribeInbox: false).
      if (cfg.subscribeInbox !== false) {
        subscribeToolFolder(identity.provider, identity.id, 'inbox').catch((err) => {
          console.log(
            `[${cfg.logPrefix}] inbox subscription not created for ${identity!.mailboxEmail} (event plane off?): ${err instanceof Error ? err.message : err}`,
          );
        });
      }

      console.log(
        `[${cfg.logPrefix}] Connected ${cfg.provider} for ${identity.mailboxEmail} → org ${pending.orgId} (tool connection ${identity.id})`,
      );

      // `exchangeError`/`exchangeConnected` are the pre-#580 portal contract
      // (Microsoft-era names, kept for compatibility); `provider` tells the
      // portal WHICH connect flow this outcome belongs to.
      if (pending.origin === 'graphql') {
        const org = await db.organization
          .findUnique({ where: { id: pending.orgId }, select: { name: true } })
          .catch(() => null);
        sendConnectDonePage(res, { provider: cfg.provider, ok: true, orgName: org?.name ?? null });
        return;
      }
      const successUrl = new URL(portalPathOrRoot(pending.redirect, frontendUrl), frontendUrl);
      successUrl.searchParams.set('exchangeConnected', '1');
      successUrl.searchParams.set('provider', cfg.provider);
      res.redirect(successUrl.toString());
    } catch (err) {
      // The in-tx re-judge refuses with `authorizationDenied()` — a GraphQLError carrying the typed
      // FORBIDDEN code, the one spelling a catch that folds a typed denial matches (#4971; the same
      // test resolvers.appRun.ts and resolvers.secret.ts use). NOT the message text: unlike the first
      // catch, this try also wraps the provider tool call, and a provider error whose text happens to
      // read 'Forbidden' (an HTTP 403 body) must stay an operational fault — logged, `connection_failed`
      // — not pass as an authority refusal (Gaia P2 on the #5590 delta).
      const forbidden = err instanceof GraphQLError && err.extensions?.code === AUTHORIZATION_DENIED_CODE;
      if (!forbidden) {
        logInternalFault(cfg.logPrefix, `${cfg.routeName}/callback`, callbackRequestId(res), err);
      }
      // If the tool already minted a connection but core failed to record it,
      // tear the orphan down — otherwise every failed attempt leaks a live
      // refresh token + auto-renewing subscriptions with no core record. This
      // is also the FIT's "discard the exchanged token" arm for an initiator
      // deleted during the exchange (#5580).
      if (identity) {
        void deleteToolConnection(identity.provider, identity.id);
      }
      if (pending.origin === 'graphql') {
        // The existing generic authority failure code, not a new one.
        const failureCode = forbidden ? 'not_authorized' : 'connection_failed';
        await settleConnectionFlow(pending.flowId, { failureCode });
        sendConnectDonePage(res, { provider: cfg.provider, ok: false, code: failureCode });
        return;
      }
      const errorUrl = new URL(portalPathOrRoot(pending.redirect, frontendUrl), frontendUrl);
      // #5612 (cor:api:260:01): a fault is the existing `server_error` code; its text went to the log above.
      errorUrl.searchParams.set('exchangeError', forbidden ? 'not_authorized' : 'server_error');
      errorUrl.searchParams.set('provider', cfg.provider);
      res.redirect(errorUrl.toString());
    }
  });
}
