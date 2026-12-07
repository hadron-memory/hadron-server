import { WORKER_SIGNATURE_DEFAULTS } from '../../modules/platform/lib/workerSignature.js';
import { LIVE_ORG_MEMBERSHIP } from '../../modules/auth/lib/auth/liveOrgMembership.js';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { fileURLToPath } from 'url';
import { Client } from 'pg';
import { generateId } from '../lib/id.js';
import { join } from 'path';
import { tmpdir } from 'os';
import { stringify } from 'yaml';
import { createHash, randomBytes } from 'crypto';
import { APP_KEY_PREFIX } from '../../modules/auth/middleware/auth.js';
import type { PrismaClient, Role } from '../../generated/prisma/index.js';
import type { Request, Response } from 'express';
import { vi, expect } from 'vitest';
import { drainNodeUsage } from '../../modules/analytics/lib/usageRecorder.js';
import { clearPriceCache } from '../../modules/billing/lib/metering/priceCache.js';

/** Build a deterministic test App key with the canonical `hdr_app_` prefix. */
export function buildAppKey(suffix?: string): string {
  const body = suffix ?? randomBytes(32).toString('hex');
  return `${APP_KEY_PREFIX}${body}`;
}

// ---------------------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------------------

const CHAT_SEQ_INDEX_NAME = 'nodes_chat_message_seq_unique_idx';
const CHAT_SEQ_INVARIANTS_SQL = readFileSync(
  fileURLToPath(new URL('../../../prisma/chat-seq-invariants.sql', import.meta.url)),
  'utf8',
);

/**
 * #992 — per-worker state for the seq-unique index restore below. One vitest
 * worker process owns exactly one database clone for its whole life
 * (src/test/perWorkerDb.ts), so a process-local flag is per-database.
 */
let chatSeqIndexKnownPresent = false;

/**
 * #992 — suspend the per-chat message-seq uniqueness constraint on THIS test
 * database, so a fixture can plant the legacy duplicate-seq shape. The
 * constraint is the invariant cor:agt:020:04 always promised ("never
 * duplicates"), so those rows are contract-impossible to WRITE now — but
 * they can still EXIST: chats corrupted before the constraint (the #992
 * report's migrated archive) keep their duplicates until each one's approved
 * repair, and every paged reader must stay correct against them. Reader
 * tests pin that with rows planted while the constraint is aside;
 * cleanDb reinstalls it before the next test.
 */
export async function suspendChatSeqUniqueness(db: PrismaClient): Promise<void> {
  await db.$executeRawUnsafe(`DROP INDEX IF EXISTS "${CHAT_SEQ_INDEX_NAME}"`);
  chatSeqIndexKnownPresent = false;
}

/**
 * #992 — make sure the per-chat seq unique index is present on this worker's
 * clone. Called from cleanDb: a reader fixture may have dropped it
 * (suspendChatSeqUniqueness), and vitest workers REUSE one clone across
 * files, so the drop would leak into every later file on this worker and
 * silently disable the constraint for them.
 *
 * Deliberately NO Prisma calls: some tests spy on the client to pin that a
 * path issues no raw queries at all (sessionActivity.dy.test.ts), and a
 * catalog probe through `db` would trip them. The probe and the reinstall
 * both ride a raw pg connection — simple-query mode, since the invariant
 * file is multi-statement and Prisma's prepared statements take exactly
 * one. The process-local flag makes it one connect per worker except after
 * an actual suspension.
 */
async function restoreChatSeqUniqueness(): Promise<void> {
  if (chatSeqIndexKnownPresent) return;
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const probe = await client.query(
      'SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = $1) AS present',
      [CHAT_SEQ_INDEX_NAME],
    );
    if (!probe.rows[0]?.present) await client.query(CHAT_SEQ_INVARIANTS_SQL);
    chatSeqIndexKnownPresent = true;
  } finally {
    await client.end();
  }
}

/** A table name cleanDb may splice into SQL: lower-case snake_case, as every table of the schema is. */
const CLEAN_TABLE_NAME = /^[a-z_][a-z0-9_]*$/;

/**
 * Build the statement cleanDb runs in place of a bare `TRUNCATE <tables>`: one DO block that
 * leaves every listed table empty, and rewrites only the ones that held rows.
 *
 * Why: TRUNCATE gives a table and each of its indexes a new file whether or not the table held a
 * row. cleanDb truncates more than forty tables before every test, and most tests write to few,
 * so under parallel workers the suite spent most of its time creating and unlinking files for
 * tables that were already empty (measured 2026-12-03: about 10 of 13 workers inside these
 * statements at any instant; findings:cleandb-truncates-dominate-suite-time-2026-12-03).
 *
 * What a bare TRUNCATE guaranteed, and how the block keeps each part:
 * - Every listed table is empty afterwards: a table with a row is truncated; one without is
 *   already empty.
 * - With `cascade`, so is every table that references a listed table from outside the list,
 *   however far down the chain, even when the table it references is empty (a nullable or
 *   detached reference): the block follows the foreign keys in the catalog and treats those
 *   tables as listed.
 * - Without `cascade`, a table outside the list that references a listed one is REFUSED with
 *   Postgres's own SQLSTATE (0A000), as TRUNCATE refuses it: a new foreign key still fails every
 *   cleanDb until its table joins the list, whether or not anything holds rows.
 * - A late writer from the previous test cannot slip a row past it: the block takes ACCESS
 *   EXCLUSIVE locks on the same set of tables TRUNCATE locks (the listed tables in the list's
 *   order, then the referencing tables by name), BEFORE it looks for rows. A writer that
 *   committed first is seen and truncated; one that has not is blocked until the block commits.
 *   Looking without the lock would miss an uncommitted row and leak it into the next test.
 *   This holds under READ COMMITTED only, where the look takes a fresh snapshot after the lock
 *   wait. Under REPEATABLE READ or SERIALIZABLE the snapshot predates the wait and a row the
 *   writer committed meanwhile would be read as absent, so the block REFUSES to run there
 *   (25000) rather than leave a row a bare TRUNCATE would have removed.
 *
 * The tables actually truncated are the ones with rows plus the tables that reference them
 * (Postgres refuses to truncate a referenced table alone), named explicitly rather than by
 * CASCADE, so a mistake in the catalog walk is an error and never a silent wider truncate.
 *
 * Limits: a TRUNCATE statement trigger fires only when its table is truncated, so nothing may
 * rely on one firing here while its table is empty, and a list must not name a table that a
 * listed table's trigger truncates (Postgres refuses the nested truncate, 55006). The schema has
 * three: `usage_events` empties `usage_activity_cells` (so cleanDb truncates the cells itself, in
 * a statement of their own), `nodes` resets its totals and is in no list or cascade, and
 * `served_prompts` refuses. truncateRows.test.ts fails on a fourth, so its author reads this. Inheritance children are not followed (the schema has
 * none). The commit skips its WAL flush wait when nothing was truncated; Postgres forces the
 * flush itself when a file is dropped.
 */
