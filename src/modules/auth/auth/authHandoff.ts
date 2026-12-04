// Issue #477 — single-use handoff codes that keep the session JWT out of
// browser-visible URLs.
//
// Two flows share the `auth_handoff_codes` store (see the AuthHandoffCode model
// for the column contract):
//
//   - LOGIN handoff: after GitHub/email auth the server mints a `login` code and
//     302s the browser to `portal/auth/callback?code=<opaque>`. The portal's
//     server `load` redeems it at POST /auth/session (server-to-server) for the
//     JWT, which it sets as an HttpOnly cookie. The JWT never rides in a URL.
//     For the GitHub flow the portal also sets a browser nonce cookie and the
//     server binds it (`clientState`) so the browser that FINISHES login must be
//     the one that STARTED it (session-fixation defense). The email flow leaves
//     the binding null — magic links legitimately open on a different device.
//
//   - EXCHANGE start: POST /auth/microsoft/start (Bearer-authed) mints an
//     `exchange_start` code; the browser is then redirected to
//     /auth/microsoft?nonce=<opaque>. The long-lived JWT never rides in a URL.
//
// The raw code is handed out once; only its SHA-256 hash is stored. Single use
// is an atomic `updateMany({ redeemedAt: null })` claim (the conditional WHERE
// is the lock — mirrors the AuthCode /token redemption). DB-backed so it holds
// across multi-worker deploys and restarts, like the pending login states
// (src/auth/pendingLoginState.ts) that feed it.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { db } from '../../../shared/integrations/db/client.js';
import type { HadronJwtPayload } from './jwt.js';
import { lockAuthorityAnchors } from '../lib/auth/authorityAnchors.js';
import { SignInNotLive, lockLiveSignInRoot } from './signIn.js';

/** Handoff codes are consumed within one redirect hop; a short TTL bounds the
 *  replay window without risking a legitimate slow round-trip. */
const HANDOFF_TTL_MS = 2 * 60 * 1000; // 2 minutes

const sha256 = (v: string): string => createHash('sha256').update(v).digest('hex');

/** Constant-time equality over two hex-encoded SHA-256 digests. */
function hashesEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'hex');
  const bb = Buffer.from(b, 'hex');
  // Different-length buffers can't be timing-safe-compared; unequal length is
  // already a definite mismatch.
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export interface IssueLoginCodeArgs {
  login?: HadronJwtPayload['login'];
  userId: string;
  /** Portal-local path to land on after the cookie is seated. */
  redirect: string;
  /** Whether THIS callback created the user row — an onboarding hint the portal
   *  branches on (spec 048: nothing is provisioned off it server-side). */
  isNew: boolean;
  /**
   * Raw browser nonce the portal set as an HttpOnly cookie at login start
   * (GitHub flow, via `client_state`). Hashed here. When present, redemption
   * REQUIRES the matching nonce — the session-fixation binding.
   */
  clientState?: string | null;
  /**
   * Pre-computed SHA-256 of the browser nonce (email flow): the nonce was set
   * as a cookie at magic-link REQUEST time and only its hash was persisted on
   * the EmailVerificationToken, so the raw value isn't available at mint time.
   * Takes precedence over `clientState`. Same binding effect at redemption.
   */
  clientStateHash?: string | null;
  /** #1897: the live factor-protected sign-in this code publishes; redemption mints the JWT with its `sid`. */
  signInId?: string | null;
}

/** Mint a `login` handoff code and return the raw opaque value (handed to the
 *  browser once, as `?code=`). */
