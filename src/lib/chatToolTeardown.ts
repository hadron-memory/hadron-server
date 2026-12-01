/**
 * #4828 / #4847 (hrn:node:hadronmemory.com:specs:cor:int:030:03, clauses 1-4; V14 of cor:dmo:080:04 is where the sentence came from):
 * the ONE teardown path for the chat tool registrations (Telegram and Slack) of a connection core has deleted: an App or an
 * organization being deleted, the single-connection doors, and the reconciliation of live rows whose owner is already deleted.
 *
 * DURABLE (#4847). The deleting transaction does two things in ONE statement per provider: it soft-deletes the live rows in scope
 * (`WHERE deleted_at IS NULL ... RETURNING`, so a row already deleted is neither touched nor returned) and records one intent per
 * tool registration in `chat_tool_teardown_intents`. The intent has NO foreign key to the App or organization, on purpose: a URN
 * reclaim hard-deletes an App and its connection rows cascade away with it, and the intent must outlive them. After the commit
 * {@link dispatchChatToolTeardown} makes the first attempt; {@link chatToolTeardownSweepTick} retries what is unconfirmed.
 *
 * AN ATTEMPT is claimed by one guarded update (`state = 'PENDING' AND due`), so two sweeps, or a sweep and a dispatch, ask the tool
 * once between them. Only the tool's SUCCESS confirms (clause 3: a tool answers a repeat DELETE with success, hadrontool-telegram#8
 * and hadrontool-slack#6; core never counts a not-found as success on its own account). The wait after attempt n is 5 minutes
 * doubling to at most 6 hours; the tenth failed attempt moves the intent to CAPPED through one guarded update, which raises ONE alarm,
 * after which nothing is retried and nothing is dropped until an operator requeues it ({@link requeueCappedChatToolTeardowns}).
 *
 * RECONCILIATION covers the live rows of an owner that is already deleted, and only those, and queues them through the same intent.
 * A create that will never complete — refused at the authority re-judge (#5610/#5616), its core-row write failed, or its identity
 * unusable (#5618) — records its intent through {@link recordRefusedCreateTeardown}, composed by {@link teardownRefusedCreate}; an id
 * a TERMINAL intent already names records nothing and alarms instead (#5629's gap, made loud by the #5654 fix head).
 * LIMITS, stated: a connection deleted BEFORE this existed has no intent and is not swept (the node: "from now on only"); a
 * registration whose core row was hard-deleted earlier has no row to reconcile from (needs a tool-side listing, out of scope).
 * No admin door reaches a deleted connection: a caller's repeat delete still does nothing (cor:dmo:080:04); the retry is the system's own.
 */
import * as Sentry from '@sentry/node';
import { Prisma, type PrismaClient } from '../generated/prisma/index.js';
import { db as globalDb } from '../integrations/db/client.js';
import { requireOrgRole } from './auth/appParticipantRead.js';
import { toNaiveUtc } from './sessionActivity.js';
import { deleteSlackToolConnection } from './slackClient.js';
import { deleteTelegramToolConnection } from './telegramClient.js';

export type ChatToolKind = 'slack' | 'telegram';
/** One recorded intent: the handle the tool call needs, and the intent's own id (the attempt is claimed on it). */
export interface ChatToolTeardown { kind: ChatToolKind; id: string; provider: string; toolConnectionId: string }
/** An organization (every connection it holds) or an App (its Telegram bot, and the Slack workspaces it is the default App of). */
export type ChatToolScope = { organizationId: string } | { appId: string };
export type TeardownAttempt = 'confirmed' | 'failed' | 'capped' | 'skipped';

/** Ten attempts, then CAPPED with one alarm (cor:int:030:03 clause 4). */
export const CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS = 10;
export const CHAT_TOOL_TEARDOWN_CAPPED_TAG = 'chat_tool_teardown.capped';
/** #5616: a refused create whose teardown intent could not be recorded — the one unrecoverable leak this file has. */
export const CHAT_TOOL_TEARDOWN_UNRECORDED_TAG = 'chat_tool_teardown.refused_create_unrecorded';
/**
 * #5654 fix head (Juniper's blind re-rate F1): a refused create whose tool id a TERMINAL intent already names
 * (CONFIRMED/CAPPED — a re-issued id) records nothing and the sweep never retries a terminal row, so the fresh
 * registration would sit at the tool unobserved. The fresh-intent fix is #5629; until it lands, the skip alarms.
 */