export function truncateRowsSql(tables: readonly string[], opts: { cascade?: boolean } = {}): string {
  if (tables.length === 0) throw new Error('truncateRowsSql: no tables');
  for (const t of tables) {
    if (!CLEAN_TABLE_NAME.test(t)) throw new Error(`truncateRowsSql: not a plain table name: ${JSON.stringify(t)}`);
  }
  if (new Set(tables).size !== tables.length) throw new Error('truncateRowsSql: a table is listed twice');
  const listed = tables.map((t) => `'public.${t}'::regclass`).join(', ');
  // Tables that reference `seed` through foreign keys, transitively, `seed` included.
  const referencing = (seed: string) => `WITH RECURSIVE ref(rel) AS (
      SELECT unnest(${seed})
      UNION
      SELECT con.conrelid FROM pg_constraint con JOIN ref ON con.confrelid = ref.rel WHERE con.contype = 'f'
    )`;
  return `DO $clean_db$
DECLARE
  listed CONSTANT oid[] := ARRAY[${listed}]::oid[];
  cascade_ok CONSTANT boolean := ${opts.cascade ? 'true' : 'false'};
  target oid[];
  outside text;
  busy oid[] := '{}';
  doomed text;
  one oid;
  has_row boolean;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'cleanDb: must run under READ COMMITTED, not %: an older snapshot would miss a row a late writer committed while this waited for its locks', current_setting('transaction_isolation')
      USING ERRCODE = '25000';
  END IF;
  PERFORM set_config('synchronous_commit', 'off', true);
  ${referencing('listed')}
  SELECT listed || coalesce(array_agg(rel ORDER BY rel::regclass::text), '{}'::oid[]),
         string_agg(rel::regclass::text, ', ' ORDER BY rel::regclass::text)
    INTO target, outside
    FROM ref WHERE rel <> ALL (listed);
  IF outside IS NOT NULL AND NOT cascade_ok THEN
    RAISE EXCEPTION 'cleanDb: cannot truncate a table referenced in a foreign key constraint: % references a listed table and is not in the list', outside
      USING ERRCODE = '0A000', HINT = 'Add the table to this TRUNCATE list in src/shared/test/helpers.ts cleanDb.';
  END IF;
  EXECUTE 'LOCK TABLE '
    || (SELECT string_agg(u.rel::regclass::text, ', ' ORDER BY u.ord) FROM unnest(target) WITH ORDINALITY AS u(rel, ord))
    || ' IN ACCESS EXCLUSIVE MODE';
  FOREACH one IN ARRAY target LOOP
    EXECUTE 'SELECT EXISTS (SELECT 1 FROM ' || one::regclass::text || ')' INTO has_row;
    IF has_row THEN busy := busy || one; END IF;
  END LOOP;
  IF cardinality(busy) = 0 THEN RETURN; END IF;
  ${referencing('busy')}
  SELECT string_agg(u.rel::regclass::text, ', ' ORDER BY u.ord) INTO doomed
    FROM unnest(target) WITH ORDINALITY AS u(rel, ord)
    WHERE u.rel IN (SELECT ref.rel FROM ref);
  EXECUTE 'TRUNCATE TABLE ' || doomed;
END
$clean_db$`;
}

/**
 * #3835: wait until no other backend of THIS database is mid-statement or
 * holding an open transaction. cleanDb's TRUNCATEs take AccessExclusive one
 * table at a time while a leftover writer (the previous test's git-sync node
 * delete, say) takes RowExclusive on the same tables through FK cascades in a
 * different order, so overlapping them is a lock cycle (40P01), not a wait.
 * Each vitest worker owns its database clone, so every other backend here is
 * this worker's own leftover. Bounded and non-fatal: a backend still busy
 * after the bound is left to the old behavior, with its statement logged.
 */