export async function issueLoginCode(
  args: IssueLoginCodeArgs,
  /** #1897: the transaction a factor-protected code must commit with its sign-in; defaults to the shared client. */
  client: Pick<typeof db, 'authHandoffCode'> = db,
): Promise<string> {
  const rawCode = randomBytes(32).toString('hex'); // 256 bits
  const clientStateHash =
    args.clientStateHash ?? (args.clientState ? sha256(args.clientState) : null);
  await client.authHandoffCode.create({
    data: {
      codeHash: sha256(rawCode),
      kind: 'login',
      loginEvidence: args.login,
      userId: args.userId,
      redirect: args.redirect,
      isNew: args.isNew,
      clientStateHash,
      signInId: args.signInId ?? null,
      expiresAt: new Date(Date.now() + HANDOFF_TTL_MS),
    },
  });
  return rawCode;
}

export interface RedeemedLogin {
  /** #1897: the sign-in root the JWT must carry as `sid`; null for identity-provider and legacy logins. */
  signInId: string | null;
  login?: HadronJwtPayload['login'];
  userId: string;
  redirect: string;
  isNew: boolean;
}

/**
 * Redeem a `login` code. Atomically claims the row (single use), enforces
 * expiry, and — when the code carries a `clientStateHash` — requires the caller
 * to present the matching raw `clientState` (constant-time). Returns null on any
 * failure (unknown / expired / already-redeemed / clientState mismatch) so the
 * caller can answer with a single uninformative error.
 */
export async function redeemLoginCode(
  code: string,
  clientState?: string | null,
): Promise<RedeemedLogin | null> {
  const codeHash = sha256(code);

  // The owner is read unlocked only to know which user authority anchor to take; the claim below
  // re-checks everything under it.
  const probe = await db.authHandoffCode.findUnique({ where: { codeHash }, select: { userId: true } });
  if (!probe) return null;

  // Atomic single-use claim, inside the user authority anchor so a first-passkey cancellation
  // (#1897 / R66) cannot interleave: cancelled first => the root is ended and nothing is published.
  // Exactly one concurrent caller sees count=1.
  const row = await db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'user', id: probe.userId }], 'shared');
    // Database clock at the moment the row lock is held, not a JS cutoff bound before a lock wait
    // (Ruth P2 on the same shape in /oauth/token, #2116).
    // The row lock is its own earlier statement: an UPDATE that waits on a lock whose holder changed
    // nothing keeps the qualification it evaluated before waiting.
    await tx.$queryRaw`SELECT id FROM auth_handoff_codes WHERE code_hash = ${codeHash} FOR UPDATE`;
    const claimedRows = await tx.$executeRaw`
      UPDATE auth_handoff_codes SET redeemed_at = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE code_hash = ${codeHash} AND kind = 'login' AND redeemed_at IS NULL
        AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')`;
    if (claimedRows !== 1) return null;
    const claimed = await tx.authHandoffCode.findUnique({ where: { codeHash } });
    if (!claimed) return null; // unreachable after a successful claim, but keeps types honest
    if (claimed.signInId) {
      try { await lockLiveSignInRoot(tx, claimed.signInId, claimed.userId); }
      catch (error) { if (error instanceof SignInNotLive) return null; throw error; }
    }
    return claimed;
  });
  if (!row) return null;

  // Session-fixation binding: if the code was minted with a browser nonce, the
  // redeemer MUST present it. A missing/mismatched nonce means the browser
  // finishing login is not the one that started it — reject.
  if (row.clientStateHash) {
    if (!clientState || !hashesEqual(row.clientStateHash, sha256(clientState))) {
      return null;
    }
  }

  return { userId: row.userId, redirect: row.redirect ?? '/', isNew: row.isNew, signInId: row.signInId,
    login: row.loginEvidence as HadronJwtPayload['login'] ?? undefined };
}