export const CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG = 'chat_tool_teardown.refused_create_terminal_intent';

/** The core table each kind's registrations are rows of. Exhaustive on purpose: a widened ChatToolKind fails to compile here
 * instead of silently routing to the telegram table (the ternary fallthrough #5616's blind review flagged). */
const CHAT_TOOL_TABLE: Record<ChatToolKind, Prisma.Sql> = {
  slack: Prisma.raw('slack_connections'),
  telegram: Prisma.raw('telegram_connections'),
};
/** Intents one sweep pass attempts at most; the rest wait for the next pass (oldest, never-attempted first). */
export const CHAT_TOOL_TEARDOWN_SWEEP_BATCH = 20;
const RECONCILE_BATCH = 100;

type IntentRow = { id: string; kind: string; provider: string; tool_connection_id: string };
const asTeardown = (r: IntentRow): ChatToolTeardown => ({ kind: r.kind as ChatToolKind, id: r.id, provider: r.provider, toolConnectionId: r.tool_connection_id });
const NOW_UTC = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`;

/**
 * The wait after the attempt just made (cor:int:030:03 clause 4): 5 minutes doubling, at most 72 x 5 = 360 minutes (6 hours). ONE
 * fragment, shared by the claim, the sweep's scan and the crash cap, so the three can never disagree about when an intent is due.
 */
const WAIT_AFTER_LAST_ATTEMPT = Prisma.sql`interval '5 minutes' * LEAST(power(2, LEAST(attempts - 1, 7)), 72)`;
/** An intent is DUE when it was never attempted, or its wait has passed. */
const dueAt = (nowUtc: string) => Prisma.sql`(last_attempt_at IS NULL OR last_attempt_at + ${WAIT_AFTER_LAST_ATTEMPT} <= ${nowUtc}::timestamp)`;

/**
 * `WITH gone AS (<the soft-delete, RETURNING id, provider, tool_connection_id>) INSERT <one intent per row>`: the soft-delete and its
 * intents are ONE statement, so they commit together or not at all. A repeat meets the (kind, tool_connection_id) unique key and
 * records nothing. The key is safe for THIS helper's intents because a tool connection id is never reused: every registration mints
 * a fresh one, and both connection tables hold a UNIQUE tool_connection_id over live AND soft-deleted rows, so an id a delete-time
 * intent names (its connection_id) can never be minted into a second core row (pinned in chatToolTeardown4847.test.ts). A
 * refused-create intent (#5616/#5618) carries connection_id NULL and names an id NO core row ever held: a later create can win that
 * id into a live row, so for those the liveness judgment is not the key's job — the record-time WHERE NOT EXISTS refuses a live
 * holder, and the attempt-time #5616 cancel withdraws an intent a live row has come to hold.
 * A hard-deleted row (a URN reclaim) is covered only by the tool's own contract: a registration id is never minted twice
 * (cor:int:030:03 clause 3, still Proposed: the contract is the tool's, and this code relies on it). The same contract has a
 * tool-side corollary: a future purge of soft-deleted connection rows in hadrontool-telegram or hadrontool-slack must keep a
 * tombstone for the id, or a repeat DELETE would answer not-found, which core never counts as success, and retry to the cap
 * (the comment in each tool's src/routes/connections.ts, hadrontool-telegram#9 and hadrontool-slack#7). One path
 * serves the doors, the org and App paths and the reconciliation without ever doubling an intent.
 */
function recordIntents(kind: ChatToolKind, softDelete: Prisma.Sql): Prisma.Sql {
  return Prisma.sql`
    WITH gone AS (${softDelete})
    INSERT INTO chat_tool_teardown_intents (id, kind, provider, tool_connection_id, connection_id, state, attempts, created_at)
    SELECT replace(gen_random_uuid()::text, '-', ''), ${kind}, gone.provider, gone.tool_connection_id, gone.id, 'PENDING', 0, ${NOW_UTC}
    FROM gone
    ON CONFLICT (kind, tool_connection_id) DO NOTHING
    RETURNING id, kind, provider, tool_connection_id`;
}
const telegramRows = (where: Prisma.Sql, deletedBy: string | null) => Prisma.sql`
  UPDATE telegram_connections SET deleted_at = ${NOW_UTC}, deleted_by = ${deletedBy}
  WHERE ${where} AND deleted_at IS NULL RETURNING id, provider, tool_connection_id`;
const slackRows = (where: Prisma.Sql, deletedBy: string | null) => Prisma.sql`
  UPDATE slack_connections SET deleted_at = ${NOW_UTC}, deleted_by = ${deletedBy}
  WHERE ${where} AND deleted_at IS NULL RETURNING id, provider, tool_connection_id`;

/**
 * INSIDE the deleting transaction: soft-delete every LIVE row in scope and record its intent. Returns the intents this call
 * recorded, for {@link dispatchChatToolTeardown} to attempt after the commit (a rolled-back delete records and asks nothing).
 */
export async function softDeleteChatToolConnections(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  scope: ChatToolScope,
  deletedBy: string | null,
): Promise<ChatToolTeardown[]> {
  const telegramWhere = 'organizationId' in scope ? Prisma.sql`organization_id = ${scope.organizationId}` : Prisma.sql`app_id = ${scope.appId}`;
  const slackWhere = 'organizationId' in scope ? Prisma.sql`organization_id = ${scope.organizationId}` : Prisma.sql`default_app_id = ${scope.appId}`;
  const telegram = await tx.$queryRaw<IntentRow[]>(recordIntents('telegram', telegramRows(telegramWhere, deletedBy)));
  const slack = await tx.$queryRaw<IntentRow[]>(recordIntents('slack', slackRows(slackWhere, deletedBy)));
  return [...telegram, ...slack].map(asTeardown);
}

/**
 * One connection from a single-connection door, already soft-deleted by that door's own guarded update: record its intent. Run in
 * the same transaction as that update. Returns the intent to dispatch, or null when one already exists for the registration.
 */
export async function recordChatToolTeardown(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  row: { kind: ChatToolKind; id: string; provider: string; toolConnectionId: string },
): Promise<ChatToolTeardown | null> {
  const rows = await tx.$queryRaw<IntentRow[]>(Prisma.sql`
    INSERT INTO chat_tool_teardown_intents (id, kind, provider, tool_connection_id, connection_id, state, attempts, created_at)
    VALUES (replace(gen_random_uuid()::text, '-', ''), ${row.kind}, ${row.provider}, ${row.toolConnectionId}, ${row.id}, 'PENDING', 0, ${NOW_UTC})
    ON CONFLICT (kind, tool_connection_id) DO NOTHING
    RETURNING id, kind, provider, tool_connection_id`);
  return rows[0] ? asTeardown(rows[0]) : null;
}

/**
 * The teardown intent for a registration NO live core row points at, because the create that minted it will never
 * complete: the authority re-judge refused it (#5610/#5616), the write of the core row failed (#5618 — a P2002
 * duplicate race or any fault), or the tool answered an identity core cannot use (#5618). Nothing was written, so
 * there is no row to soft-delete and no delete-time intent — this insert IS the record
 * (hrn:node:hadronmemory.com:specs:cor:int:030:03 clauses 1-2: the registration exists at the tool and must not
 * outlive a create that will never complete). `connection_id` is NULL on purpose. ONE statement, atomic with the
 * liveness judgment over COMMITTED rows (a create still between its tool call and its write is invisible to it: the
 * accepted #5616 residual): the intent is recorded only while NO live core row holds the tool connection id, so the winner
 * of a concurrent or repeated registration keeps its registration (#4829 idempotency can hand one id to two callers).
 * ON CONFLICT keeps a repeat refusal from doubling the intent. A TERMINAL conflicting intent (CONFIRMED/CAPPED) means
 * nothing will ever retry the registration — the fresh-intent fix is #5629, and the composer alarms on this case
 * ({@link reportIfTerminalIntentBlocks}) so the skip is loud, not silent.
 */
export async function recordRefusedCreateTeardown(
  db: PrismaClient,
  registration: { kind: ChatToolKind; provider: string; toolConnectionId: string },
): Promise<ChatToolTeardown | null> {
  const table = CHAT_TOOL_TABLE[registration.kind];
  const rows = await db.$queryRaw<IntentRow[]>(Prisma.sql`
    INSERT INTO chat_tool_teardown_intents (id, kind, provider, tool_connection_id, connection_id, state, attempts, created_at)
    SELECT replace(gen_random_uuid()::text, '-', ''), ${registration.kind}, ${registration.provider}, ${registration.toolConnectionId}, NULL, 'PENDING', 0, ${NOW_UTC}
    WHERE NOT EXISTS (SELECT 1 FROM ${table} WHERE tool_connection_id = ${registration.toolConnectionId} AND deleted_at IS NULL)
    ON CONFLICT (kind, tool_connection_id) DO NOTHING
    RETURNING id, kind, provider, tool_connection_id`);
  return rows[0] ? asTeardown(rows[0]) : null;
}

/**
 * #5618 — the ONE teardown every create-that-will-never-complete runs: record ONE intent through
 * {@link recordRefusedCreateTeardown} (atomically with the liveness judgment — a registration whose tool id a live
 * core row holds records nothing, so the race's winner or a #4829 idempotent re-issue keeps its registration), then
 * {@link dispatchChatToolTeardown} attempts the delete at once, and the sweep retries a lost or unconfirmed one. A
 * `toolConnectionId` of null records and attempts nothing — there is no id for an intent to name — and null covers
 * two shapes that are not the same: an invalid-identity answer that named no usable id (the tool-side listing gap the
 * spec states) is the one shape that can orphan a tool-side registration, and there the client logs it loudly; every
 * OTHER error (an HTTP failure, a timeout) reaches these arms too, this path logs nothing for it and the caller's
 * own refusal surfaces the original error — a registration a lost response may have left behind has no id any intent
 * could name. A failure to RECORD never masks the caller's
 * original error, but it is no longer silent ({@link reportUnrecordedRefusedCreate}): without the alarm, the
 * registration would sit at the tool holding tokens with no intent, no row and no sweep — an orphan nobody could see
 * (#5616 review). The two no-intent outcomes that follow a CLEAN insert are distinguished by
 * {@link reportIfTerminalIntentBlocks}: a live core row holding the id is the winner's protection (quiet, #4829), a
 * PENDING conflict is the sweep's (quiet), and a TERMINAL one is the #5629 gap — nothing will ever retry it, so it
 * alarms (#5654 fix head, Juniper's blind re-rate) instead of skipping silently. The arms this serves: the authority
 * re-judge's refusal ({@link rejudgeAuthorityAfterToolCall}, #5610/#5616), the create doors' write-failure catches and
 * the clients' invalid-identity arms (#5618).
 */
export async function teardownRefusedCreate(
  db: PrismaClient,
  registration: { kind: ChatToolKind; provider: string; toolConnectionId: string | null },
): Promise<void> {
  const { kind, provider, toolConnectionId } = registration;
  if (toolConnectionId === null) return; // nothing the intent could name: a no-id invalid-identity answer (client-logged) or an earlier error (the caller's refusal surfaces it)
  const torn = await recordRefusedCreateTeardown(db, { kind, provider, toolConnectionId }).catch((error: unknown) => {
    reportUnrecordedRefusedCreate({ kind, provider, toolConnectionId }, error);
    return null;
  });
  if (torn) {
    dispatchChatToolTeardown([torn]);
  } else {
    // No new intent: the insert conflicted or a live row holds the id (live-held is the winner's protection, PENDING is
    // the sweep's, TERMINAL is #5629's gap — nothing will ever retry it, so it is made loud), OR the record faulted (the
    // .catch above returns null too and has already alarmed; this diagnosis may then add a second log or alarm).
    await reportIfTerminalIntentBlocks(db, { kind, provider, toolConnectionId });
  }
}

/**
 * #5610 — the create doors' authority re-judge, AFTER the tool call, at the write. The tool call is a wait (a live HTTP
 * round-trip to the capability tool); a caller whose admin authority ended during it — membership revoked or soft-deleted,
 * the org soft-deleted — must not get an org-owned connection row holding the bot tokens. The judgement is the door's OWN
 * first check re-run (`requireOrgRole` over the live database state), so a refusal is byte-identical to the one a
 * non-admin gets upfront: no distinct "revoked during the call" answer exists.
 *
 * On ANY failure (the denial, or an operational fault — both mean this path writes no row) the fresh registration is
 * torn down through the GUARANTEED path, not a bare fire-and-forget delete: {@link teardownRefusedCreate} records the
 * intent so a lost in-line delete is retried by the sweep, attempts the delete at once, and the original error is
 * rethrown unchanged. A registration a live core row already holds is left alone.
 */
export async function rejudgeAuthorityAfterToolCall(
  ctx: Parameters<typeof requireOrgRole>[0],
  orgId: string,
  registration: { kind: ChatToolKind; provider: string; toolConnectionId: string },
): Promise<void> {
  try {
    await requireOrgRole(ctx, orgId, 'ADMIN');
  } catch (err) {
    // The refusal still propagates unchanged; only the recording failure is reported, never swallowed silently.
    await teardownRefusedCreate(ctx.db, registration);
    throw err;
  }
}

/** The alarm: ids only, never a token. One event per intent (fingerprint), raised only by the one guarded transition to CAPPED. */
function reportCapped(c: { intentId: string; kind: string; provider: string; toolConnectionId: string; attempts: number }): void {
  console.error(`[chatToolTeardown] ${c.kind} teardown CAPPED after ${c.attempts} attempts: the tool still holds ${c.provider}/${c.toolConnectionId}; an operator must requeue or clean it`);
  try {
    Sentry.captureMessage('Chat tool teardown capped: the tool still holds a registration core could not drop', {
      level: 'error',
      tags: { [CHAT_TOOL_TEARDOWN_CAPPED_TAG]: 'true', kind: c.kind },
      fingerprint: [CHAT_TOOL_TEARDOWN_CAPPED_TAG, c.intentId],
      extra: { intentId: c.intentId, provider: c.provider, toolConnectionId: c.toolConnectionId, attempts: c.attempts },
    });
  } catch { /* an alarm must not break the sweep */ }
}

/**
 * #5616 — the alarm for a refused create whose teardown intent could not be recorded. The refusal itself still propagates
 * unchanged, but the outcome is the one leak the intent exists to prevent: the tool holds a token-bearing registration with
 * NO core row, NO intent and therefore nothing any sweep can retry. Without this event nobody could see it (#5616 review:
 * the old `.catch(() => null)` swallowed it whole). Ids only, never a token; fingerprinted per registration so repeats of
 * one fault group in Sentry (a fingerprint groups, it does not dedupe).
 */
function reportUnrecordedRefusedCreate(r: { kind: ChatToolKind; provider: string; toolConnectionId: string }, error: unknown): void {
  console.error(`[chatToolTeardown] ${r.kind} refused-create teardown intent NOT recorded for ${r.provider}/${r.toolConnectionId}: the tool holds a registration no sweep can retry; an operator must clean it`, error);
  try {
    Sentry.captureMessage('Chat tool refused-create teardown intent not recorded: the tool holds a registration core cannot retry', {
      level: 'error',
      tags: { [CHAT_TOOL_TEARDOWN_UNRECORDED_TAG]: 'true', kind: r.kind },
      fingerprint: [CHAT_TOOL_TEARDOWN_UNRECORDED_TAG, r.toolConnectionId],
      extra: { kind: r.kind, provider: r.provider, toolConnectionId: r.toolConnectionId },
    });
  } catch { /* an alarm must not break the refusal */ }
}

/**
 * #5654 fix head — the alarm for a refused create whose tool id a TERMINAL intent already names (CONFIRMED: the tool
 * answered this delete once; CAPPED: the retries were exhausted). The insert recorded nothing, the sweep never retries
 * a terminal row, and #5629's fresh-intent fix has not landed, so the failed create's registration would sit at the
 * tool holding tokens with nothing observing it — Juniper's blind re-rate of #5654 made the skip loud instead of
 * silent. A PENDING conflict stays quiet (the sweep covers it) and a live core row stays quiet (the winner keeps its
 * registration; that silence is #4829's contract). Ids only, never a token. The fingerprint (tag, kind, tool id: the
 * intents' unique key is the (kind, tool id) pair) GROUPS repeats of one registration in Sentry; it does not dedupe them,
 * so every refused create over a terminal intent still sends an event.
 */
function reportTerminalIntentBlocked(r: { kind: ChatToolKind; provider: string; toolConnectionId: string }, intentState: string): void {
  console.error(`[chatToolTeardown] ${r.kind} refused-create teardown BLOCKED by a ${intentState} intent for ${r.provider}/${r.toolConnectionId}: no active intent can retry it; if the registration survives at the tool, an operator must clean it (a CAPPED intent can be requeued; a CONFIRMED one waits for #5629's fresh intent)`);
  try {
    Sentry.captureMessage('Chat tool refused-create teardown blocked by a terminal intent: the tool may hold a registration no active intent can drop', {
      level: 'error',
      tags: { [CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG]: 'true', kind: r.kind },
      fingerprint: [CHAT_TOOL_TEARDOWN_TERMINAL_INTENT_TAG, r.kind, r.toolConnectionId],
      extra: { kind: r.kind, provider: r.provider, toolConnectionId: r.toolConnectionId, intentState },
    });
  } catch { /* an alarm must not break the refusal */ }
}