export async function truncateAfterQuiescence(truncateSql: string, boundMs = 10_000): Promise<void> {
  // A raw pg connection, not the Prisma client: some tests spy on the client to
  // pin that a path issues no raw queries (see restoreChatSeqUniqueness).
  const client = new Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const deadline = Date.now() + boundMs;
    for (;;) {
      const { rows } = await client.query(
        `SELECT state, left(query, 120) AS query FROM pg_stat_activity
         WHERE datname = current_database() AND pid <> pg_backend_pid()
           AND backend_type = 'client backend'
           AND state IN ('active', 'idle in transaction', 'idle in transaction (aborted)')`,
      );
      if (rows.length === 0) break;
      if (Date.now() > deadline) {
        console.warn(`cleanDb: ${rows.length} backend(s) still busy after ${boundMs}ms: ${JSON.stringify(rows)}`);
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    // A writer scheduled before this cleanup may still start after the check
    // above (the snapshot cannot see it). Its node DELETE takes `nodes` first and
    // then its FK cascades take their tables in FK order, while the TRUNCATE takes
    // node_signatures first: a cycle if both are mid-flight. Take `nodes` FIRST and
    // alone. SHARE ROW EXCLUSIVE conflicts with every writer (RowExclusive); while
    // we wait for it we hold nothing, so a writer already inside is waited for and
    // a later one queues behind us on its first node write.
    await client.query('BEGIN');
    try {
      await client.query('LOCK TABLE nodes IN SHARE ROW EXCLUSIVE MODE');
      await client.query(truncateSql);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    }
  } finally {
    await client.end();
  }
}

/**
 * Delete all rows from every table in FK-safe order.
 * Call in beforeEach for DB tests.
 */
export async function cleanDb(db: PrismaClient): Promise<void> {
  // #1189: a late batched usage INSERT takes FK locks on these parents and
  // can deadlock with their DELETE/SetNull cascades. Finish all recorder chunks
  // before deleting any fixture; deleting usage rows last alone is not enough.
  await drainNodeUsage(db);
  // #1631: test-only cleanup bypasses row-delete guards, before deleting owners.
  // #1632: signature records reference passkeys and requests; both refuse a row
  // DELETE while their node exists, so they are truncated with them.
  // #2973: stamp_signing_keys is FK-free itself (node_signatures references IT), so
  // nothing cascades it away — key generations would leak between tests otherwise.
  // #3835: no leftover writer may overlap this TRUNCATE (quiesce, then lock `nodes` first).
  // #3997: secret_events and secret_owner_tombstones are FK-free and append-only by trigger (a row DELETE is refused), so test cleanup truncates them.
  await truncateAfterQuiescence(truncateRowsSql(['node_signatures', 'stamp_signing_keys', 'signing_requests', 'passkey_credentials', 'worker_reference_fences', 'user_deletion_audits', 'agent_clone_audits', 'user_api_key_deletions', 'secret_events', 'secret_owner_tombstones'], { cascade: true }));
  // Pending first-party login states (FK-free; keyed on the OAuth state).
  await db.pendingLoginState.deleteMany();
  // #1079 — the URN alias map. Deliberately FK-FREE: it must outlive the row it
  // describes being hard-deleted, since a published URN keeps being followed
  // afterwards. That also means nothing below cascades it away, so it has to be
  // cleared explicitly or aliases leak between tests.
  await db.urnAlias.deleteMany();
  // #3775 A — the stall evaluator's single bookkeeping row is FK-free, so nothing cascades it away.
  await db.stallEvaluatorState.deleteMany();
  // #4003 — the secrets root's key-check value is FK-free (one row), so nothing cascades it away.
  await db.secretRootCheck.deleteMany();
  // #1667 — the public-link audit is FK-free (it outlives the asset), so nothing cascades it away.
  await db.assetPublicLinkAudit.deleteMany();
  // 036-ai-service-config: configs FK every owner level (incl.
  // hadron_server, which nothing below deletes) — clear them first.
  await db.aiServiceConfig.deleteMany();
  await db.hadronServer.deleteMany();
  // Spec 046 — usage metering. Price rows are cleared LAST, with the usage events that reference them (#5021).
  // #5010: the ledger is append-only by trigger (a row DELETE is refused); TRUNCATE fires no row trigger.
  await db.$executeRawUnsafe(truncateRowsSql(['credit_ledger_entries']));
  // Spec 043 — Slack integration (receipts have no FK; connections FK org + app).
  await db.slackEventReceipt.deleteMany();
  await db.slackConnection.deleteMany();
  // #597 — Telegram (receipts have no FK; connections FK org + app).
  await db.telegramEventReceipt.deleteMany();
  await db.telegramConnection.deleteMany();
  // #4847 — the teardown intents have no foreign key (a URN reclaim's cascade must not take them), so cleanup removes them.
  await db.chatToolTeardownIntent.deleteMany();
  // hadrontool-mcp conduit registry (FKs org only).
  await db.mcpServer.deleteMany();
  // hadrontool-home-assistant registry (FKs org only).
  await db.homeAssistantInstance.deleteMany();
  // hadrontool-resend BYO sender registry (FKs org only).
  await db.resendSender.deleteMany();
  // General secret store (#677) — polymorphic owner, FK-free.
  await db.secret.deleteMany();
  // #1012 — durable per-client MCP selections. FKs user/app/memory, all of
  // which are deleted below, so it has to go first.
  await db.mcpSessionState.deleteMany();
  // Webfetch polling: receipts + origin bindings both FK AppRun.
  await db.webFetchEventReceipt.deleteMany();
  await db.webFetchPollBinding.deleteMany();
  // Spec 040 — headless-run tables (no FKs between them; order-free).
  await db.appRun.deleteMany();
  await db.agentSchedule.deleteMany();
  await db.agentWebhook.deleteMany();
  await db.rateLimitBucket.deleteMany();
  await db.rateLimitPolicyAudit.deleteMany();
  await db.rateLimitPolicy.deleteMany();
  await db.rateLimitManifest.deleteMany();
  await db.quotaCounter.deleteMany();
  await db.actionTicket.deleteMany();
  // #1606 — comment nodes first: their governed edges refuse a delete while
  // the comment exists (prisma/comment-invariants.sql), and go with it.
  await db.node.deleteMany({ where: { nodeType: 'comment' } });
  await db.edge.deleteMany();
  await db.pendingEdge.deleteMany();
  await db.session.deleteMany();
  // #1705 — agent tasks reference workers and users (NO ACTION), so they go
  // before both. TRUNCATE, not deleteMany: the team event stream's trigger
  // refuses a row DELETE while its App exists (append-only), and TRUNCATE
  // fires no row triggers. #1706: agent_team_alarm_schedule references the events, so it is
  // truncated with them. #1708: so is worker_delivery_task_events, for the same reason.
  // #2022: a task's stop holds go with it.
  await db.$executeRawUnsafe(truncateRowsSql([
    'alarm_escalation_ends', 'dark_worker_episodes', 'lead_cadence_episodes', 'lead_cadence_clocks', 'post_limit_episodes', 'host_sweep_episodes', 'saturation_episodes',
    'team_dark_episodes', 'host_delivery_episodes', 'host_delivery_acks', 'host_sweep_runs', 'start_failing_episodes', 'relaunch_stuck_episodes',
    'worker_delivery_task_events', 'agent_team_alarm_schedule', 'agent_team_events', 'automation_adoption_events', 'secret_read_clients', 'grant_events', 'grant_signatures', 'grant_selection_signatures',
    'grant_signing_selections', 'grant_signing_requests', 'grants', 'agent_task_stop_holds', 'agent_match_outcomes', 'agent_task_counters', 'agent_task_blockers', 'agent_tasks',
  ]));
  // #974 Workers before agents: workers_agent_id_fkey is RESTRICT.
  await db.worker.deleteMany();
  await db.node.deleteMany();
  await db.agentMemoryItem.deleteMany();
  await db.appLogEntry.deleteMany();
  await db.appKey.deleteMany();
  // 008-agent-installation: AppAgent join is gone (App.agent_id is the FK).
  // New 008 joins clean up first to satisfy Restrict cascades on AgentImport.
  await db.appMember.deleteMany();
  await db.agentImport.deleteMany();
  await db.agentOrgGrant.deleteMany();
  await db.app.deleteMany();
  await db.agent.deleteMany();
  await db.memorySubscription.deleteMany();
  await db.memoryLicense.deleteMany();
  // Admin impersonation audit rows cascade from both User and Organization;
  // cleared explicitly before their parents to keep cleanup order predictable.
  await db.impersonationSession.deleteMany();
  // #2965: invitations reference sender and org with onDelete SetNull, so
  // deleting those parents left every invitation row (soft-deleted ones too)
  // behind with its unique slug taken, and a reused serial base failed on
  // fixed fixture slugs. Activations (Cascade from invitation and user) first,
  // then the invitations, before the users and orgs they point at.
  await db.userInvitationActivation.deleteMany();
  await db.userInvitation.deleteMany();
  await db.orgMember.deleteMany();
  // Assets mostly cascade from Memory below — but a STAGED asset has
  // `memoryId: null` (uploaded, not yet attached), so it has no parent to
  // cascade from and survived cleanDb entirely. One such row then leaked
  // into every later test in the same worker and broke the asset-count
  // assertions in storeTools/purge ("expected 1 to be +0"), which look
  // like flakes because they depend on which file ran first.
  await db.asset.deleteMany();
  await db.memory.deleteMany();
  // #5009: an organization or user holds its limit rows (cascade), cleared explicitly so the order does not matter.
  await db.ownerLimit.deleteMany();
  await db.organization.deleteMany();
  // Spec 025-oauth-for-mcp credential models. AuthCode FKs to both
  // OAuthClient and User with onDelete: Cascade; UserApiKey FKs to
  // User. Delete authCode first to keep cascades predictable across
  // Postgres versions, then the parent rows.
  await db.authCode.deleteMany();
  await db.userApiKey.deleteMany();
  await db.oAuthClient.deleteMany();
  // EmailVerificationToken has no user FK (keyed on the email string), so
  // user.deleteMany() doesn't cascade to it — clear it explicitly or rows leak
  // across tests (#505/#511). authHandoffCode DOES cascade via its user FK.
  await db.emailVerificationToken.deleteMany();
  await db.userMergeConsent.deleteMany();
  // #772/#806: user-scoped dashboard widget placements + saved presets (both
  // cascade from user, but cleared explicitly to keep cleanup order predictable).
  await db.dashboardWidget.deleteMany();
  await db.dashboardWidgetPreset.deleteMany();
  await db.user.deleteMany();
  // #692: the principal pool. users/orgs FK it (onDelete SetNull), so it clears
  // last; otherwise reserved/tombstoned rows leak across tests and collide.
  await db.principal.deleteMany();
  // #1069 — usage events clear LAST, after every row they reference.
  //
  // They used to clear near the top, which opened a ~30-statement window in the
  // middle of this function: usage recording is FIRE-AND-FORGET
  // (`void db.usageEvent.createMany().catch()`), so a write from the previous
  // test could land after the usage wipe and before `node.deleteMany()` — too
  // late to be deleted, in time for the node FK's `SetNull` to blank its
  // `nodeId`. The next test then opened with stale `[null, null]` read events,
  // which is exactly what #1069 saw in CI.
  //
  // The initial drain now orders known operation-usage writes before cleanup
  // (#1189), including both fire-and-forget action-run writers. Keeping the
  // wipe last clears SetNull remnants of completed writes. It is NOT a barrier
  // for an untracked writer overlapping parent deletion: new asynchronous
  // usage producers must use trackUsageWrite and finish before this boundary.
  // Safe in this position because every UsageEvent FK is nullable
  // and `SetNull` — node, session, app, user, organization, app run — and `memoryId` is a
  // denormalized column with no FK at all (#796). The one exception, `priceRowId`,
  // RESTRICTs, which is why price rows are cleared here and not earlier.
  // #5024: cost corrections restrict the deletion of the units and price rows they name, and a trigger refuses a row DELETE;
  // TRUNCATE (a referencing table may be truncated alone) clears them first.
  await db.$executeRawUnsafe(truncateRowsSql(['usage_cost_corrections']));
  await db.usageEvent.deleteMany();
  // #5021: price rows are kept by trigger (a row DELETE is refused); TRUNCATE fires no row trigger. Postgres
  // refuses to truncate a table another table references unless both are truncated, so usage_events joins it
  // (already empty: the deleteMany above ran its rollup triggers). The order is usage_cost_corrections (already
  // emptied above), then usage_events before ai_model_prices, the order a late usage insert takes those two, so
  // they cannot deadlock (#5679 item 2).
  await db.$executeRawUnsafe(truncateRowsSql(['usage_cost_corrections', 'usage_events', 'ai_model_prices']));
  // usage_activity_cells: the rollup's cells were only ever emptied by usage_events' AFTER TRUNCATE trigger, which a
  // bare TRUNCATE fired on every cleanDb. truncateRowsSql leaves an empty usage_events alone, so the trigger no longer
  // fires then, and cells can outlive their events (a cell kept above zero, one a test wrote itself). A statement of
  // its own, after the events: in the list above, a truncate of both would have the trigger truncate the cells a
  // second time inside the statement that holds them open, which Postgres refuses (55006).
  await db.$executeRawUnsafe(truncateRowsSql(['usage_activity_cells']));
  // The price cache describes rows that no longer exist: a cached row's id would make the next unit's insert
  // fail its price-row key (#5021), so the cache is reset with the table.
  clearPriceCache();
  // #992 — reinstall the per-chat seq unique index if a reader fixture
  // dropped it (see restoreChatSeqUniqueness): vitest workers reuse one
  // clone across files, and rows are gone by here, so reinstalling is safe.
  await restoreChatSeqUniqueness();
}

/**
 * Create a test Organization + Memory for use in node tests.
 */
export async function createDbOrgAndGraph(
  db: PrismaClient,
  opts: { orgName?: string; graphName?: string; visibility?: string } = {},
) {
  const org = await db.organization.create({
    data: {
      id: generateId(),
      name: opts.orgName ?? 'test-org',
      urn: opts.orgName ?? 'test-org',
    },
  });
  const memName = opts.graphName ?? 'test/repo';
  const graph = await db.memory.create({
    data: {
      id: generateId(),
      organizationId: org.id,
      urn: `${opts.orgName ?? 'test-org'}:${memName}`,
      name: memName,
      class: 'knowledge',
      ...(opts.visibility ? { visibility: opts.visibility as any } : {}),
    },
  });
  return { org, graph };
}

/**
 * Insert a test Node record with sensible defaults.
 */
export async function createDbNode(
  db: PrismaClient,
  fields: {
    id?: string;
    loc: string;
    name?: string;
    ownerRepo?: string;
    memoryId: string;
    tags?: string[];
    content?: string;
    isRunnable?: boolean;
  },
) {
  const loc = fields.loc;
  return db.node.create({
    data: {
      id: fields.id ?? generateId(),
      memoryId: fields.memoryId,
      loc,
      name: fields.name ?? loc,
      ownerRepo: fields.ownerRepo ?? 'test/repo',
      tags: fields.tags ?? [],
      content: fields.content ?? null,
      ...(fields.isRunnable != null ? { isRunnable: fields.isRunnable } : {}),
    },
  });
}

/**
 * Insert a test App + AppKey, returning both plus the raw key. The raw key
 * is what callers send in the Authorization: Bearer header during tests;
 * the stored hash is SHA-256 of the raw key (matching the resolver).
 */
export async function createDbAppWithKey(
  db: PrismaClient,
  name: string,
  organizationId: string,
  opts: { rawKey?: string } = {},
): Promise<{
  app: Awaited<ReturnType<PrismaClient['app']['create']>>;
  appKey: Awaited<ReturnType<PrismaClient['appKey']['create']>>;
  rawKey: string;
}> {
  const rawKey = opts.rawKey ?? buildAppKey();
  const keyHash = createHash('sha256').update(rawKey).digest('hex');
  const app = await db.app.create({
    data: {
      id: generateId(),
      name,
      urn: `${organizationId}:${name}`,
      organizationId,
    },
  });
  const appKey = await db.appKey.create({
    data: {
      id: generateId(),
      appId: app.id,
      keyHash,
      keyPreview: rawKey.slice(-4),
    },
  });
  return { app, appKey, rawKey };
}

/**
 * Link an App to an Agent. The journey of this helper:
 *   - Pre-008: created an AppAgent join row.
 *   - 008-agent-installation: switched to setting App.agent_id (direct FK).
 *   - 023-app-shape Phase 2b: App.agent_id was dropped; back to creating an
 *     AppAgent join row. The legacy `role` arg is still accepted for source
 *     compat but ignored (DEVELOP-from-App stays gone). trainingMode is now
 *     per-App, not per-AppAgent, so the helper updates App.training_mode
 *     when the option is supplied.
 *
 * Returns the new AppAgent row.
 */
export async function createDbAppAgent(
  db: PrismaClient,
  appId: string,
  agentId: string,
  opts: {
    role?: 'OPERATE' | 'DEVELOP';
    trainingMode?: boolean;
  } = {},
) {
  void opts.role;
  if (opts.trainingMode !== undefined) {
    await db.app.update({
      where: { id: appId },
      data: { trainingMode: opts.trainingMode },
    });
  }
  return db.appAgent.create({
    data: { appId, agentId },
  });
}

/**
 * 008-agent-installation: insert an AppMember. Caller is responsible for
 * the role string being valid for the App's Agent's installationPolicy
 * (use ensureAppMember if you want validation).
 */
export async function createDbAppMember(
  db: PrismaClient,
  appId: string,
  userId: string,
  role: string = 'owner',
) {
  return db.appMember.create({
    data: { appId, userId, role },
  });
}

/**
 * 008-agent-installation: insert an AgentImport row directly. Bypasses the
 * publishAgentImport validation (grant check, 1-level enforcement) — useful
 * when seeding fixtures where you want to assert *post-publish* behavior
 * without going through the resolver. For tests that exercise the
 * validation, call the resolver / `publishAgentImport` helper instead.
 *
 * Caller is responsible for the AgentOrgGrant existing — the FK requires it.
 */
export async function createDbAgentImport(
  db: PrismaClient,
  parentAgentId: string,
  importedAgentId: string,
  opts: { position?: number; required?: boolean } = {},
) {
  // Look up the parent agent's owning org to derive the grant FK.
  const parent = await db.agent.findUniqueOrThrow({
    where: { id: parentAgentId },
    select: { organizationId: true },
  });
  if (!parent.organizationId) {
    throw new Error('createDbAgentImport requires an org-owned parent Agent (AgentOrgGrant is org-scoped).');
  }
  return db.agentImport.create({
    data: {
      parentAgentId,
      importedAgentId,
      position: opts.position ?? 100,
      required: opts.required ?? true,
      agentOrgGrantOrgId: parent.organizationId,
      agentOrgGrantAgentId: importedAgentId,
    },
  });
}

/**
 * 008-agent-installation: insert an AgentOrgGrant. Defaults match the v1
 * lifecycle (activated immediately, no expiry, not revoked) — same shape
 * as createDbAgentSubscription.
 */
export async function createDbAgentOrgGrant(
  db: PrismaClient,
  orgId: string,
  agentId: string,
  opts: {
    activatedAt?: Date | null;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
  } = {},
) {
  return db.agentOrgGrant.create({
    data: {
      orgId,
      agentId,
      activatedAt: opts.activatedAt === undefined ? new Date() : opts.activatedAt,
      expiresAt: opts.expiresAt ?? null,
      revokedAt: opts.revokedAt ?? null,
    },
  });
}

/**
 * Insert a test AgentSubscription. Defaults match the v1 lifecycle
 * (activated immediately on creation; no expiry; not revoked).
 */
export async function createDbAgentSubscription(
  db: PrismaClient,
  userId: string,
  agentId: string,
  opts: {
    activatedAt?: Date | null;
    expiresAt?: Date | null;
    revokedAt?: Date | null;
  } = {},
) {
  return db.agentSubscription.create({
    data: {
      user: { connect: { id: userId } },
      agent: { connect: { id: agentId } },
      activatedAt: opts.activatedAt === undefined ? new Date() : opts.activatedAt,
      expiresAt: opts.expiresAt ?? null,
      revokedAt: opts.revokedAt ?? null,
    },
  });
}

/**
 * Insert a test personal-class Memory owned by a User. Sets the
 * required class+visibility+userId combo per the bidirectional
 * invariant.
 *
 * 008-agent-installation: personal-class memories address on
 * (app_id, user_id). The chk_memory_class_app_id constraint requires
 * a non-NULL app_id when class IN ('app', 'personal'). Pass `appId`
 * to set it explicitly; if omitted, the helper looks up an App for
 * the agent in the same org and uses that. Tests that don't have an
 * App set up should pass appId explicitly.
 */
export async function createDbPersonalMemory(
  db: PrismaClient,
  opts: {
    userId: string;
    organizationId: string;
    agentId: string;
    name?: string;
    appId?: string;
  },
) {
  const name = opts.name ?? `personal-${opts.userId}-${opts.agentId}`;
  let appId = opts.appId ?? null;
  if (!appId) {
    // Personal memory pivots on (app_id, user_id) — the App can live in any
    // org (cross-org case: Alice's personal-alice org holds the memory; the
    // delivering App lives in OrgA). Look up by AppAgent join (023-app-shape
    // Phase 2b: App.agent_id is gone), preferring the memory's own org if
    // any match exists. Order by AppAgent.createdAt asc so the chosen
    // appId is deterministic when multiple Apps install the same Agent.
    const sameOrg = await db.appAgent.findFirst({
      where: {
        agentId: opts.agentId,
        app: { organizationId: opts.organizationId, deletedAt: null },
      },
      orderBy: { createdAt: 'asc' },
      select: { appId: true },
    });
    appId = sameOrg?.appId ?? null;
    if (!appId) {
      const anyOrg = await db.appAgent.findFirst({
        where: { agentId: opts.agentId, app: { deletedAt: null } },
        orderBy: { createdAt: 'asc' },
        select: { appId: true },
      });
      appId = anyOrg?.appId ?? null;
    }
  }
  if (!appId) {
    throw new Error(
      'createDbPersonalMemory: no App found for the agent and none was passed. Personal-class memory requires app_id post-008. Pass `appId` explicitly or seed an App linking the same agent.',
    );
  }
  return db.memory.create({
    data: {
      id: generateId(),
      organizationId: opts.organizationId,
      urn: `${opts.organizationId}:${name}`,
      name,
      userId: opts.userId,
      userMemoryOfAgentId: opts.agentId,
      appId,
      class: 'personal',
      visibility: null,
    },
  });
}

// ---------------------------------------------------------------------------
// Filesystem helpers
// ---------------------------------------------------------------------------

export function makeTmpDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'hadron-test-'));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

