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
 * Red on main (cc619a9b20): each read waits for the holder (HOLD_MS) and then answers.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import { resolveRunTools } from '../../../lib/runner/tools/index.js';
import { lockAuthorityAnchors } from '../../../lib/auth/authorityAnchors.js';
import { TEAM_READ_TX_TIMEOUT_MS } from '../../../lib/agentTasks/teamReadBudget.js';
import { Prisma } from '../../../generated/prisma/index.js';
import { resolvers, type Context } from './resolvers.js';
import { typeDefs } from './typeDefs.js';
import { formatGraphQLError } from '../formatError.js';
import type { AppRun } from '../../../generated/prisma/index.js';
import { testRunAgentId } from '../../../test/runAgent.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn(async () => {}) }));
vi.mock('../../../lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError, includeStacktraceInErrorResponses: false });
beforeAll(() => server.start());
afterAll(() => server.stop());

const BUDGET_MS = TEAM_READ_TX_TIMEOUT_MS; // 5 s
/** The holder keeps the exclusive anchor this long: "cancelled at the budget" and "waited for the holder" are 4 s apart. */
const HOLD_MS = Math.ceil(BUDGET_MS * 1.8); // 9 s
/** Postgres's cancel (~BUDGET_MS) plus slack; main answers after HOLD_MS. */
const REFUSED_BY = BUDGET_MS * 1.5; // 7.5 s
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
 * Another transaction holds the App's authority anchor EXCLUSIVE (as a key revocation or a deletion does) for `ms` while
 * `act` runs. `act` starts only once the holder has the anchor. A holder that fails before locking fails the test with
 * its own error; `act`'s outcome is what the test sees, and a later holder failure is reported only when `act` succeeded.
 */
async function withAnchorHeld<T>(act: () => Promise<T>, ms = HOLD_MS): Promise<T> {
  let locked!: () => void;
  const lockHeld = new Promise<void>((r) => { locked = r; });
  const holder = db.$transaction(async (tx) => {
    await lockAuthorityAnchors(tx, [{ kind: 'app', id: appId }], 'exclusive');
    locked();
    await new Promise((r) => setTimeout(r, ms));
  }, { timeout: ms * 3 });
  await Promise.race([lockHeld, holder]);
  let result: T;
  try {
    result = await act();
  } catch (e) {
    await holder.catch(() => {});
    throw e;
  }
  await holder;
  return result;
}

const Q = resolvers.Query as any;
function snapshotTool() {
  const found = resolveRunTools(['hadron_team_snapshot']);
  expect(found.unknown).toEqual([]);
  return found.tools.find(t => t.name === 'hadron_team_snapshot')!;
}
const reads = {
  teamRoster: async () => Q.teamRoster({}, { appRef: appId }, runContext(db, await mintRun())),
  teamUtilization: async () => Q.teamUtilization({}, { appRef: appId }, runContext(db, await mintRun())),
  hadron_team_snapshot: async () => {
    const run = await mintRun();
    return snapshotTool().execute({ db, run, principal: runContext(db, run), log: vi.fn() } as any, { ...WINDOW });
  },
} as const;
type Read = keyof typeof reads;

function sqlstateOf(cause: unknown): string | undefined {
  return cause instanceof Prisma.PrismaClientKnownRequestError
    ? String((cause.meta as { code?: unknown } | undefined)?.code)
    : (cause as Error | undefined)?.message.match(/PostgresError \{ code: "(\w+)"/)?.[1];
}

/** The read under an exclusive anchor held past the budget: its settled outcome and how long it took. */
async function underHeldAnchor(read: Read) {
  let elapsed = -1;
  const outcome: { resolved?: unknown; thrown?: any } = await withAnchorHeld(async () => {
    const t0 = Date.now();
    const settled = await reads[read]().then((v: unknown) => ({ resolved: v }), (e: unknown) => ({ thrown: e }));
    elapsed = Date.now() - t0;
    return settled;
  });
  expect(outcome.resolved, `${read} answered after ${elapsed} ms: the anchor wait was never cancelled`).toBeUndefined();
  expect(elapsed, `${read} refused after ${elapsed} ms; the anchor wait must be cancelled at the ${BUDGET_MS} ms budget`).toBeLessThan(REFUSED_BY);
  // The statement cap fired on the anchor wait (57014, non-fatal), not only the PG17 backstop's FATAL 25P04.
  expect(sqlstateOf(outcome.thrown.cause), `cause: ${String(outcome.thrown.cause)}`).toBe('57014');
  return outcome.thrown;
}

describe('#6014 red: a run\'s roster-family read is bounded while it waits on the App\'s authority anchors', () => {
  for (const read of ['teamRoster', 'teamUtilization'] as const) {
    it(`${read}: an exclusive anchor holder gets the read cancelled at the budget, typed TEAM_READ_BUSY`, async () => {
      const thrown = await underHeldAnchor(read);
      expect(thrown.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true, reason: 'TRANSACTION_BUDGET', budgetMs: BUDGET_MS });
    }, 30_000);
  }
});

describe('#6014 red: the run team snapshot is bounded while it waits on the App\'s authority anchors', () => {
  it('an exclusive anchor holder gets the snapshot cancelled at the budget, typed TEAM_SNAPSHOT_SOURCE_FAILED as before', async () => {
    const thrown = await underHeldAnchor('hadron_team_snapshot');
    expect(thrown.extensions).toMatchObject({ code: 'TEAM_SNAPSHOT_SOURCE_FAILED' });
    expect(thrown.message).toBe('The required team snapshot source could not be read. Fail the report and save nothing.');
  }, 30_000);
});

describe('#6014: the bound is the budget, not tighter', () => {
  for (const read of ['teamRoster', 'hadron_team_snapshot'] as const) {
    it(`${read}: an anchor held for less than the budget is waited out and the read answers`, async () => {
      const answer = await withAnchorHeld(() => reads[read](), Math.floor(BUDGET_MS * 0.4));
      expect(answer).toBeDefined();
    }, 30_000);
  }
});

describe('#6014: the budget stays transaction-local', () => {
  it('after a run read, a plain transaction on the pool has the session default again', async () => {
    const timeoutNow = () => db.$transaction((tx) => tx.$queryRaw<Array<{ t: string }>>`SELECT current_setting('statement_timeout') AS t`).then((r) => r[0]!.t);
    const before = await timeoutNow();
    await reads.teamRoster();
    await reads.hadron_team_snapshot();
    expect(await timeoutNow()).toBe(before);
  });
});
