/**
 * hadron-server#46 seam C: the MCP transport and session registry, moved out of src/mcp/server.ts unchanged.
 *
 * Holds the per-process state of sessionful `/mcp` serving (the #2261 transport map, its reservations and sweep loop,
 * the per-connection App, worker-session and actor maps), session authentication, `handleMcpRequest` /
 * `handleMcpDelete`, and the #2605 sessionless path. The bound policy stays in `transportBounds.ts`.
 *
 * This module never imports `server.ts`. The one thing it needs from there, the per-session tool surface
 * (`createMcpServerInstance`), is handed over once by `server.ts` at load through {@link registerMcpServerFactory};
 * every caller reaches these handlers through `./server.js`, which registers it before any request can arrive.
 */
import { isBillingOnlyPrincipal } from '../../modules/auth/lib/auth/billingRole.js';
import { respondSessionSuperseded } from '../../modules/platform/lib/sessionSuperseded.js';
import { randomUUID } from 'crypto';
import { sessionlessFaultFields, sessionlessFaultKind } from './sessionlessFault.js';
import { INTERNAL_ERROR_CODE } from '../../shared/lib/internalFault.js';
import { currentRequestId } from '../../shared/lib/requestContext.js';
import { createMcpHandler, isInitializeRequest } from '@modelcontextprotocol/server';
import { publishActor, publishAmbiguousActor } from '../../shared/lib/requestActor.js';
import { NodeStreamableHTTPServerTransport as StreamableHTTPServerTransport, toNodeHandler } from '@modelcontextprotocol/node';
import type { Request, Response } from 'express';
import { db } from '../../shared/integrations/db/client.js';
import { oauthSurfaceRefusal, oauthSurfaceRefusalMessage, getCurrentUserRoles, resolveCredentialContextWithStatus, type AuthContext } from '../../modules/auth/middleware/auth.js';
import { bindPresentedSession, validateSessionBinding } from '../../modules/platform/lib/requestSessionBinding.js';
import { bindNamedSession } from '../../modules/platform/lib/requestSessionBinding.js';
import { bindResolutionOf, namedSessionOfRequest, rewriteNamedSessionArguments, deriveSessionSelection } from '../../modules/platform/lib/mcpNamedSession.js';
import { resolveAppForRequest, type AppResolution } from '../../modules/auth/auth/user-app-resolution.js';
import { getServerOrigin } from '../../modules/auth/auth/oauth.js';
import { mcpLog } from './mcp-log.js';
import { CAP_RETRY_AFTER_SECONDS, SWEEP_INTERVAL_MS, idleTtlMs, maxSessionsPerPrincipal, mcpPrincipalKey, releaseOnceOnResponseEnd } from './transportBounds.js';
import { sessionKeyCache } from '../../modules/core/lib/sessionKeyCache.js';
import { CLIENT_KEY_HEADER, selectionClientKey, loadMcpSessionState, type RestoredMcpSelection } from '../../modules/platform/lib/mcpSessionState.js';
import type { McpServer } from '@modelcontextprotocol/server';

/** The options `createMcpServerInstance` takes, named so the factory handed to this module can be typed without `server.ts`. */
export type McpServerInstanceOptions = {
  isReconnect?: boolean;
  clientKey?: string | null;
  /** #1012 — an already-re-authorized active-memory URN to start from. */
  restoredMemoryUrn?: string;
  /** Spec 049 Phase 1 — an already-re-authorized explicit active-org selection to start from. */
  restoredOrgId?: string;
  /** Spec 049 Phase 3 — an already-re-authorized active-scope selection to start from. */
  restoredScopeId?: string;
  /** #2605 — built for ONE sessionless request: nothing is held between requests, and no server-to-client request can be serviced. */
  sessionless?: boolean;
  /** #5857 — the session this sessionless request NAMED and the request layer bound: selections come from, and are written to, its record. */
  namedSessionId?: string;
  /** #5857 — the request named a session that did not validate: every tool call answers `[session_not_bound]` before it reads or writes anything. */
  namedSessionRefused?: boolean;
};

/** The shape of `createMcpServerInstance` in `server.ts`: one MCP server (the whole tool surface) for one principal. */
export type McpServerFactory = (
  auth: AuthContext,
  getSessionId: () => string | undefined,
  cachedAppResolution: AppResolution | null,
  opts?: McpServerInstanceOptions,
) => McpServer;

let mcpServerFactory: McpServerFactory | null = null;

/**
 * #46 seam C: `server.ts` hands its `createMcpServerInstance` over here once, at load. A second registration of a
 * different function is refused, so no other caller can swap the tool surface under live sessions.
 */
export function registerMcpServerFactory(factory: McpServerFactory): void {
  if (mcpServerFactory && mcpServerFactory !== factory) {
    throw new Error('MCP server factory is already registered');
  }
  mcpServerFactory = factory;
}

/**
 * The registered `createMcpServerInstance`, under its own name so the code moved from `server.ts` calls it unchanged.
 * Refuses loudly when nothing registered it: a request served without the tool surface would be a silent fault.
 */
function createMcpServerInstance(...args: Parameters<McpServerFactory>): McpServer {
  if (!mcpServerFactory) {
    throw new Error('MCP server factory is not registered: import ./server.js, which registers it at load');
  }
  return mcpServerFactory(...args);
}

// ---------------------------------------------------------------------------
// Transport management — one transport per MCP session
// ---------------------------------------------------------------------------

type ActiveMcpTransport = {
  transport: StreamableHTTPServerTransport;
  /** Mutated only while holding this transport's request lock. */
  auth: AuthContext;
  /**
   * Settled by the previous POST after BOTH role refresh and dispatch.
   * Auth is captured by every tool closure, so those two steps are one
   * authorization critical section rather than independent operations.
   */
  requestTail: Promise<void>;
  /** #2261: tagged key of the credential that opened this transport (`mcpPrincipalKey`). */
  principalKey: string;
  /**
   * #2261: requests holding this transport right now, counted off the Node response (arrival to `close`/`finish`),
   * so a GET/SSE stream, a POST queued behind `requestTail` and a still-open response all pin it.
   */
  inFlight: number;
  /**
   * #3797: the held `GET /mcp` SSE responses on this transport (added when the stream opens, dropped when it
   * ends). A held stream pins `inFlight` for its whole life, so shutdown must end these first and only then wait
   * for the POSTs that are genuinely in flight.
   */
  streams: Set<Response>;
  /** #2261: arrival or completion time of the latest request (epoch ms). */
  lastActivityAt: number;
};

const transports = new Map<string, ActiveMcpTransport>();

/**
 * #2261: new-session capacity reserved by initializes that have authenticated but not yet registered, per
 * principal key. A reservation is taken synchronously (no await between the cap check and the increment),
 * so concurrent initializes cannot jointly exceed the cap, and is released exactly once: on conversion to a
 * registered entry, on any exit of the handler, or when the response ends, whichever comes first.
 */
const mcpSessionReservations = new Map<string, number>();

/** Marks one more request in flight on `active`; the returned function releases it (idempotent). */
function holdMcpTransport(active: ActiveMcpTransport, res: Response): () => void {
  active.inFlight += 1;
  active.lastActivityAt = Date.now();
  return releaseOnceOnResponseEnd(res, () => {
    active.inFlight -= 1;
    active.lastActivityAt = Date.now();
  });
}

/**
 * Drops a transport from the registry synchronously (so its capacity frees at once), then closes it.
 * Same cleanup as `onclose`/DELETE via `unregisterMcpTransport`; connection-local state only, never the durable
 * worker Session or its hold.
 */
function evictMcpTransport(sessionId: string, active: ActiveMcpTransport, reason: 'idle' | 'cap'): void {
  if (transports.get(sessionId) !== active) return;
  unregisterMcpTransport(sessionId, active.transport);
  mcpLog('info', 'mcp_transport_evicted', { mcpSessionId: sessionId, reason, principalKey: active.principalKey });
  void active.transport.close().catch(() => undefined);
}