interface NodeMeta {
  id?: string;
  /** #1328 — an untrusted `task@revision` claim, as a mirrored file carries it. */
  authoredWith?: unknown;
  name: string;
  description?: string;
  summary?: string;
  /** Paragraph-length summary. Spec 031. */
  abstract?: string | number;
  alias?: string;
  tags?: string[];
  nodes?: Array<{ id: string; rel: string }>;
  /** #1348: the collection discriminator; null/blank to exercise the no-opinion forms. */
  objectType?: string | null;
  /** #1348: a governed signal, to pin that objectType handling leaves it alone. */
  role?: string;
  /** #1330: the other governed signal — a runnable node is exempt from strictSubRoles. */
  isRunnable?: boolean;
  placeholder?: boolean;
}

/** Write a legacy node (`.node/node.yaml` + `topic.md`). */
export function writeNodeFiles(dir: string, meta: NodeMeta, content?: string): void {
  const nodeDir = join(dir, '.node');
  mkdirSync(nodeDir, { recursive: true });
  const withId = { id: generateId(), ...meta };
  writeFileSync(join(nodeDir, 'node.yaml'), stringify(withId), 'utf-8');
  if (content !== undefined) {
    writeFileSync(join(nodeDir, 'topic.md'), content, 'utf-8');
  }
}