/**
 * The composer's null arm, diagnosed — ONE statement reading whether a LIVE core row holds the id and, when not, the
 * state of the intent the insert just conflicted with. Live row: silence (the winner keeps its registration). PENDING:
 * silence (the sweep retries it). CONFIRMED or CAPPED: {@link reportTerminalIntentBlocked} — the one #5629 case
 * nothing can retry. The judgment sees COMMITTED rows (the #5616 limit): a winner landing concurrently makes the alarm
 * spurious (no attempt is dispatched on this path, so nothing withdraws). The insert has just conflicted, so the intent row existed a moment ago; a state read of null (a
 * concurrent winner-cancel removing it) has nothing nameable to alarm about and stays quiet. Never throws: this runs
 * on the refusal path and must not mask the caller's original error.
 */
async function reportIfTerminalIntentBlocks(
  db: PrismaClient,
  registration: { kind: ChatToolKind; provider: string; toolConnectionId: string },
): Promise<void> {
  try {
    const rows = await db.$queryRaw<Array<{ live: boolean; intent_state: string | null }>>(Prisma.sql`
      SELECT EXISTS (SELECT 1 FROM ${CHAT_TOOL_TABLE[registration.kind]}
                     WHERE tool_connection_id = ${registration.toolConnectionId} AND deleted_at IS NULL) AS live,
             (SELECT state FROM chat_tool_teardown_intents
              WHERE kind = ${registration.kind} AND tool_connection_id = ${registration.toolConnectionId}) AS intent_state`);
    const diagnosis = rows[0];
    if (diagnosis && !diagnosis.live && (diagnosis.intent_state === 'CONFIRMED' || diagnosis.intent_state === 'CAPPED')) {
      reportTerminalIntentBlocked(registration, diagnosis.intent_state);
    }
  } catch (error) {
    // The insert already succeeded or faulted loudly above; a fault here changes nothing about the caller's outcome.
    console.error(`[chatToolTeardown] ${registration.kind} refused-create teardown conflict diagnosis failed for ${registration.provider}/${registration.toolConnectionId}:`, error);
  }
}