/**
 * #3797: at the end of the stopping drain window, close every registered MCP transport so a held `GET /mcp` stream
 * cannot keep `httpServer.close()` (and so the process) open to the hard deadline.
 *
 * Order matters. A held GET stream pins `inFlight` for its whole life, so waiting for `inFlight` to reach 0 first
 * would never finish: the held GET streams are ended FIRST, then each transport waits for the requests genuinely in
 * flight on it (a POST is never cut, bounded by the caller's hard deadline), and only then is it unregistered and
 * closed (`transport.close()` ends every response on it). Connection-local state only, the same cleanup as
 * `evictMcpTransport`: the durable worker Session and its hold are never touched (cor:agt:020:03; clients re-attribute
 * through `X-Hadron-Session`). The synchronous part (ending the streams) runs before the first await.
 */
export async function closeMcpTransportsForShutdown(): Promise<number> {
  const entries = [...transports];
  for (const [, active] of entries) {
    for (const res of [...active.streams]) {
      if (!res.writableEnded) res.end();
    }
  }
  await Promise.all(entries.map(async ([sid, active]) => {
    while (active.inFlight > 0) {
      // A GET still authenticating when the first pass ran registers its stream afterwards and pins `inFlight`
      // until the client leaves; end whatever has registered since, every tick.
      for (const res of [...active.streams]) {
        if (!res.writableEnded) res.end();
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    if (transports.get(sid) === active) {
      unregisterMcpTransport(sid, active.transport);
      mcpLog('info', 'mcp_transport_evicted', { mcpSessionId: sid, reason: 'shutdown', principalKey: active.principalKey });
    }
    await active.transport.close().catch(() => undefined);
  }));
  return entries.length;
}

/**
 * Idle rule (distinct from the cap rule): a transport is evicted when it has NO request in flight AND has been
 * quiet longer than the TTL. Re-checked per entry immediately before eviction, synchronously, so a request that
 * arrives between the scan and the close wins.
 */
export function sweepIdleMcpTransports(now: number = Date.now()): number {
  const ttl = idleTtlMs();
  let evicted = 0;
  for (const [sid, active] of [...transports]) {
    if (active.inFlight === 0 && now - active.lastActivityAt > ttl) {
      evictMcpTransport(sid, active, 'idle');
      evicted += 1;
    }
  }
  return evicted;
}

/**
 * #2261 cap rule (distinct from the idle rule): reserve one new-session slot for `principalKey`, evicting that
 * principal's least-recently-active transport WITH NOTHING IN FLIGHT to make room, without waiting for the TTL.
 * Nothing awaits between the count and the reservation, so concurrent initializes cannot jointly exceed the cap.
 * When every live transport of the principal is in flight (or reserved), answers 429 and returns null: no live
 * request is ever evicted. Release the returned function on conversion; it also fires when the response ends.
 */
/** Whether the response ended or died BEFORE this handler started to answer it (nothing legitimate ends first). */
function isResponseTerminal(res: Response): boolean {
  return res.destroyed || res.writableEnded;
}

/** Whether the client went away: the socket is gone and the response never finished normally. */
function isResponseAborted(res: Response): boolean {
  return res.destroyed && !res.writableFinished;
}

/** A held new-session slot; see `reserveMcpSession`. */
export type McpSessionReservation = {
  /** Registers the slot: true once, false if it was cancelled or the response is already terminal. */
  convert(): boolean;
  /** Gives the slot back on a failure path; idempotent, and a later convert() is refused. */
  cancel(): void;
};

export function reserveMcpSession(principalKey: string, res: Response): McpSessionReservation | null {
  // `close`/`finish` events do not replay: a response that ended while authentication was awaited has already
  // fired them, so listeners attached below would never run. Check the terminal state directly (review, Andi P2).
  if (isResponseTerminal(res)) return null;
  const cap = maxSessionsPerPrincipal();
  const live = (): number => {
    let n = mcpSessionReservations.get(principalKey) ?? 0;
    for (const a of transports.values()) if (a.principalKey === principalKey) n += 1;
    return n;
  };
  while (live() >= cap) {
    let oldest: [string, ActiveMcpTransport] | null = null;
    for (const entry of transports) {
      const [, a] = entry;
      if (a.principalKey !== principalKey || a.inFlight > 0) continue;
      if (!oldest || a.lastActivityAt < oldest[1].lastActivityAt) oldest = entry;
    }
    if (!oldest) {
      res.setHeader('Retry-After', String(CAP_RETRY_AFTER_SECONDS));
      res.status(429).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: `Too many open MCP sessions for this credential (limit ${cap}). Close one and retry.` },
        id: null,
      });
      return null;
    }
    evictMcpTransport(oldest[0], oldest[1], 'cap');
  }
  mcpSessionReservations.set(principalKey, (mcpSessionReservations.get(principalKey) ?? 0) + 1);
  // Terminal state: `held` ends exactly once, as `converted` (registered) or `cancelled` (the response ended first).
  // A suspended initialize whose response already ended must NOT register afterwards: its slot was freed.
  let state: 'held' | 'converted' | 'cancelled' = 'held';
  const free = (): void => {
    const left = (mcpSessionReservations.get(principalKey) ?? 1) - 1;
    if (left <= 0) mcpSessionReservations.delete(principalKey);
    else mcpSessionReservations.set(principalKey, left);
  };
  const cancel = (): void => {
    if (state !== 'held') return;
    state = 'cancelled';
    free();
  };
  // A normal `finish` is NOT a cancellation: the initialize response is written before the handler converts.
  res.once('close', () => {
    if (isResponseAborted(res)) cancel();
  });
  return {
    convert(): boolean {
      // A terminal response whose event was missed must not convert either (belt and braces with the listeners).
      if (state === 'held' && isResponseAborted(res)) cancel();
      if (state !== 'held') return false;
      state = 'converted';
      free();
      return true;
    },
    cancel,
  };
}

let mcpTransportSweepTimer: NodeJS.Timeout | null = null;

/** Starts the idle-transport sweep on its OWN timer (not the session reaper's, so one flag cannot disable both). */
export function startMcpTransportSweepLoop(): void {
  if (mcpTransportSweepTimer) return;
  mcpTransportSweepTimer = setInterval(() => {
    try {
      sweepIdleMcpTransports();
    } catch (err) {
      mcpLog('error', 'mcp_transport_sweep_failed', { message: err instanceof Error ? err.message : String(err) });
    }
  }, SWEEP_INTERVAL_MS);
  mcpTransportSweepTimer.unref?.();
}

/** Stops the sweep (server shutdown). */
export function stopMcpTransportSweepLoop(): void {
  if (mcpTransportSweepTimer) clearInterval(mcpTransportSweepTimer);
  mcpTransportSweepTimer = null;
}

/** Test seam: sweep as of `now`. */
export async function sweepIdleMcpTransportsForTests(now: number): Promise<number> {
  const n = sweepIdleMcpTransports(now);
  await new Promise((r) => setTimeout(r, 25)); // let the closes settle
  return n;
}

/** Test seam: a snapshot of the registry and the per-session side maps. */
export function mcpTransportStateForTests(): {
  sessionIds: string[];
  entries: Record<string, { inFlight: number; lastActivityAt: number; principalKey: string }>;
  reservations: number;
  sweepTimerRunning: boolean;
  sideMapKeys: { activeApp: string[]; workerSessions: string[]; sharedConnections: string[]; actorsSeen: string[] };
} {
  const entries: Record<string, { inFlight: number; lastActivityAt: number; principalKey: string }> = {};
  for (const [sid, a] of transports) entries[sid] = { inFlight: a.inFlight, lastActivityAt: a.lastActivityAt, principalKey: a.principalKey };
  let reservations = 0;
  for (const n of mcpSessionReservations.values()) reservations += n;
  return {
    sessionIds: [...transports.keys()],
    entries,
    reservations,
    sweepTimerRunning: mcpTransportSweepTimer !== null,
    sideMapKeys: {
      activeApp: [...activeAppByMcpSession.keys()],
      workerSessions: [...workerSessionsByMcpSession.keys()],
      sharedConnections: [...sharedMcpConnections.keys()],
      actorsSeen: [...actorsSeenByMcpSession.keys()],
    },
  };
}