interface EdgeEntry {
  target: string;
  rel: string;
  id?: string;
}

/** Write a frontmatter markdown node (Obsidian vault format). */
export function writeFrontmatterNode(
  filePath: string,
  meta: NodeMeta,
  content?: string,
  edges?: EdgeEntry[],
): void {
  mkdirSync(join(filePath, '..'), { recursive: true });
  const withId = { id: generateId(), ...meta };
  const frontmatter = stringify(withId, { lineWidth: 0 }).trim();
  const body = content ?? '';
  writeFileSync(filePath, `---\n${frontmatter}\n---\n\n${body}\n`, 'utf-8');

  // Write sidecar edges if provided
  if (edges?.length) {
    const fileName = filePath.replace(/\.md$/, '');
    const baseName = fileName.split('/').pop()!;
    const sidecarDir = baseName === 'README'
      ? join(filePath, '..', '..', '.' + filePath.split('/').slice(-2, -1)[0])
      : join(filePath, '..', '.' + baseName);
    mkdirSync(sidecarDir, { recursive: true });
    writeFileSync(join(sidecarDir, 'edges.yaml'), stringify(edges), 'utf-8');
  }
}

/**
 * Fetch a chat-root node by its chatId — which IS its loc — asserting the loc
 * is unambiguous (#828).
 *
 * Mirrors production's `exactlyOneChatNode`. `loc` is unique per MEMORY, not
 * globally, so `findFirst` here would silently pick a row if a fixture ever
 * created the same chat loc twice. A chat loc is
 * `chats:<ts>-<8 hex>-<name>`, so a collision means the FIXTURE is wrong — and
 * that is precisely the kind of thing a test should shout about rather than
 * paper over.
 *
 * Returns null when nothing matched, so a caller can assert absence.
 */