/**
 * One attempt on one intent, claimed by a single guarded update (PENDING, due, under the cap): a concurrent caller, or an intent
 * confirmed, capped, not yet due or unknown, is 'skipped' and asks the tool nothing. The tool's success confirms; anything else is a
 * failed attempt; the tenth failure caps the intent and raises the alarm once. Never throws.
 *
 * #5616: liveness is re-judged at DELETE time. A refused-create intent was recorded while no live core row held the
 * registration, but that judgment saw only COMMITTED rows — #4829 idempotency can hand one tool id to two callers, and the
 * winner's row may land after the loser's intent. A live row now holding the id disproves the intent's premise (no core row
 * will EVER point at the registration), so the intent is CANCELLED — deleted, not left to spin — and the winner keeps its
 * registration. Every other intent source is unaffected by construction: its core row was soft-deleted in the same
 * transaction that recorded the intent, and `tool_connection_id` is unique over live AND soft-deleted rows, so no live row
 * can hold the id. The residual window (a winner row committing between this check and the tool's delete) is the accepted
 * residual of #5616's review: the cancel re-check and the tool's delete are two statements, and no atomic form spans them.
 */
export async function attemptChatToolTeardown(db: PrismaClient, intentId: string, now: Date = new Date()): Promise<TeardownAttempt> {
  const nowUtc = toNaiveUtc(now);
  const claimed = await db.$queryRaw<Array<{ kind: string; provider: string; tool_connection_id: string; attempts: number }>>(Prisma.sql`
    UPDATE chat_tool_teardown_intents SET attempts = attempts + 1, last_attempt_at = ${nowUtc}::timestamp
    WHERE id = ${intentId} AND state = 'PENDING' AND attempts < ${CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS}
      AND ${dueAt(nowUtc)}
    RETURNING kind, provider, tool_connection_id, attempts`);
  const intent = claimed[0];
  if (!intent) return 'skipped';
  // The winner/loser cancel (#5616): delete the intent, never the winner's registration. ($queryRaw, not $executeRaw, so
  // a stubbed client whose outcome WRITE fails still reaches the tool call — the #4945 retry contract.)
  const cancelled = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    DELETE FROM chat_tool_teardown_intents
    WHERE id = ${intentId} AND state = 'PENDING'
      AND EXISTS (SELECT 1 FROM ${CHAT_TOOL_TABLE[intent.kind as ChatToolKind]}
                  WHERE tool_connection_id = ${intent.tool_connection_id} AND deleted_at IS NULL)
    RETURNING id`);
  if (cancelled.length === 1) return 'skipped';
  const call = intent.kind === 'slack' ? deleteSlackToolConnection : deleteTelegramToolConnection;
  const confirmed = await Promise.resolve().then(() => call(intent.provider, intent.tool_connection_id)).then((ok) => ok === true, () => false);
  if (confirmed) {
    await db.$executeRaw`UPDATE chat_tool_teardown_intents SET state = 'CONFIRMED', confirmed_at = ${nowUtc}::timestamp WHERE id = ${intentId} AND state = 'PENDING'`;
    return 'confirmed';
  }
  const capped = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE chat_tool_teardown_intents SET state = 'CAPPED', capped_at = ${nowUtc}::timestamp
    WHERE id = ${intentId} AND state = 'PENDING' AND attempts >= ${CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS} RETURNING id`;
  if (capped.length > 0) {
    reportCapped({ intentId, kind: intent.kind, provider: intent.provider, toolConnectionId: intent.tool_connection_id, attempts: intent.attempts });
    return 'capped';
  }
  return 'failed';
}