/**
 * Spec 026 — per-MCP-session active App, used by both regime (b)
 * (directory-aware, seeded from `initialize` capability parameter) and
 * regime (c) (session-scoped, set by the `hadron_set_active_app` tool).
 * Keyed by transport `sessionId`. Cleaned up in `transport.onclose`
 * alongside `transports.delete(sid)`. Single-replica only per spec 026
 * §Clarifications Q3; horizontal scale-out requires either sticky
 * sessions or persistent `McpSessionState` first.
 */
/**
 * #1009 — when this process last answered a stale `Mcp-Session-Id` with the
 * recovery 404, or `null` if it never has.
 *
 * The reconnect that matters is a two-request exchange with nothing linking its
 * halves: the stale call carries a session id we reject, and the client's
 * re-`initialize` deliberately carries NO session header. The 404 is answered
 * before auth is resolved (by design — learning "session not found" needs no
 * credential), so there is no principal to correlate on either.
 *
 * So the correlation is at PROCESS level: if this server has recently had to
 * tell someone their session is gone, it is serving clients that had sessions
 * before — the post-restart state — and a session opened inside that window is
 * very likely a revival.
 *
 * A HEURISTIC, and deliberately biased toward false POSITIVES: the cost of
 * wrongly mentioning a reconnect is one extra sentence to a caller who had no
 * selection to lose, while the cost of missing one is the original bug, where
 * the agent concludes its client is broken. The reconnect note is worded to
 * stay true under a false positive ("if you had selected…"), which is what
 * makes that trade safe.
 */
let lastStaleSessionAt: number | null = null;

/** How long after a stale-session 404 a new session still reads as a revival. */
const RECONNECT_CORRELATION_WINDOW_MS = 5 * 60 * 1000;

/** Whether a session opening right now plausibly replaces one this process lost. */
function isLikelyReconnect(presentedStaleSessionId: string | undefined): boolean {
  // A client that re-initialized while still sending its old session id is
  // certain, not heuristic — a known session returned long before this point.
  if (presentedStaleSessionId) return true;
  if (lastStaleSessionAt === null) return false;
  return Date.now() - lastStaleSessionAt <= RECONNECT_CORRELATION_WINDOW_MS;
}

/** Test seam: forget any observed stale-session 404 (see the heuristic above). */
export function __resetReconnectCorrelationForTests(): void {
  lastStaleSessionAt = null;
}

export const activeAppByMcpSession = new Map<
  string,
  { appId: string; organizationId: string | null }
>();

/**
 * DAC (Holger, 2026-10-05; #1610 follow-on): the Hadron sessions
 * `hadron_start_session` bound on this MCP connection, oldest first. Later
 * requests on the connection write as the bound Worker / Agent, re-validated
 * every time through the same ownership check as the X-Hadron-Session header,
 * so a session that has since ended or changed hands stops attributing at
 * once. An explicit header, or a tool call's own `session` argument, wins. Per
 * transport, like the active App: a reconnect starts unbound until the client
 * starts or names a session again.
 *
 * A LIST, not one id (#1701): a desktop host can carry several chat sessions
 * over ONE MCP connection, each binding its own worker. Keeping only the last
 * bind credited every chat session's writes to whoever bound last (Gil's node
 * read "Created by: worker Cody"). With every binding kept, a connection whose
 * live bindings name more than one actor is AMBIGUOUS, and a write that does
 * not say which caller it is gets refused rather than guessed at.
 */
const workerSessionsByMcpSession = new Map<string, string[]>();

/**
 * Connections that may be shared: ones on which two different actors have
 * EVER been bound, overlapping or not (PR #1702 reviews, Codex P1 twice).
 * Sticky until the transport goes away.
 *
 * Ending a Hadron session does not end the chat session that drove it, so
 * the live-binding list proves nothing about who is still calling. Chat A
 * binds Iris and ends it, chat B binds Dara, and A's next unnamed write looks
 * EXACTLY like one chat session that switched from Iris to Dara: the server
 * cannot tell the two apart, so it must not pick one. On a connection in this
 * set, a caller whose session has ended is one more possible caller, its
 * actor nobody, so an unnamed write is refused while any worker or agent
 * binding is live, and the caller must name its session. The price is that a
 * single chat session that switches workers names its session too. Re-binding
 * the SAME worker (a rotation) never marks a connection.
 */
const sharedMcpConnections = new Set<string>();

/** Every actor ever bound on a connection, keyed by {@link actorKey}. */
const actorsSeenByMcpSession = new Map<string, Set<string>>();

/**
 * Record a session bound on this connection (#1701: appended, never
 * replacing). A plain session is recorded too: its actor is nobody, and it
 * counts as one more candidate when the connection's bindings are compared.
 *
 * UNCAPPED on purpose (PR #1702 review, Codex P2): a cap that dropped the
 * oldest entry could drop a LIVE binding — bind A, then supersede B's session
 * 32 times — and hand A's chat session's writes to B, the very failure this
 * list exists to prevent. The list stays short without one: each bind runs
 * liveConnectionBindings for its receipt, and every header-less request runs
 * it before dispatch, and both prune the entries that no longer validate. So
 * the list holds the connection's live bindings plus at most the one being
 * added. A superseded session is ended, so it validates no longer.
 */
export function rememberConnectionBinding(
  mcpSessionId: string,
  hadronSessionId: string,
  actor: { workerId: string | null; agentId: string | null },
): void {
  const list = (workerSessionsByMcpSession.get(mcpSessionId) ?? []).filter((id) => id !== hadronSessionId);
  list.push(hadronSessionId);
  workerSessionsByMcpSession.set(mcpSessionId, list);
  const seen = actorsSeenByMcpSession.get(mcpSessionId) ?? new Set<string>();
  seen.add(actorKey(actor));
  actorsSeenByMcpSession.set(mcpSessionId, seen);
  if (seen.size > 1) sharedMcpConnections.add(mcpSessionId);
}

/**
 * The connection's bindings that still validate, oldest first, pruning the
 * rest from the map. One validation per remembered session, each through the
 * shared {@link validateSessionBinding} gate.
 */
export async function liveConnectionBindings(
  mcpSessionId: string,
  principal: AuthContext,
): Promise<Array<{ sessionId: string; actor: { workerId: string | null; agentId: string | null } }>> {
  const remembered = workerSessionsByMcpSession.get(mcpSessionId);
  if (!remembered?.length) return [];
  const live = [];
  for (const id of remembered) {
    const valid = await validateSessionBinding(db, principal, id);
    if (valid) live.push(valid);
  }
  if (live.length) workerSessionsByMcpSession.set(mcpSessionId, live.map((b) => b.sessionId));
  else workerSessionsByMcpSession.delete(mcpSessionId);
  return live;
}

/**
 * Is the next unnamed write on this connection ambiguous? It is when its live
 * bindings name more than one actor, or when the connection is known shared
 * and any live binding names a worker or agent, since "a caller whose session
 * ended" (nobody) is then a candidate too. Never ambiguous with no live
 * binding: every candidate is nobody.
 */
export function connectionIsAmbiguous(
  mcpSessionId: string,
  live: Array<{ actor: { workerId: string | null; agentId: string | null } }>,
): boolean {
  if (!live.length) return false;
  if (distinctActorCount(live) > 1) return true;
  return sharedMcpConnections.has(mcpSessionId) && live.some((b) => b.actor.workerId || b.actor.agentId);
}

/** One actor's identity for comparison: its Worker and Agent ids ("/" for nobody). */
function actorKey(actor: { workerId: string | null; agentId: string | null }): string {
  return `${actor.workerId ?? ''}/${actor.agentId ?? ''}`;
}