export async function chatNodeByLoc(
  db: PrismaClient,
  chatId: string,
  opts: { includeDeleted?: boolean } = {},
) {
  const rows = await db.node.findMany({
    // loc-scope-ok: deliberately not narrowed — a test rarely holds the chat's
    // holding memory (startChat picks it). Uniqueness is ASSERTED below instead,
    // which is the property the test actually depends on.
    where: { loc: chatId, ...(opts.includeDeleted ? {} : { deletedAt: null }) },
    take: 2,
  });
  if (rows.length > 1) {
    throw new Error(
      `Fixture bug: chat loc "${chatId}" matches ${rows.length} nodes. ` +
        `Chat locs are expected to be unique; a test asserting on "the" chat ` +
        `node would otherwise pick one arbitrarily.`,
    );
  }
  return rows[0] ?? null;
}

/** `chatNodeByLoc` for the common case where the chat must exist. */
export async function chatNodeByLocOrThrow(
  db: PrismaClient,
  chatId: string,
  opts: { includeDeleted?: boolean } = {},
) {
  const node = await chatNodeByLoc(db, chatId, opts);
  if (!node) throw new Error(`No chat node at loc "${chatId}"`);
  return node;
}

/** #1162: attribution fixtures must name a real Worker, not an invented audit id. */
export async function createDbWorkerAttribution(db: PrismaClient, userId: string, workerId: string, sessionId?: string): Promise<void> {
  const suffix = generateId();
  const membership = await db.orgMember.findFirst({ where: { userId, ...LIVE_ORG_MEMBERSHIP } });
  const ownership = membership ? { organizationId: membership.organizationId } : { ownerUserId: userId };
  const agent = await db.agent.create({ data: { ...ownership, name: 'Attribution fixture', urn: `fixture-${suffix}.example:role` } });
  const app = await db.app.create({ data: { ...ownership, name: 'Attribution fixture', urn: `fixture-${suffix}.example:app` } });
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: workerId, appId: app.id, agentId: agent.id, name: 'Fixture', slug: 'fixture' } });
  if (sessionId) await db.session.create({ data: { id: sessionId, workerId, userId, appId: app.id } });
}

