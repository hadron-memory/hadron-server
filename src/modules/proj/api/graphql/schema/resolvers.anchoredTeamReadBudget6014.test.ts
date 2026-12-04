/**
 * #6014 — the anchored team reads that already carry the team-read budget set it BEFORE they wait on the App's
 * authority anchors, so the budget also bounds that wait.
 *
 * The run arm (`withReadableApp(…, allowRun)` → `inRunTeamReadTx` → `inAnchoredAppTx`) takes the App's authority anchors
 * SHARED as its first statement. Before this change, the two budgeted callers set `applyTeamReadStatementBudget` inside
 * the body, after the anchors:
 *   - `withRosterAppRead`'s run arm (#5387): teamRoster, teamUtilization, teamMetrics and the alarm views;
 *   - `hadron_team_snapshot` (#5351).
 * Prisma's interactive-transaction timeout does not cancel an in-flight statement, so while an exclusive anchor holder
 * (a key revocation, an App or organization deletion) ran, the read held its pooled connection for as long as the holder
 * ran, and nothing bounded that wait. Now the budget is the transaction's first statement (`beforeAnchors`), the blocked
 * anchor wait is cancelled at the budget (57014) and answered with each read's existing refusal: TEAM_READ_BUSY for the
 * roster family, TEAM_SNAPSHOT_SOURCE_FAILED for the snapshot tool (#5351's contract, unchanged).
 *
 * Out of scope (the gate, https://github.com/hadron-memory/hadron-server/issues/6014): the App-key `agentTasks` /
 * `agentTeamEvents` arm (waits on Holger's QCP), and every anchored read that carries no budget today (the host-key
 * ticker reads, the run task reads). `resolvers.teamHealthAppKey5045.test.ts` pins that a caller passing no hook keeps
 * the session default.
 *
 * Red on main (cc619a9b20): nothing cancels the anchor wait, so each read settles only after the holder lets go at its
 * safety cap: it then answers, or Prisma's own interactive-transaction timeout refuses it. Either way it did not settle
 * while the anchor was held.
 *
 * No client-timer assertion (the #6117 send-back: a pin that a loaded host can push over a duration is flaky). The
 * holder keeps the anchor until the read has settled, so the outcome is decided by Postgres's own budget timer. With the
 * fix the read is refused, typed, while the anchor is still held; on main nothing cancels the wait and the read settles
 * only after the holder's safety cap (HOLD_CAP_MS) lets go. The short-hold pins release the anchor after SHORT_HOLD_MS,
 * far inside the budget, and expect the read to answer: a budget too short to outlast a brief anchor hold fails them.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { runContext } from '../../../../platform/jobs/appRunDeps.js';
import { resolveRunTools } from '../../../../../composition/lib/runner/tools/index.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { TEAM_READ_TX_TIMEOUT_MS } from '../../../lib/agentTasks/teamReadBudget.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import type { AppRun } from '../../../../../generated/prisma/index.js';
import { testRunAgentId } from '../../../../platform/test/runAgent.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn(async () => {}) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false });
beforeAll(() => server.start());
afterAll(() => server.stop());

const BUDGET_MS = TEAM_READ_TX_TIMEOUT_MS; // 5 s
/**
 * The holder lets go when the read settles, or at this cap, whichever comes first. The cap is only reached on main (the
 * wait is never cancelled), where it ends the test with the read's late outcome instead of a test timeout; with the fix
 * Postgres cancels the wait at the budget, far inside it.
 */
const HOLD_CAP_MS = BUDGET_MS * 5; // 25 s
const TEST_TIMEOUT_MS = HOLD_CAP_MS + 20_000;
/** The short-hold pins' anchor hold: a brief exclusive holder, far inside the budget, that the read must wait out. */
const SHORT_HOLD_MS = 300;
const WINDOW = { since: '2026-10-20T00:00:00Z', until: '2026-10-21T00:00:00Z' };