/** The distinct Worker / Agent identities among a set of bindings. */
function distinctActorCount(bindings: Array<{ actor: { workerId: string | null; agentId: string | null } }>): number {
  return new Set(bindings.map((b) => actorKey(b.actor))).size;
}

/**
 * Publish the connection's bound actor for this request (DAC). A request that
 * NAMES a session in X-Hadron-Session has spoken for itself even when that
 * header failed validation: it then writes as nobody, never as the
 * connection's worker (#1665 review).
 *
 * #1701: when the live bindings name more than one actor, nothing here can
 * tell which chat session sent the request, so it publishes an AMBIGUOUS
 * actor (nobody, with the candidates) and the per-tool gate in
 * createMcpServerInstance decides: a call naming its `session` proceeds as
 * that session, a writing call without one is refused SESSION_AMBIGUOUS.
 */
async function publishConnectionActor(mcpSessionId: string, presented: AuthContext, headerPresented: boolean): Promise<void> {
  if (headerPresented || presented.sessionId) return;
  const live = await liveConnectionBindings(mcpSessionId, presented);
  if (!live.length) return;
  if (connectionIsAmbiguous(mcpSessionId, live)) {
    publishAmbiguousActor(live.map((b) => b.sessionId));
    return;
  }
  publishActor(live[live.length - 1].actor);
}

function respondMcpSessionNotFound(res: Response): void {
  res.status(404).json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Session not found' },
    id: null,
  });
}

/** A transport session belongs to the principal that authenticated its initialize request. */
function sameMcpPrincipal(bound: AuthContext, presented: AuthContext): boolean {
  if (bound.userId) return presented.userId === bound.userId && !presented.impersonation;
  // An App key's scopes distinguish keys of one App (#1749): a transport belongs to the EXACT key that opened it, so a
  // returning request signed with another key of the same App can borrow neither its scope, its proof identity nor its audit.
  if (bound.appKeyId) return presented.appKeyId === bound.appKeyId && !presented.userId;
  if (bound.appId) return presented.appId === bound.appId && !presented.userId;
  return !!bound.clientId && presented.clientId === bound.clientId;
}

/** Reuse the initialization 401 challenge for every known-session request. */
function respondMcpAuthenticationRequired(req: Request, res: Response): void {
  const origin = getServerOrigin(req);
  if (!origin) {
    res.status(400).json({ error: 'Missing Host header' });
    return;
  }
  const prmUrl = `${origin}/.well-known/oauth-protected-resource`;
  res.setHeader(
    'WWW-Authenticate',
    `Bearer realm="hadron", error="invalid_token", resource_metadata="${prmUrl}"`,
  );
  res.status(401).json({ error: 'Authentication required' });
}

/**
 * #5097 (hrn:node:hadronmemory.com:specs:cor:api:010:01, Decided: "Refuse"): a principal whose only platform role is
 * BILLING does the two ledger writes on GraphQL and nothing else, so `/mcp` refuses it with the ordinary 403 on every
 * path that resolves a credential: a new connection, each request on an open one, and sessionless serving. Answers
 * and returns true when it refused.
 */
function refuseBillingOnlyMcp(auth: AuthContext, res: Response): boolean {
  if (!isBillingOnlyPrincipal(auth)) return false;
  res.status(403).json({ error: 'Forbidden', code: 'FORBIDDEN' });
  return true;
}

/**
 * A session ID routes to a transport; it never authenticates its bearer. The
 * bearer must still be live, MCP-scoped, and bound to this transport's principal.
 * Recheck the exact transport after credential resolution, which may await DB.
 *
 * Exported for the #4471 pin (mcp/authStoreBusy4471.test.ts). The catch below is an
 * UNTYPED catch-all that predates #4471 and swallows every rejection identically —
 * so a busy store answers the fixed 503 whether the middleware threw the typed
 * AuthStoreBusyError or the raw driver error; that surface is unchanged by construction.
 */
export async function authenticateBoundMcpSession(
  req: Request,
  res: Response,
  sessionId: string,
  active: ActiveMcpTransport,
): Promise<AuthContext | null> {
  let presented: AuthContext;
  try {
    presented = (await resolveCredentialContextWithStatus(req, db)).auth;
  } catch {
    res.status(503).json({ error: 'Authentication temporarily unavailable' });
    return null;
  }
  if (transports.get(sessionId) !== active) {
    respondMcpSessionNotFound(res);
    return null;
  }
  if (presented.impersonation || (!presented.userId && !presented.appId && !presented.clientId)) {
    respondMcpAuthenticationRequired(req, res);
    return null;
  }
  const surfaceRefusal = oauthSurfaceRefusal(presented, 'mcp');
  if (surfaceRefusal) {
    res.setHeader('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="mcp"');
    res.status(403).json({
      error: oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential does not grant MCP access'),
      code: 'FORBIDDEN',
      ...surfaceRefusal,
    });
    return null;
  }
  if (!sameMcpPrincipal(active.auth, presented)) {
    // A foreign principal's session ID is indistinguishable from a missing one.
    respondMcpSessionNotFound(res);
    return null;
  }
  // #5097: judged on the PRESENTED credential's current roles, so a connection opened before its user became
  // billing-only is refused on its next request. After the principal check, so a billing-only key learns nothing
  // about another principal's live session id (it gets the same 404 as an unknown one).
  if (refuseBillingOnlyMcp(presented, res)) return null;
  try {
    await bindPresentedSession(req, db, presented);
  } catch (error) {
    if (!respondSessionSuperseded(res, error)) res.status(503).json({ error: 'Authentication temporarily unavailable' });
    return null;
  }
  return presented;
}

/**
 * Remove state owned by one concrete transport. Session IDs can be reused by
 * a reconnecting initialize request while an older transport is still closing;
 * cleanup from the old instance must never erase that replacement's state.
 */
function unregisterMcpTransport(
  sessionId: string,
  transport: StreamableHTTPServerTransport,
): boolean {
  const registered = transports.get(sessionId);
  if (registered && registered.transport !== transport) return false;
  transports.delete(sessionId);
  activeAppByMcpSession.delete(sessionId);
  workerSessionsByMcpSession.delete(sessionId);
  sharedMcpConnections.delete(sessionId);
  actorsSeenByMcpSession.delete(sessionId);
  sessionKeyCache.evict(`mcp:${sessionId}`);
  return true;
}

/**
 * Handle MCP requests on the Express /mcp endpoint.
 * Authenticates via Bearer token, creates or reuses transport sessions.
 */
export async function handleMcpRequest(req: Request, res: Response): Promise<void> {
  try { await dispatchMcpRequest(req, res); }
  catch (error) { if (!respondSessionSuperseded(res, error)) throw error; }
}

async function dispatchMcpRequest(req: Request, res: Response): Promise<void> {
  // Recheck the presented credential for each request on an existing transport.
  // Its principal was captured at initialization, while platform roles must
  // still be refreshed before every tool-dispatch POST (#1251).
  const sessionId = req.headers['mcp-session-id'] as string | undefined;

  if (sessionId && transports.has(sessionId)) {
    const active = transports.get(sessionId)!;
    // #2261: from ARRIVAL (before any queueing) until the response ends. A handler returning is not the release
    // signal: an SSE stream outlives it. Only a throw needs the explicit release (no response may ever end then).
    const releaseHold = holdMcpTransport(active, res);
    try {
      await handleKnownMcpSession(req, res, sessionId, active);
    } catch (err) {
      releaseHold();
      throw err;
    }
    return;
  }
  return handleUnknownOrNewMcpSession(req, res, sessionId);
}