/**
 * Fixture: leave nodes tombstoned the way an earlier soft delete left them,
 * without going through the delete door. The generic delete refuses a governed
 * node (a `spec`, `review` or runnable task), so a test that needs "a deleted
 * spec" as its starting state builds that state directly.
 */
export async function tombstoneNodes(db: PrismaClient, ids: readonly string[]): Promise<void> {
  await db.node.updateMany({ where: { id: { in: [...ids] }, deletedAt: null }, data: { deletedAt: new Date(), deletedBy: null } });
}

/**
 * #1376: the principal a MANUAL run's setup consent is captured under. Production passes the caller's own context
 * (`triggerAgentRun`); a bare `{ appId }` default is a credential-only shape, which no longer reads org memory through
 * the Agent's items. A fixture that mints a run directly passes a real creator: an org reader acting through the App.
 */
export async function createDbRunConsentPrincipal(db: PrismaClient, organizationId: string, appId: string) {
  const id = generateId();
  const user = await db.user.create({ data: { id, handle: `consent-${id}`, githubUsername: `consent-${id}` } });
  await db.orgMember.create({ data: { organizationId, userId: user.id, role: 'READER' } });
  return { userId: user.id, appId, organizationId, roles: [] as Role[] };
}

/**
 * #3952: a new memory no longer gets a root node. Tests whose fixture relied on that auto root (a node at
 * the memory's own name, "Root node for this memory.") seed one explicitly with this helper.
 */
export async function seedRootNode(db: PrismaClient, memoryId: string, loc: string) {
  return db.node.create({ data: { memoryId, loc, name: loc.split(':').pop() ?? loc, description: 'Root node for this memory.' } });
}

/**
 * #5088 F10: a MINT RECORD for a memory, written the one way the schema admits it. A tombstoned, minted node whose
 * mint stands on its own: `minted_at` set, owner-info only, no mint revision or hash. That is the shape
 * `chk_node_mint_complete` admits for a backfilled marker, so a change to that constraint is fixed here once, not in
 * every suite. Always tombstoned (there is no live option), so no live-loc assertion sees it; `role: null` by default (a non-spec node).
 * `client` is the Prisma client or a transaction client, for a mint driven inside a transaction.
 */
/**
 * Give every spec of the memory that has no mint record one, as a whole-memory mint leaves it (#6210: a spec is
 * protected by its OWN mint record, so a fixture that wants "a minted spec" stamps the spec, not only a marker).
 */
export async function mintSpecsOf(
  client: Pick<PrismaClient, 'node'>,
  memoryId: string,
  mintedAt: Date = new Date(),
) {
  return client.node.updateMany({
    where: {
      memoryId, mintedAt: null,
      OR: [{ tags: { has: 'spec' } }, { role: 'spec' }, { role: { startsWith: 'spec.' } }],
    },
    data: { mintedAt, mintedByInfo: 'test' },
  });
}

export async function createMintMarker(
  client: Pick<PrismaClient, 'node'>,
  memoryId: string,
  opts: { loc?: string; mintedAt?: Date; role?: string | null; nodeType?: string } = {},
) {
  const loc = opts.loc ?? 'zz:mint-marker';
  const mintedAt = opts.mintedAt ?? new Date();
  return client.node.create({
    data: {
      id: generateId(), memoryId, loc, name: loc, content: 'minted elsewhere; tombstoned',
      role: opts.role ?? null, ...(opts.nodeType !== undefined ? { nodeType: opts.nodeType } : {}), tags: [],
      mintedAt, mintedByInfo: 'test', deletedAt: mintedAt,
    },
  });
}

// ── Shared OAuth / MCP test helpers (#160) ───────────────────────────

/**
 * Node's `http.ServerResponse.setHeader` takes a number, a string or a
 * readonly string[] (the array form carries multi-valued headers such as
 * Set-Cookie). The mock stores whatever it was given, verbatim.
 */
export type McpHeaderValue = string | number | readonly string[];

/**
 * A minimal Express Request for `handleMcpRequest` and the OAuth metadata
 * handlers. `host` undefined means `localhost:4000`; `null` means the
 * request carries NO Host header (`req.get('host')` returns undefined).
 * Includes `on` / `pipe` so a request that gets past the early-return
 * paths into the MCP transport does not crash on stream wiring.
 */