export interface IssueExchangeStartArgs {
  userId: string;
  orgId: string;
  /** Portal-local return path after the mailbox-connect OAuth round-trip. */
  redirect: string;
  /**
   * Email provider the nonce authorizes (`ms-exchange`, `gmail`, …). Baked
   * into the stored kind so a nonce minted at one provider's start route
   * cannot be redeemed at another provider's authorize route — the #506
   * org-ADMIN approval is provider-specific. Omitted ⇒ the legacy unbound
   * kind (pre-#580 rows; kept so the helpers stay usable standalone).
   */
  provider?: string;
  /**
   * Which door started the flow (#2897). `graphql` ends on the server-hosted done page instead of the portal. Carried
   * in the stored kind, never in `redirect`, so a caller-chosen redirect string cannot pick the origin. Omitted ⇒ the
   * portal start (`POST /auth/{provider}/start`), whose rows keep the kind they always had.
   */
  origin?: ExchangeStartOrigin;
  /** #2913: the ConnectionFlow this nonce starts (GraphQL origin only); carried to the callback so it can settle that flow. */
  flowId?: string;
  /**
   * #2948: the account hint (a Google login_hint), already verified at the start to equal the
   * `mailboxEmail` of a Google connection the caller holds in that org. Carried DB-backed so the
   * authorize redirect can emit it without the address ever riding a core URL.
   */
  loginHint?: string;
}

/** Who started a mailbox-connect flow (#2897). */
export type ExchangeStartOrigin = 'portal' | 'graphql';

/** Lifetime of a start nonce, exposed so the GraphQL start can report when its URL stops working. */
export const EXCHANGE_START_TTL_MS = HANDOFF_TTL_MS;

/** The stored kind for a mailbox-connect start nonce. */
function exchangeStartKind(provider?: string, origin: ExchangeStartOrigin = 'portal'): string {
  const base = provider ? `exchange_start:${provider}` : 'exchange_start';
  return origin === 'graphql' ? `${base}:graphql` : base;
}

/** Mint an `exchange_start` nonce and return the raw opaque value. */
export async function issueExchangeStartNonce(args: IssueExchangeStartArgs): Promise<string> {
  const rawCode = randomBytes(32).toString('hex');
  await db.authHandoffCode.create({
    data: {
      codeHash: sha256(rawCode),
      kind: exchangeStartKind(args.provider, args.origin),
      userId: args.userId,
      orgId: args.orgId,
      redirect: args.redirect,
      flowId: args.flowId ?? null,
      loginHint: args.loginHint ?? null,
      expiresAt: new Date(Date.now() + HANDOFF_TTL_MS),
    },
  });
  return rawCode;
}

export interface RedeemedExchangeStart {
  userId: string;
  orgId: string;
  redirect: string;
  origin: ExchangeStartOrigin;
  /** #2913: the flow this start belongs to; null for a portal start. */
  flowId: string | null;
  /** #2948: the verified account hint this start carries; null when the start was made without one. */
  loginHint: string | null;
}

/** Redeem an `exchange_start` nonce (atomic single-use + expiry, bound to
 *  the provider it was minted for). Returns null on unknown / expired /
 *  already-redeemed / wrong provider. */