async function handleKnownMcpSession(
  req: Request,
  res: Response,
  sessionId: string,
  active: ActiveMcpTransport,
): Promise<void> {
  // Streamable HTTP GET opens the transport's long-lived SSE channel. Its
  // handleRequest promise lasts for the stream lifetime, so putting it in
  // the POST queue would prevent every later tool call from ever reaching
  // role refresh or dispatch. GET does not dispatch role-gated tools and
  // therefore does not mutate the shared authorization snapshot.
  if (req.method === 'GET') {
    if (!(await authenticateBoundMcpSession(req, res, sessionId, active))) return;
    // #3797: tracked so the end of the stopping drain window can end it (closeMcpTransportsForShutdown).
    active.streams.add(res);
    releaseOnceOnResponseEnd(res, () => active.streams.delete(res));
    await active.transport.handleRequest(req, res, req.body);
    return;
  }

  const previousRequest = active.requestTail;
  let releaseRequest!: () => void;
  active.requestTail = new Promise<void>((resolve) => {
    releaseRequest = resolve;
  });
  await previousRequest;
  try {
    // A request may have queued before another request invalidated and
    // closed this transport. It must not dispatch through the stale object.
    if (transports.get(sessionId) !== active) {
      respondMcpSessionNotFound(res);
      return;
    }
    let roles: Awaited<ReturnType<typeof getCurrentUserRoles>>;
    try {
      roles = await getCurrentUserRoles(db, active.auth);
    } catch {
      // Express 4 does not forward a rejected async handler. Fail this request
      // closed and explicitly rather than either dispatching with cached roles
      // or leaving the client hanging on a database failure.
      mcpLog('error', 'mcp_role_refresh_failed', {
        mcpSessionId: sessionId,
        userId: active.auth.userId,
      });
      res.status(503).json({ error: 'Authentication temporarily unavailable' });
      return;
    }

    // DELETE and transport.onclose do not enter this POST queue. Either can
    // unregister the session while the database lookup above is in flight,
    // so revalidate the exact transport after that await and immediately
    // before mutating its captured auth or dispatching through it.
    if (transports.get(sessionId) !== active) {
      respondMcpSessionNotFound(res);
      return;
    }

    if (roles === null) {
      // Account deletion revokes self-contained JWTs per request. Apply the
      // same liveness contract to an already-open MCP transport: zero roles
      // is a valid ordinary user, while a missing live user is no principal.
      unregisterMcpTransport(sessionId, active.transport);
      await active.transport.close();
      res.status(401).json({ error: 'Authentication required' });
      return;
    }

    // Credential validation shares this lock with role refresh and dispatch:
    // a queued request may never borrow the prior request's bearer.
    const presented = await authenticateBoundMcpSession(req, res, sessionId, active);
    if (!presented) return;
    // Credential resolution re-reads the live user after the liveness check
    // above. A demotion between those reads must win before tool dispatch.
    active.auth.roles = presented.roles ?? [];
    active.auth.limiterIdentity = presented.limiterIdentity;
    // #2123: every principal's session-sensitive consumers receive THIS
    // request's binding result, under the same credential/request lock through
    // dispatch. Keep initialization refusal and retained actor state intact.
    active.auth.requestSession = { sessionId: presented.sessionId, refused: presented.sessionBindingRefused === true };
    await publishConnectionActor(sessionId, presented, req.headers['x-hadron-session'] !== undefined);
    await active.transport.handleRequest(req, res, req.body);
  } finally {
    releaseRequest();
  }
}

/** An unknown or absent session id: answer the stale-id 404, or authenticate and open a new session. */
async function handleUnknownOrNewMcpSession(req: Request, res: Response, sessionId: string | undefined): Promise<void> {
  const held: { reservation?: McpSessionReservation } = {};
  try {
    await openOrRejectMcpSession(req, res, sessionId, held);
  } finally {
    // Every exit gives an unconverted slot back: a throw (Express 4 never answers a rejected async handler, so the
    // response may stay open long after) or any early return. A converted reservation ignores this.
    held.reservation?.cancel();
  }
}

/**
 * #2605: what a request needs settled about its principal before a server instance is built for it: the App the
 * credential resolves to, the key its selections are stored under, and its re-authorized stored selections applied to
 * `auth`. ONE function for both serving modes (a connection being opened, and a sessionless request), so the
 * precedence below cannot drift between them. Mutates `auth` in place.
 *
 * `opened` is the connection being opened, or null for a sessionless request. Its two log lines record an event that
 * happens once per connection; per request they would repeat on every call and say nothing.
 */
async function prepareMcpPrincipal(
  req: Request,
  auth: AuthContext,
  opened: { isReconnect: boolean } | null,
  /**
   * #5857: the selection of the session this (sessionless) request named, already re-authorized, or `{}` when it named
   * one that was refused. It REPLACES the client's stored selection: a call that names a session outranks it
   * (cor:acl:020:01), and the caller's stored selection is then neither read nor written.
   */
  namedSelection: RestoredMcpSelection | null = null,
): Promise<{ cachedAppResolution: AppResolution | null; clientKey: string | null; restored: RestoredMcpSelection }> {
  // Spec 025 / 026 — App-identification resolution at the MCP boundary for
  // user-credential callers (userId set, appId not set; JWT or
  // hdr_user_<…> Bearer). App-key callers already have appId populated by
  // the middleware and skip this block.
  //
  // **Spec-026 change** (relative to spec-025):
  // - The legacy `multiple_apps_resolved` HTTP 409 NO LONGER fires here at
  //   session-init time. Spec 026 requires multi-App sessions to OPEN so
  //   the user can call `hadron_list_apps` + `hadron_set_active_app` to pick an App.
  // - For multi-App users, `auth.appId` is left unset at session-init and
  //   the resolution is cached for per-tool-call dispatch.
  // - Single-App users continue to get `auth.appId` populated here (regime
  //   `a` unchanged from spec 025).
  // - The legacy 409 text survives as the FR-016 fall-through tool-error
  //   envelope: an App-scoped tool call from a multi-App user who has NOT
  //   touched the new selection surface gets that text in a tool error
  //   instead of an HTTP 409.
  //
  // **`auth` is mutated in place** on the resolved path. Today this is
  // safe — `auth` is local to handleMcpRequest and the closure inside
  // `createMcpServerInstance` reads the post-mutation state.
  let cachedAppResolution: AppResolution | null = null;
  /** #1012 — did `auth.appId` come from the single-App default rather than a credential? */
  let appIdFromSingleAppDefault = false;
  if (auth.userId && !auth.appId) {
    cachedAppResolution = await resolveAppForRequest(auth.userId, db);
    if (cachedAppResolution.kind === 'resolved') {
      auth.appId = cachedAppResolution.appId;
      auth.organizationId = cachedAppResolution.organizationId ?? undefined;
      // #1012 (PR #1013 review, Codex P1): remember that this came from the
      // regime-a DEFAULT, not from a credential — a stored explicit selection
      // is allowed to override it below, but must never re-point an App key.
      appIdFromSingleAppDefault = true;
    }
    if (cachedAppResolution.kind === 'multi-app' && opened) {
      mcpLog('warn', 'multi_app_session_opened_without_selection', {
        userId: auth.userId,
      });
    }
    // 'no-app': continue without setting appId; downstream tool calls
    // fail with their existing errors (zero-App fall-through unchanged
    // from spec 025).
  }

  // #1012: the client's stable instance id, if it opted in. Read here — at
  // session construction — because that is the one moment a restore is useful:
  // the selections must be in place before the first tool call, not after one
  // has already been refused.
  const clientKey = namedSelection ? null : selectionClientKey(req.headers[CLIENT_KEY_HEADER], auth);

  // Restore this client's durable selections, re-authorized (see
  // loadMcpSessionState — a stored selection is a cache of a choice, never a
  // grant). Applied to `auth` before the server instance closes over it, so
  // every downstream `if (!auth.appId)` sees the restored value with no
  // per-tool plumbing — the same shape requireAppScope already relies on.
  const restored = namedSelection ?? await loadMcpSessionState(db, auth, clientKey);
  // Precedence, strongest first (PR #1013 review, Codex P1):
  //
  //   1. an App-KEY credential — App identity IS the credential and a stored
  //      selection must never re-point it (`appIdFromSingleAppDefault` is false
  //      there, and `loadMcpSessionState` returns nothing for a userId-less
  //      principal anyway);
  //   2. this client's EXPLICIT stored selection, re-authorized above;
  //   3. the regime-a single-App default.
  //
  // 2 outranking 3 is the fix: a user who explicitly chose App A can later drop
  // to exactly one AppMember row (say App B) while remaining a valid
  // participant in A by org CONTRIBUTOR or ownership. `resolveAppForRequest`
  // then resolves B as "their only App", and taking that over the choice they
  // actually made would silently retarget the next App-scoped write. A stated
  // preference outranks an inferred default whenever it still authorizes.
  if (restored.appId && (!auth.appId || appIdFromSingleAppDefault)) {
    const overrodeDefault = auth.appId !== undefined && auth.appId !== restored.appId;
    auth.appId = restored.appId;
    auth.organizationId = restored.organizationId ?? undefined;
    if (opened) {
      mcpLog('info', 'mcp_session_state_restored', {
        userId: auth.userId,
        appId: restored.appId,
        restoredMemory: Boolean(restored.memoryUrn),
        overrodeSingleAppDefault: overrodeDefault,
        reconnect: opened.isReconnect,
      });
    }
  }
  return { cachedAppResolution, clientKey, restored };
}