export function makeMcpReq(
  opts: {
    authorization?: string;
    protocol?: 'http' | 'https';
    host?: string | null;
  } = {},
): Request {
  const host = opts.host === undefined ? 'localhost:4000' : opts.host;
  return {
    method: 'POST',
    headers: opts.authorization ? { authorization: opts.authorization } : {},
    protocol: opts.protocol ?? 'http',
    body: { jsonrpc: '2.0', method: 'initialize', id: 1 },
    get: (name: string) =>
      name.toLowerCase() === 'host' ? (host ?? undefined) : undefined,
    on: vi.fn(),
    pipe: vi.fn(),
  } as unknown as Request;
}

/**
 * A minimal Express Response that records status, headers and the JSON
 * body (read them back as `_status`, `_headers`, `_body`). The raw-stream
 * methods the MCP transport calls after an early-return path are no-ops.
 */
export function makeMcpRes(): Response & {
  _status: number;
  _headers: Record<string, McpHeaderValue>;
  _body: unknown;
} {
  const headers: Record<string, McpHeaderValue> = {};
  let status = 200;
  let body: unknown;
  const res = {
    setHeader: vi.fn((name: string, value: McpHeaderValue) => {
      headers[name] = value;
      return res;
    }),
    getHeader: vi.fn((name: string) => headers[name]),
    status: vi.fn((code: number) => {
      status = code;
      return res;
    }),
    json: vi.fn((payload: unknown) => {
      body = payload;
      return res;
    }),
    // Node's writeHead(code, [statusMessage], [headers]): take the headers from
    // whichever trailing argument is an object (the array-of-pairs form is not
    // modelled; no test here uses it).
    writeHead: vi.fn((code: number, ...rest: unknown[]) => {
      status = code;
      const h = rest.find((a) => a !== null && typeof a === 'object' && !Array.isArray(a));
      if (h) Object.assign(headers, h as Record<string, McpHeaderValue>);
      return res;
    }),
    write: vi.fn(() => true),
    end: vi.fn(),
    on: vi.fn(),
    once: vi.fn(),
    off: vi.fn(),
    removeListener: vi.fn(),
    addListener: vi.fn(),
    emit: vi.fn(),
    // Stub limits (unlike Node): headersSent stays false and getHeader is
    // case-sensitive. No test here depends on either.
    headersSent: false,
    get _status() {
      return status;
    },
    get _headers() {
      return headers;
    },
    get _body() {
      return body;
    },
  };
  return res as unknown as Response & {
    _status: number;
    _headers: Record<string, McpHeaderValue>;
    _body: unknown;
  };
}

/**
 * The value of the Set-Cookie named `name` on a fetch Response, or
 * undefined. Built on `getSetCookie()`: per the Fetch spec `get('set-cookie')`
 * returns only a joined string when several Set-Cookie headers exist.
 */
export function extractSetCookie(
  res: { headers: { getSetCookie(): string[] } },
  name: string,
): string | undefined {
  const line = res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`));
  return line === undefined ? undefined : line.slice(name.length + 1).split(';')[0];
}

/**
 * Walk the full OAuth authorization-code dance as a signed-in user:
 * GET /oauth/authorize (consent + CSRF), POST /oauth/authorize (approve),
 * POST /oauth/token (PKCE redeem). Returns the raw access token.
 */
export async function walkOAuthDance(opts: {
  baseUrl: string;
  clientId: string;
  redirectUri: string;
  resource: string;
  /** The signed-in user's JWT, sent as the `hadron_token` cookie. */
  jwt: string;
  scope?: string;
  state?: string;
}): Promise<string> {
  const { baseUrl, clientId, redirectUri, resource, jwt } = opts;
  const scope = opts.scope ?? 'mcp';
  const state = opts.state ?? 'oauth-dance-state';
  // PKCE: 32 bytes -> 43-char base64url verifier, SHA-256 -> challenge.
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');

  // 1. GET /oauth/authorize: render consent and issue the CSRF cookie.
  const query = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource,
    state,
  });
  const getRes = await fetch(`${baseUrl}/oauth/authorize?${query.toString()}`, {
    redirect: 'manual',
    headers: { cookie: `hadron_token=${jwt}` },
  });
  expect(getRes.status, 'consent GET').toBe(200);
  const html = await getRes.text();
  const csrfToken = html.match(/name="_csrf"\s+value="([^"]+)"/);
  expect(csrfToken).not.toBeNull();
  const grantProof = html.match(/name="grant_proof"\s+value="([^"]+)"/);
  expect(grantProof).not.toBeNull();
  const csrfCookie = extractSetCookie(getRes, '_hadron_csrf');
  expect(csrfCookie, '_hadron_csrf cookie must be in Set-Cookie response').toBeDefined();

  // 2. POST /oauth/authorize: approve.
  const postRes = await fetch(`${baseUrl}/oauth/authorize`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: `hadron_token=${jwt}; _hadron_csrf=${csrfCookie}`,
    },
    body: new URLSearchParams({
      _csrf: csrfToken![1],
      decision: 'approve',
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      resource,
      scope,
      state,
      grant_proof: grantProof![1],
    }).toString(),
  });
  expect(postRes.status, 'consent POST').toBe(302);
  const location = postRes.headers.get('location');
  expect(location).not.toBeNull();
  const rawAuthCode = new URL(location!).searchParams.get('code');
  expect(rawAuthCode).not.toBeNull();

  // 3. POST /oauth/token: redeem.
  const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: rawAuthCode!,
      client_id: clientId,
      redirect_uri: redirectUri,
      code_verifier: verifier,
      resource,
    }).toString(),
  });
  expect(tokenRes.status, 'token redemption').toBe(200);
  return ((await tokenRes.json()) as { access_token: string }).access_token;
}

/**
 * #5213: the database refuses a price row dated in the past, so a fixture whose price must already be in force (and
 * which pins that) inserts it as the owner role with the opt-out set for that one transaction. The serve role cannot
 * (priceRowKept5021.test.ts B4); the tests run single-role as the owner.
 */
export async function createPriceRowForTest(
  db: PrismaClient,
  args: Parameters<PrismaClient['aiModelPrice']['create']>[0],
) {
  return db.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL hadron.allow_past_price_row = 'on'`);
    return tx.aiModelPrice.create(args);
  });
}