const inFlight = new Set<Promise<unknown>>();

/** Test hook: resolves once every attempt {@link dispatchChatToolTeardown} started has finished (the dispatch is fire-and-forget). */
export async function chatToolTeardownIdle(): Promise<void> {
  while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
}

/** After the commit: the first attempt on each recorded intent. Fire-and-forget; one tool failing never stops another or fails the delete. */
export function dispatchChatToolTeardown(teardowns: readonly ChatToolTeardown[]): void {
  for (const t of teardowns) {
    const attempt = attemptChatToolTeardown(globalDb, t.id)
      .catch((error: unknown) => {
        console.error(`[chatToolTeardown] ${t.kind} teardown attempt failed for ${t.provider}/${t.toolConnectionId}:`, error);
      })
      .finally(() => { inFlight.delete(attempt); });
    inFlight.add(attempt);
  }
}

/**
 * Queue the live connections of an owner that is ALREADY deleted (a live row whose App, or whose organization, is soft-deleted;
 * for Slack, whose default App or organization is), through the same intent. Only those: a live owner's row is never reached.
 * Bounded per call: at most `limit` rows of each kind; `FOR UPDATE SKIP LOCKED` so two instances do not fight over a row. Returns
 * how many rows it queued. #5381: each batch is a MATERIALIZED CTE, run once. As an `id IN (subquery)` a nested-loop plan rescanned
 * the LIMIT ... SKIP LOCKED subquery per outer row, each rescan skipping the rows just soft-deleted and taking the next, so one call
 * could queue far more than `limit` rows. The reconcile's bound lives only here (hrn:node:hadronmemory.com:specs:cor:int:030:03
 * states none). The owner predicate is judged once, under the lock, in the batch; the outer UPDATE repeats only the liveness check.
 */