async function openOrRejectMcpSession(
  req: Request,
  res: Response,
  sessionId: string | undefined,
  held: { reservation?: McpSessionReservation },
): Promise<void> {
  // Stale session — the client presented a session ID we don't know
  // (typically: the server restarted and the in-memory registry was wiped).
  // Per the MCP streamable-HTTP spec the recoverable signal is HTTP 404
  // ("Session not found"): on a 404 the client MUST transparently start a
  // new session with a fresh InitializeRequest, and work resumes. Anything
  // else — in particular the 400 "Server not initialized" the SDK emits if
  // we feed a non-initialize request to a brand-new transport — is a
  // generic protocol error the client gives up on, permanently severing
  // the connection until the client itself restarts.
  //
  // Initialize requests fall through: the block below builds a fresh
  // transport for them (reusing the presented session ID, so a client that
  // re-inits with a stale ID keeps working). No auth is required to learn
  // "session not found" — session IDs are server-generated UUIDs and the
  // DELETE handler already answers 404 pre-auth for unknown sessions.
  if (sessionId) {
    const body: unknown = req.body;
    const hasInitialize = Array.isArray(body)
      ? body.some((m) => isInitializeRequest(m))
      : isInitializeRequest(body);
    if (!hasInitialize) {
      // #1009 (PR #1011 review, Codex P1 + Copilot): remember that THIS PROCESS
      // has just told a client its session is gone. A spec-compliant client
      // reacts to this 404 by re-initializing WITHOUT a session header
      // (server.session-revival.test.ts), so the next request carries nothing
      // to correlate on — `Boolean(sessionId)` alone catches only the minority
      // of clients that re-init while still sending the stale id, which would
      // have left the primary post-restart path reporting a fresh connection.
      // This timestamp is the only signal that survives the gap.
      lastStaleSessionAt = Date.now();
      mcpLog('info', 'stale_mcp_session_404', { mcpSessionId: sessionId, method: req.method });
      respondMcpSessionNotFound(res);
      return;
    }
  }

  // New session — authenticate. Accept JWT users (userId/clientId set by
  // resolveAuthContext) OR App Keys (appId set) OR User API Keys (userId
  // set without appId, per spec 025-oauth-for-mcp). App Keys are the
  // canonical way for hadron-client / Claude Code MCP / Cursor / etc. to
  // authenticate; user-credential MCP arrives via OAuth or portal-minted
  // hdr_user_<…> bearer tokens.
  const { auth } = await resolveCredentialContextWithStatus(req, db);
  // Admin impersonation: impersonation tokens are not accepted on /mcp (v1).
  // MCP binds credential identity at session init. Ordinary-user roles are
  // refreshed per request below, but the impersonation SESSION row's full
  // stop/expiry/membership contract is not, so the revalidation that makes
  // impersonation safe on /graphql cannot hold here. Rejecting at init is
  // sufficient — an established session was never minted from one.
  if (auth.impersonation) {
    res.status(401).json({ error: 'Impersonation tokens are not accepted on /mcp' });
    return;
  }
  const surfaceRefusal = oauthSurfaceRefusal(auth, 'mcp');
  if (surfaceRefusal) {
    res.setHeader('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="mcp"');
    // #1303: the same matchable fields as the account surfaces (@copilot, PR
    // #1306); prose and status unchanged.
    res.status(403).json({ error: oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential does not grant MCP access'), code: 'FORBIDDEN', ...surfaceRefusal });
    return;
  }
  // #5097: a billing-only principal does the ledger writes on GraphQL and opens no MCP connection.
  if (refuseBillingOnlyMcp(auth, res)) return;
  if (!auth.appId && !auth.userId && !auth.clientId) {
    // Advertise the protected-resource metadata URL per RFC 9728 §5.1 so
    // MCP-spec-compliant clients (Claude Desktop, MCP Inspector) can
    // discover the OAuth authorization server and walk the OAuth dance.
    //
    // Origin resolution is delegated to `getServerOrigin` so this path
    // shares the same precedence as the discovery endpoints (the
    // `BASE_URL` env var when set, else
    // `req.protocol + req.get('host')`). Without that consolidation,
    // a misconfigured deployment could emit an `https://` issuer in
    // the AS metadata but an `http://` URL in this WWW-Authenticate
    // header (or vice versa) — same root cause as the original
    // catch-all "everything is http://" production bug.
    respondMcpAuthenticationRequired(req, res);
    return;
  }

  await bindPresentedSession(req, db, auth);

  // #2261: reserve capacity NOW, before the first await below, so concurrent initializes cannot jointly exceed
  // the per-principal cap. The key is read before `auth.appId` is filled in from a default or a restored selection.
  const principalKey = mcpPrincipalKey(auth);
  const reservation = reserveMcpSession(principalKey, res);
  if (!reservation) {
    // Either refused with a 429, or the response had already ended and there is nothing to answer.
    return;
  }
  held.reservation = reservation;

  // #1009: is this session replacing one the client had already been using?
  // Two shapes — a re-initialize still carrying the stale id (certain), or a
  // headerless re-initialize shortly after this process 404'd someone's session
  // (the spec-compliant path, correlated at process level). See
  // `isLikelyReconnect`. Everything per-session was just reset underneath a
  // client that will not mention it, so the tools need to be able to say so.
  const isReconnect = isLikelyReconnect(sessionId);

  const { cachedAppResolution, clientKey, restored } = await prepareMcpPrincipal(req, auth, { isReconnect });

  // Session not found or no session — create a new one.
  // This handles both first-time connections and reconnections after server restart.
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: sessionId
      ? () => sessionId  // Reuse the client's session ID so it doesn't need to re-init
      : () => randomUUID(),
  });

  const mcpServer = createMcpServerInstance(
    auth,
    () => transport.sessionId,
    cachedAppResolution,
    {
      isReconnect,
      clientKey,
      restoredMemoryUrn: restored.memoryUrn,
      restoredOrgId: restored.activeOrgId,
      restoredScopeId: restored.activeScopeId,
    },
  );

  transport.onclose = () => {
    const sid = transport.sessionId;
    if (sid) unregisterMcpTransport(sid, transport);
  };

  await mcpServer.connect(transport);

  // Handle the request with the new transport
  await transport.handleRequest(req, res, req.body);

  const sid = transport.sessionId;
  if (sid) {
    // Convert the reservation into the registered entry with nothing awaited between the two. If the response
    // ended while this handler was suspended, the reservation is already cancelled and its slot freed: do not
    // register, or a burst of aborted initializes would exceed the cap (#2261 review, Dara/Colin P2).
    if (reservation.convert()) {
      transports.set(sid, { transport, auth, requestTail: Promise.resolve(), principalKey, inFlight: 0, streams: new Set(), lastActivityAt: Date.now() });
    } else {
      unregisterMcpTransport(sid, transport);
      await transport.close().catch(() => undefined);
    }
  } else {
    reservation.convert();
  }
}