let orgId: string, appId: string, manager: string, triggerId: string;
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] });

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Anchor6014', urn: `anchor6014-${generateId()}.example` } });
  orgId = org.id;
  manager = (await db.user.create({ data: { handle: `anchor6014-${generateId()}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: manager, role: 'ADMIN' } });
  appId = (await db.app.create({ data: { name: 'Team', urn: `${org.urn}:team`, organizationId: orgId } })).id;
  const agentId = (await db.agent.create({ data: { name: 'Team Agent', urn: `${org.urn}:agent`, organizationId: orgId } })).id;
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId, agentId, name: 'Builder', slug: 'builder' } });
  await db.agentTask.create({ data: { appId, title: 'Existing task', ownerUserId: manager, status: 'pending' } });
  triggerId = (await db.agentSchedule.create({ data: { id: generateId(), organizationId: orgId, appId,
    name: 'Anchor automation', cron: '* * * * *', entryNodeUrn: 'hrn:node:anchor6014.example:flows:report' } })).id;
  const answer = await server.executeOperation({
    query: 'mutation($app:ID!,$trigger:ID!){setAutomationTeamSnapshotGrant(appRef:$app,triggerKind:"SCHEDULE",triggerId:$trigger){id revokedAt}}',
    variables: { app: appId, trigger: triggerId },
  }, { contextValue: ctx(manager) });
  if (answer.body.kind !== 'single') throw new Error('unexpected incremental response');
  expect(answer.body.singleResult.errors).toBeUndefined();
});

async function mintRun(): Promise<AppRun> {
  return db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId, agentId: await testRunAgentId(db, orgId, appId), userId: null,
    triggerKind: 'SCHEDULE', triggerId, entryNodeUrn: 'hrn:node:anchor6014.example:flows:report', status: 'RUNNING' } });
}

/**
 * Another transaction holds the App's authority anchor EXCLUSIVE (as a key revocation or a deletion does) while `act`
 * runs, and lets go once `act` has settled (or at HOLD_CAP_MS), or after `releaseAfterMs` when that is given (the
 * short-hold pins). `act` starts only once the holder has the anchor.
 * `heldAtSettle` says whether the holder still held it when `act` settled. `holding` is written by the holder's own
 * continuation, before `locked()` and after the release, so the order of events alone decides it.
 * A holder that fails before locking fails the test with its own error. A later holder failure is reported after a
 * successful `act`; when `act` throws, its error is the one reported and the holder's outcome is still awaited.
 */
async function withAnchorHeld<T>(act: () => Promise<T>, releaseAfterMs?: number): Promise<{ result: T; heldAtSettle: boolean }> {
  let locked!: () => void;
  const lockHeld = new Promise<void>((r) => { locked = r; });
  let release!: () => void;
  const released = new Promise<void>((r) => { release = r; });
  let holding = false;
  const holder = db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'app', id: appId }], 'exclusive');
    holding = true;
    locked();
    let cap: NodeJS.Timeout | undefined;
    await Promise.race([released, new Promise<void>((r) => { cap = setTimeout(r, releaseAfterMs ?? HOLD_CAP_MS); })]);
    clearTimeout(cap);
    holding = false;
  }, { timeout: HOLD_CAP_MS * 2 });
  await Promise.race([lockHeld, holder]);
  let result: T;
  let heldAtSettle: boolean;
  try {
    result = await act();
  } catch (e) {
    release();
    await holder.catch(() => {});
    throw e;
  }
  heldAtSettle = holding;
  release();
  await holder;
  return { result, heldAtSettle };
}

const Q = resolvers.Query as any;
function snapshotTool() {
  const found = resolveRunTools(['hadron_team_snapshot']);
  expect(found.unknown).toEqual([]);
  return found.tools.find(t => t.name === 'hadron_team_snapshot')!;
}
/** Each read takes its run, minted before the anchor is held (the mint itself never waits on the anchor). */
const reads = {
  teamRoster: async (run: AppRun) => Q.teamRoster({}, { appRef: appId }, runContext(db, run)),
  teamUtilization: async (run: AppRun) => Q.teamUtilization({}, { appRef: appId }, runContext(db, run)),
  hadron_team_snapshot: async (run: AppRun) =>
    snapshotTool().execute({ db, run, principal: runContext(db, run), log: vi.fn() } as any, { ...WINDOW }),
} as const;
type Read = keyof typeof reads;

function sqlstateOf(cause: unknown): string | undefined {
  return cause instanceof Prisma.PrismaClientKnownRequestError
    ? String((cause.meta as { code?: unknown } | undefined)?.code)
    : (cause as Error | undefined)?.message.match(/PostgresError \{ code: "(\w+)"/)?.[1];
}

/** The read under an exclusive anchor that is held until the read settles: its refusal. */
async function underHeldAnchor(read: Read) {
  const run = await mintRun();
  const { result: outcome, heldAtSettle } = await withAnchorHeld(() => reads[read](run).then(
    (v: unknown) => ({ resolved: v, thrown: undefined as any }), (e: unknown) => ({ resolved: undefined, thrown: e as any })));
  expect(outcome.resolved, `${read} answered: the anchor wait was never cancelled, so it waited the holder out`).toBeUndefined();
  // The read settled while the exclusive anchor was still held: its own budget ended the anchor wait, not the holder.
  expect(heldAtSettle, `${read} settled only after the holder let go: ${String(outcome.thrown)}`).toBe(true);
  // A budget cancel: the statement cap (57014, non-fatal), or the whole-read backstop (FATAL 25P04, at the budget plus
  // TEAM_READ_TX_BACKSTOP_MARGIN_MS). The backstop exists only where Postgres has `transaction_timeout` (PG17+; CI runs
  // 16 and 17), and only a host slow enough to delay the statement cap past the margin lets it fire first. Main sets
  // neither before the anchors, so neither can end the wait there.
  expect(['57014', '25P04'], `cause: ${String(outcome.thrown.cause)}`).toContain(sqlstateOf(outcome.thrown.cause));
  return outcome.thrown;
}

describe('#6014: a run\'s roster-family read is bounded while it waits on the App\'s authority anchors', () => {
  for (const read of ['teamRoster', 'teamUtilization'] as const) {
    it(`${read}: an exclusive anchor holder gets the read cancelled at the budget, typed TEAM_READ_BUSY`, async () => {
      const thrown = await underHeldAnchor(read);
      expect(thrown.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true, reason: 'TRANSACTION_BUDGET', budgetMs: BUDGET_MS });
    }, TEST_TIMEOUT_MS);
  }
});

describe('#6014: the run team snapshot is bounded while it waits on the App\'s authority anchors', () => {
  it('an exclusive anchor holder gets the snapshot cancelled at the budget, typed TEAM_SNAPSHOT_SOURCE_FAILED as before', async () => {
    const thrown = await underHeldAnchor('hadron_team_snapshot');
    expect(thrown.extensions).toMatchObject({ code: 'TEAM_SNAPSHOT_SOURCE_FAILED' });
    expect(thrown.message).toBe('The required team snapshot source could not be read. Fail the report and save nothing.');
  }, TEST_TIMEOUT_MS);
});

describe('#6014: the bound is not tighter than a brief anchor hold', () => {
  for (const read of ['teamRoster', 'teamUtilization', 'hadron_team_snapshot'] as const) {
    it(`${read}: an anchor held for ${SHORT_HOLD_MS} ms is waited out and the read answers`, async () => {
      const run = await mintRun();
      const { result } = await withAnchorHeld(() => reads[read](run), SHORT_HOLD_MS);
      expect(result).toBeDefined();
    }, TEST_TIMEOUT_MS);
  }
});

describe('#6014: the budget stays transaction-local', () => {
  it('after a run read, a plain transaction on the pool has the session default again', async () => {
    const timeoutNow = () => db.$transaction((tx) => tx.$queryRaw<Array<{ t: string }>>`SELECT current_setting('statement_timeout') AS t`).then((r) => r[0]!.t);
    const before = await timeoutNow();
    await reads.teamRoster(await mintRun());
    await reads.hadron_team_snapshot(await mintRun());
    expect(await timeoutNow()).toBe(before);
  });
});