export async function reconcileOrphanedChatToolConnections(db: PrismaClient, limit = RECONCILE_BATCH): Promise<number> {
  const telegram = await db.$queryRaw<IntentRow[]>(recordIntents('telegram', Prisma.sql`
    WITH batch AS MATERIALIZED (
      SELECT c.id FROM telegram_connections c
      WHERE c.deleted_at IS NULL
        AND (EXISTS (SELECT 1 FROM apps a WHERE a.id = c.app_id AND a.deleted_at IS NOT NULL)
          OR EXISTS (SELECT 1 FROM organizations o WHERE o.id = c.organization_id AND o.deleted_at IS NOT NULL))
      ORDER BY c.id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    UPDATE telegram_connections t SET deleted_at = ${NOW_UTC}, deleted_by = 'system:reconcile'
    FROM batch WHERE t.id = batch.id AND t.deleted_at IS NULL
    RETURNING t.id, t.provider, t.tool_connection_id`));
  const slack = await db.$queryRaw<IntentRow[]>(recordIntents('slack', Prisma.sql`
    WITH batch AS MATERIALIZED (
      SELECT c.id FROM slack_connections c
      WHERE c.deleted_at IS NULL
        AND (EXISTS (SELECT 1 FROM apps a WHERE a.id = c.default_app_id AND a.deleted_at IS NOT NULL)
          OR EXISTS (SELECT 1 FROM organizations o WHERE o.id = c.organization_id AND o.deleted_at IS NOT NULL))
      ORDER BY c.id LIMIT ${limit} FOR UPDATE SKIP LOCKED)
    UPDATE slack_connections t SET deleted_at = ${NOW_UTC}, deleted_by = 'system:reconcile'
    FROM batch WHERE t.id = batch.id AND t.deleted_at IS NULL
    RETURNING t.id, t.provider, t.tool_connection_id`));
  return telegram.length + slack.length;
}