// ── #2605: sessionless serving, behind MCP_SERVING_MODE (off by default) ─────────────────────────────────────────────
//
// The ruled end state of /mcp (Holger, 2026-11-20): the server keeps nothing about a connection, so any request can be
// served by any process. This path exists beside the sessionful one so it can merge without serving anyone and be
// tested first (ruling 8); the setting and the sessionful code are removed together once it has replaced them.
//
// One server instance is built per request by the SDK's per-request handler, which serves both protocol eras on one
// endpoint: a 2025-era client's `initialize` gets no `Mcp-Session-Id` and its later requests are served without one,
// and a 2026-07-28 client is served natively. GET and DELETE answer 405: there is no stream to open and no session to
// end.
//
// What a request gets instead of connection state:
//   - its credential, resolved on every request (so a revoked credential or a changed role takes effect at once);
//   - a named session (#5857, plan H1/H2): the `X-Hadron-Session` header, or the `session` argument of a tool call (an id,
//     or the handle the server minted when the session opened), supplies the call's App, memory, organization and scope
//     from that session's record, re-authorized as the caller is now (src/lib/mcpNamedSession.ts); on a pure App key it
//     narrows reach exactly as it does on the sessionful path. A name that is not one of the caller's open sessions answers
//     `[session_not_bound]` from every tool call before anything is read or written; a request naming two different
//     sessions is refused (400, `SESSION_NAME_CONFLICT`);
//   - otherwise its stored selections (`prepareMcpPrincipal`, keyed by client id header or OAuth client).
// Nothing is remembered between two requests of one client except what a named session's record or the client's stored
// selection holds: a selection made by a caller with no stored-selection key and no named session lasts for that one request.
//
// Known limits, and why the mode is off (each must be settled before it is turned on):
//   - The stored selection is read on EVERY request, so two chats that present one credential (two conversations in
//     one connector) move each other's App and memory between calls, with no warning. Sessionful serving reads it only
//     when a connection is opened. Pinned in server.sessionless2605.test.ts. A chat that names its session (#5857) is not affected;
//     one that names none still is (stored defaults per chat are H3's follow-up).
//   - No bound on requests in flight (plan Q6). That includes `subscriptions/listen`, a long-lived SSE response over
//     POST, which the 405 does not stop and the stopping-drain shutdown close (#3797) does not track. The SDK's own cap
//     on listen streams (1024) is one pool for every principal, so one caller can fill it for all.
//   - Encrypted memories cannot be unlocked: `hadron_unlock_memory` and `hadron_lock_memory` hold the key per
//     connection and answer "No active MCP session." here.
//   - Turning the mode back off strands connected clients: they send no `Mcp-Session-Id`, and the sessionful path
//     answers a non-initialize request without one with the SDK's 400 "Server not initialized", which clients treat
//     as fatal until they restart.

/** The exact value that selects sessionless serving. Anything else, including unset, is today's sessionful serving. */
export const MCP_SERVING_MODE_SESSIONLESS = 'sessionless';

/** Read per request, so the mode changes with a restart and no redeploy. */
export function mcpServingMode(): 'sessionful' | 'sessionless' {
  return process.env.MCP_SERVING_MODE === MCP_SERVING_MODE_SESSIONLESS ? 'sessionless' : 'sessionful';
}

/** The `id` of a body that is ONE JSON-RPC request carrying one; null for a notification, a batch or anything else. */
function singleRequestId(body: unknown): string | number | null {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return null;
  const id = (body as { id?: unknown }).id;
  return typeof id === 'string' || typeof id === 'number' ? id : null;
}

/** The JSON-RPC messages of a request body (one, or a batch), tolerating any other shape. */
function jsonRpcMessages(body: unknown): Array<{ method?: unknown; id?: unknown }> {
  const items = Array.isArray(body) ? body : [body];
  return items.filter((m): m is { method?: unknown; id?: unknown } => typeof m === 'object' && m !== null);
}

const MCP_SESSION_HEADER_NAME = 'X-Hadron-Session';

/** What `handleMcpSessionlessRequest` settled about the principal, handed to the per-request factory. */
interface SessionlessPrincipal {
  auth: AuthContext;
  cachedAppResolution: AppResolution | null;
  clientKey: string | null;
  restored: RestoredMcpSelection;
  /** #5857: the session the request named and the request layer bound; its record supplied `restored`. */
  namedSessionId?: string;
  /** #5857: the request named a session that is not one of the caller's open sessions. */
  namedSessionRefused?: boolean;
}

/** The key under the SDK's pass-through `authInfo.extra` that carries the {@link SessionlessPrincipal}. */
const SESSIONLESS_PRINCIPAL_KEY = 'hadronPrincipal';

const sessionlessMcpHandler = createMcpHandler(
  ({ authInfo }) => {
    const principal = authInfo?.extra?.[SESSIONLESS_PRINCIPAL_KEY] as SessionlessPrincipal | undefined;
    // Only handleMcpSessionlessRequest calls this handler, and it always passes one. Building an instance for nobody
    // would be an unauthenticated tool surface, so refuse instead.
    if (!principal) throw new Error('sessionless MCP request reached the server factory without a principal');
    return createMcpServerInstance(principal.auth, () => undefined, principal.cachedAppResolution, {
      isReconnect: false,
      sessionless: true,
      namedSessionId: principal.namedSessionId,
      namedSessionRefused: principal.namedSessionRefused,
      clientKey: principal.clientKey,
      restoredMemoryUrn: principal.restored.memoryUrn,
      restoredOrgId: principal.restored.activeOrgId,
      restoredScopeId: principal.restored.activeScopeId,
    });
  },
  {
    // Fixed text only: an SDK error can quote request content.
    onerror: (error) => mcpLog('error', 'mcp_sessionless_handler_error', sessionlessFaultFields(error)),
  },
);
const sessionlessMcpExpressAdapter = toNodeHandler(sessionlessMcpHandler, {
  onerror: (error) => mcpLog('error', 'mcp_sessionless_adapter_error', sessionlessFaultFields(error)),
});

/** Serve one /mcp request with no session (see the section comment above). */
export async function handleMcpSessionlessRequest(req: Request, res: Response): Promise<void> {
  try { await dispatchMcpSessionlessRequest(req, res); }
  catch (error) { if (!respondSessionSuperseded(res, error)) throw error; }
}