export async function redeemExchangeStartNonce(
  code: string,
  provider?: string,
): Promise<RedeemedExchangeStart | null> {
  const codeHash = sha256(code);
  // Both origins redeem at the same provider-bound authorize route; the kind tells them apart afterwards.
  const kinds = [exchangeStartKind(provider, 'portal'), exchangeStartKind(provider, 'graphql')];

  // #6005 (cor:api:010:02): the minting user's authority anchor orders this claim against an account merge, as it does for
  // redeemLoginCode. The owner is read unlocked only to know which anchor to take; the claim re-checks everything under it.
  const probe = await db.authHandoffCode.findUnique({ where: { codeHash }, select: { userId: true } });
  if (!probe) return null;

  // One statement claims the row AND returns it, so the user handed back is the one that minted the nonce as of the claim: a
  // merge cannot make a later read see the target. A merge that ran first deleted the unspent row (#5712), so this finds none.
  // The `user_id` guard refuses a row that changed owner between the probe and the lock (unreachable while the anchor holds:
  // only a merge moves a row, and it deletes the unspent ones under the exclusive anchor; kept so a moved row can never match).
  return db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'user', id: probe.userId }], 'shared');
    // The row lock is its own earlier statement, as in redeemLoginCode: an UPDATE that waits on a lock whose holder changed
    // nothing keeps the qualification it evaluated before waiting. Database clock after the lock is held.
    await tx.$queryRaw`SELECT id FROM auth_handoff_codes WHERE code_hash = ${codeHash} FOR UPDATE`;
    const claimed = await tx.$queryRaw<Array<{
      user_id: string; org_id: string | null; redirect: string | null; kind: string; flow_id: string | null; login_hint: string | null;
    }>>`
      UPDATE auth_handoff_codes SET redeemed_at = (clock_timestamp() AT TIME ZONE 'UTC')
      WHERE code_hash = ${codeHash} AND kind = ANY(${kinds}::text[]) AND user_id = ${probe.userId}
        AND redeemed_at IS NULL AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
      RETURNING user_id, org_id, redirect, kind, flow_id, login_hint`;
    const row = claimed[0];
    if (!row || !row.org_id) return null;
    return {
      userId: row.user_id,
      orgId: row.org_id,
      redirect: row.redirect ?? '/',
      origin: row.kind === kinds[1] ? 'graphql' as const : 'portal' as const,
      flowId: row.flow_id,
      loginHint: row.login_hint,
    };
  });
}

/**
 * Read an `exchange_start` nonce WITHOUT consuming it (#2908): the connect interstitial shows who is asking to connect
 * what before the single-use claim. Same predicate as {@link redeemExchangeStartNonce} (provider-bound kind, unredeemed,
 * unexpired), so a peek that succeeds is a nonce a redeem could still claim. Null for every refusal shape.
 */
export async function peekExchangeStartNonce(
  code: string,
  provider: string,
): Promise<RedeemedExchangeStart | null> {
  const kinds = [exchangeStartKind(provider, 'portal'), exchangeStartKind(provider, 'graphql')];
  const row = await db.authHandoffCode.findFirst({
    where: { codeHash: sha256(code), kind: { in: kinds }, redeemedAt: null, expiresAt: { gt: new Date() } },
  });
  if (!row || !row.orgId) return null;
  return {
    userId: row.userId,
    orgId: row.orgId,
    redirect: row.redirect ?? '/',
    origin: row.kind === kinds[1] ? 'graphql' : 'portal',
    flowId: row.flowId,
    loginHint: row.loginHint,
  };
}

/** Domain label of the interstitial token key: derived from JWT_SECRET, never the secret itself, never shared with another HMAC. */
const CONNECT_INTERSTITIAL_KEY_LABEL = 'hadron:connect-interstitial:v1';

/**
 * The per-page token of the connect interstitial (#2908): HMAC over the provider and the SHA-256 of the nonce, keyed
 * and a random per-browser value, keyed by HMAC(JWT_SECRET, {@link CONNECT_INTERSTITIAL_KEY_LABEL}). It binds the POST
 * to a page this server rendered for this nonce at this provider, FOR THE BROWSER THAT RECEIVED IT: the browser value
 * rides in an HttpOnly cookie set with the page, so a token fetched in one browser and auto-submitted from another
 * (a cross-site form post into the victim's browser, which carries no such cookie) fails.
 */
export function connectInterstitialToken(provider: string, nonce: string, browserBinding: string): string {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error('JWT_SECRET is required for the connect interstitial');
  const key = createHmac('sha256', secret).update(CONNECT_INTERSTITIAL_KEY_LABEL).digest();
  return createHmac('sha256', key).update(JSON.stringify([provider, sha256(nonce), browserBinding])).digest('hex');
}

/** Constant-time check of a presented interstitial token; false for anything that is not the exact token. */
export function connectInterstitialTokenValid(
  provider: string,
  nonce: string,
  browserBinding: string,
  presented: unknown,
): boolean {
  if (typeof presented !== 'string') return false;
  return hashesEqual(connectInterstitialToken(provider, nonce, browserBinding), presented);
}