/**
 * Cap what a crash left behind: an intent still PENDING with every attempt used (the tenth claim ran, the process died before it
 * recorded the outcome) can never be claimed again, so without this it would sit PENDING, silent, forever. Once its last wait has
 * passed it is CAPPED through the same guarded transition, with the one alarm. Returns how many it capped.
 */
async function capExhausted(db: PrismaClient, now: Date): Promise<number> {
  const nowUtc = toNaiveUtc(now);
  const rows = await db.$queryRaw<Array<{ id: string; kind: string; provider: string; tool_connection_id: string; attempts: number }>>(Prisma.sql`
    UPDATE chat_tool_teardown_intents SET state = 'CAPPED', capped_at = ${nowUtc}::timestamp
    WHERE state = 'PENDING' AND attempts >= ${CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS}
      AND last_attempt_at + ${WAIT_AFTER_LAST_ATTEMPT} <= ${nowUtc}::timestamp
    RETURNING id, kind, provider, tool_connection_id, attempts`);
  for (const r of rows) reportCapped({ intentId: r.id, kind: r.kind, provider: r.provider, toolConnectionId: r.tool_connection_id, attempts: r.attempts });
  return rows.length;
}

/**
 * One bounded sweep pass: reconcile live rows of deleted owners, cap what a crash left exhausted, then attempt every intent that is
 * due (PENDING, under the cap, its wait passed), oldest first. Never throws on one intent; a pass over nothing does nothing.
 */