async function dispatchMcpSessionlessRequest(req: Request, res: Response): Promise<void> {
  // Before authentication, like the unknown-session 404 of the sessionful path: the answer is the same for everyone
  // and says nothing about any principal.
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    res.status(405).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null });
    return;
  }

  // The same refusals, in the same order, as a connection being opened (openOrRejectMcpSession), with one difference:
  // a database failure answers 503 here (the credential lookup, and below the session binding and the principal's
  // App and stored selections), where the sessionful open lets the error propagate. That path meets it once per
  // connection and answers 503 on an open one (authenticateBoundMcpSession); this path meets it on every request, and
  // Express 4 never answers a rejected async handler.
  let auth: AuthContext;
  try {
    auth = (await resolveCredentialContextWithStatus(req, db)).auth;
  } catch (error) {
    mcpLog('error', 'mcp_sessionless_auth_failed', sessionlessFaultFields(error, { kind: sessionlessFaultKind(error) }));
    res.status(503).json({ error: 'Authentication temporarily unavailable' });
    return;
  }
  if (auth.impersonation) {
    res.status(401).json({ error: 'Impersonation tokens are not accepted on /mcp' });
    return;
  }
  const surfaceRefusal = oauthSurfaceRefusal(auth, 'mcp');
  if (surfaceRefusal) {
    res.setHeader('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="mcp"');
    res.status(403).json({ error: oauthSurfaceRefusalMessage(surfaceRefusal, 'This OAuth credential does not grant MCP access'), code: 'FORBIDDEN', ...surfaceRefusal });
    return;
  }
  // #5097: a billing-only principal does the ledger writes on GraphQL and opens no MCP connection.
  if (refuseBillingOnlyMcp(auth, res)) return;
  if (!auth.appId && !auth.userId && !auth.clientId) {
    respondMcpAuthenticationRequired(req, res);
    return;
  }

  let principal: SessionlessPrincipal;
  try {
    // #5857 (H1): the header is HONOURED now, not refused. A request names its session in the header, or in the `session`
    // argument of its tool calls, and the call then resolves its App, memory, organization and scope from that session's
    // record; on a pure App key the session narrows reach exactly as it does on the sessionful path (cor:aut:020:02,
    // cor:agt:020:03, cor:acl:010:04). A request that names two different sessions is refused HERE, before the principal's
    // stored selections are read or anything is bound, because one request carries one resolved selection.
    const named = await namedSessionOfRequest(db, auth, req.headers['x-hadron-session'], req.body);
    if (named.conflict) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32600, message: `This request does not name one session consistently: the ${MCP_SESSION_HEADER_NAME} header, the session argument of its calls and a hadron_end_session id must all name the same session. A call that names none runs on your stored selection, so in a batch either every call names the session or one ${MCP_SESSION_HEADER_NAME} header names it for all. Nothing was read or written.`, data: { code: 'SESSION_NAME_CONFLICT', header: MCP_SESSION_HEADER_NAME } },
        id: singleRequestId(req.body),
      });
      return;
    }
    // `subscriptions/listen` is a long-lived SSE response over POST, which nothing here bounds or drains (plan Q6, T3):
    // answered with a typed refusal, never a stream that holds the request open or an answer that drops it silently.
    const listen = jsonRpcMessages(req.body).find((m) => m.method === 'subscriptions/listen');
    if (listen) {
      res.status(400).json({
        jsonrpc: '2.0',
        error: { code: -32601, message: 'subscriptions/listen is not supported by sessionless MCP serving.', data: { code: 'SUBSCRIPTIONS_LISTEN_UNSUPPORTED' } },
        // A batch is refused whole and no single request id stands for it (JSON-RPC 2.0 §5).
        id: singleRequestId(req.body),
      });
      return;
    }
    // No name: nothing is bound, and this only publishes the validated user behind the request's writes (#2176).
    // A name: bound by id or handle through the ONE ownership check, and refused (never created) when it is not one of
    // the caller's open sessions; its record is then re-authorized into the selection the request runs in.
    let namedSessionId: string | undefined;
    let namedSelection: RestoredMcpSelection | null = null;
    let namedSessionRefused = false;
    if (named.name) {
      const boundId = await bindNamedSession(db, auth, named.name, { resolution: bindResolutionOf(named) });
      const selection = boundId ? await deriveSessionSelection(db, auth, boundId) : null;
      if (boundId && selection) {
        namedSessionId = boundId;
        namedSelection = selection;
        rewriteNamedSessionArguments(req.body, boundId);
      } else {
        // Unknown, foreign, another App's, ended, dormant, expired, or one whose App or organization is out of reach:
        // one answer. Nothing it names is adopted, so unbind what the check just bound.
        namedSessionRefused = true;
        namedSelection = {};
        auth.sessionId = undefined;
        auth.sessionBindingRefused = true;
        publishActor({ workerId: null, agentId: null });
      }
    } else {
      await bindPresentedSession(req, db, auth);
    }
    // #2123: session-sensitive consumers read THIS request's binding result.
    auth.requestSession = { sessionId: auth.sessionId, refused: auth.sessionBindingRefused === true };
    const { cachedAppResolution, clientKey, restored } = await prepareMcpPrincipal(req, auth, null, namedSelection);
    principal = { auth, cachedAppResolution, clientKey, restored, namedSessionId, namedSessionRefused };
  } catch (error) {
    // A superseded session keeps its own refusal; anything else here is the database (see above).
    if (respondSessionSuperseded(res, error)) return;
    const kind = sessionlessFaultKind(error);
    mcpLog('error', 'mcp_sessionless_prepare_failed', sessionlessFaultFields(error, { kind }));
    // An outage keeps the 503 body. A bug is an unexpected error (cor:api:260:01): same status, plus the generic code
    // and the request id, so a caller can quote it and the log line finds it. Nothing says which it was.
    const requestId = typeof res.locals?.requestId === 'string' ? res.locals.requestId : currentRequestId();
    res.status(503).json(kind === 'bug' && requestId
      ? { error: 'Authentication temporarily unavailable', code: INTERNAL_ERROR_CODE, requestId }
      : { error: 'Authentication temporarily unavailable' });
    return;
  }
  // The SDK forwards `req.auth` to the factory untouched and verifies nothing itself. No credential goes in it.
  (req as Request & { auth?: unknown }).auth = { token: '', clientId: '', scopes: [], extra: { [SESSIONLESS_PRINCIPAL_KEY]: principal } };
  await runSessionlessAdapter(req, res);
}

/**
 * The ONE place the sessionless adapter is called. The SDK's node adapter is typed against Node's own request and
 * response, and Express's extend them, so the call needs a cast; it is typed against the adapter's own signature here
 * (and nowhere else), so a change in that signature fails to compile at this line and not at a call site.
 */
type SessionlessAdapterCall = Parameters<typeof sessionlessMcpExpressAdapter>;
function callSessionlessAdapter(req: Request, res: Response): ReturnType<typeof sessionlessMcpExpressAdapter> {
  return sessionlessMcpExpressAdapter(req as SessionlessAdapterCall[0], res as SessionlessAdapterCall[1], req.body);
}

/**
 * The adapter answers a conversion or handler failure itself (a 500 through its onerror fallback); the catch is for
 * what is left (a write to a response whose client went away), because Express 4 never answers a rejected async
 * handler and an unhandled rejection is process-fatal on current Node. Exported for the tests, which drive it with a
 * response whose writes throw.
 */
export async function runSessionlessAdapter(req: Request, res: Response): Promise<void> {
  try {
    await callSessionlessAdapter(req, res);
  } catch (error) {
    mcpLog('error', 'mcp_sessionless_adapter_threw', sessionlessFaultFields(error));
    if (!res.headersSent && !res.writableEnded && !res.destroyed) {
      const requestId = typeof res.locals?.requestId === 'string' ? res.locals.requestId : currentRequestId();
      try {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal error', ...(requestId ? { data: { code: INTERNAL_ERROR_CODE, requestId } } : {}) },
          id: null,
        });
      } catch {
        // The fallback write failed too (the client went away between the checks and the write): nothing is left to answer.
        res.destroy();
      }
    } else res.destroy();
  }
}

/**
 * Handle DELETE requests to close an MCP session.
 */
export async function handleMcpDelete(req: Request, res: Response): Promise<void> {
  const sessionId = req.headers['mcp-session-id'] as string | undefined;
  if (!sessionId || !transports.has(sessionId)) {
    res.status(404).json({ error: 'Session not found' });
    return;
  }

  const active = transports.get(sessionId)!;
  if (!(await authenticateBoundMcpSession(req, res, sessionId, active))) return;
  const { transport } = active;
  // Another close/reconnect may have replaced the transport during auth.
  if (transports.get(sessionId) !== active) {
    respondMcpSessionNotFound(res);
    return;
  }
  await transport.close();
  // close() normally triggers onclose first. Keep this fallback for SDK paths
  // that do not, but make it identity-aware in case a same-ID replacement was
  // registered between onclose and close() settling.
  unregisterMcpTransport(sessionId, transport);
  res.status(200).json({ ok: true });
}