export async function chatToolTeardownSweepTick(
  db: PrismaClient,
  now: Date = new Date(),
): Promise<{ reconciled: number; capped: number; attempted: number; confirmed: number }> {
  const reconciled = await reconcileOrphanedChatToolConnections(db);
  let capped = await capExhausted(db, now);
  const nowUtc = toNaiveUtc(now);
  const due = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM chat_tool_teardown_intents
    WHERE state = 'PENDING' AND attempts < ${CHAT_TOOL_TEARDOWN_MAX_ATTEMPTS}
      AND ${dueAt(nowUtc)}
    ORDER BY last_attempt_at NULLS FIRST, id LIMIT ${CHAT_TOOL_TEARDOWN_SWEEP_BATCH}`);
  let attempted = 0;
  let confirmed = 0;
  for (const { id } of due) {
    let outcome: TeardownAttempt;
    try { outcome = await attemptChatToolTeardown(db, id, now); } catch (error) { console.error('[chatToolTeardown] sweep attempt failed:', error); continue; }
    if (outcome === 'skipped') continue;
    attempted++;
    if (outcome === 'confirmed') confirmed++;
    if (outcome === 'capped') capped++;
  }
  return { reconciled, capped, attempted, confirmed };
}

/** The operator's lever: put CAPPED intents back in the retry from a clean count (one by id, or every one). Returns how many. */
export async function requeueCappedChatToolTeardowns(db: PrismaClient, opts: { id: string } | { all: true }): Promise<number> {
  const where = 'id' in opts ? Prisma.sql`id = ${opts.id} AND` : Prisma.empty;
  const rows = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE chat_tool_teardown_intents SET state = 'PENDING', attempts = 0, last_attempt_at = NULL, capped_at = NULL
    WHERE ${where} state = 'CAPPED' RETURNING id`;
  return rows.length;
}

/** The capped intents (or just the one named by `id`, when it is capped), for an operator: ids and handles only (never a token), oldest cap first. */
export async function listCappedChatToolTeardowns(
  db: PrismaClient,
  opts: { id?: string } = {},
): Promise<Array<{ id: string; kind: string; provider: string; toolConnectionId: string; attempts: number; cappedAt: Date | null }>> {
  return db.chatToolTeardownIntent.findMany({
    where: { state: 'CAPPED', ...(opts.id === undefined ? {} : { id: opts.id }) },
    orderBy: [{ cappedAt: 'asc' }, { id: 'asc' }],
    select: { id: true, kind: true, provider: true, toolConnectionId: true, attempts: true, cappedAt: true },
  });
}
