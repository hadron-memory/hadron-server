/**
 * #4455 — the team read's interactive transaction is bounded: a 5 s budget and an explicit
 * pool maxWait, with a typed retryable refusal when the budget runs out.
 *
 * The incident (#4380): `withRosterAppRead`'s RepeatableRead transaction with a 20 s timeout
 * was the P2028 incident's steady holder — 840 real "Transaction already closed … 20000 ms"
 * errors against 8 pool-wait victims since 11-17 15h (Hugo, message classes only). Each
 * roster/composition/utilization call held one of prod's ~9 pool connections for up to 20 s
 * while its serialized statements ran. No client waits that long anyway: the CLI times out at
 * 30 s and the portal at 8 s (portal#2238), so the 20 s budget only starved everyone else.
 *
 * These pins are red on main (8cccdcbb2): the options pin sees `timeout: 20_000` and no
 * `maxWait`, and the budget pin's 6 s projection completes inside main's 20 s budget instead
 * of surfacing a refusal. The differential case is green on main by design — the fix must not
 * change any answer (cor:agt:050:22), only the budget.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { serveEveryAgent } from '../../../../platform/test/servedBootPrompt.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { withRosterAppRead } from './resolvers.agentTaskMatching.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TeamReadBusyError, busyReason, isPrismaBusyExhaustion } from '../../../lib/agentTasks/teamReadBudget.js';
import { Prisma } from '../../../../../generated/prisma/index.js';
import { formatGraphQLError, isExpectedClientError, isTrustedRefusal } from '../../../../../composition/api/graphql/formatError.js';
import { INTERNAL_ERROR_CODE } from '../../../../../shared/lib/internalFault.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
const ctx = (userId?: string): Context => ({ db, userId, roles: ['READER'] });

let app: { id: string };
let admin: { id: string };
let mia: { id: string };
let agentId: string;
const w: Record<string, { id: string }> = {};

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  const org = await db.organization.create({ data: { name: 'Budget', urn: `budget-${n}.example` } });
  admin = await db.user.create({ data: { githubId: 640_000 + n, githubUsername: `bu-admin-${n}`, roles: ['READER'] } });
  mia = await db.user.create({ data: { githubId: 650_000 + n, githubUsername: `bu-mia-${n}`, roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  const agent = await M.createAgent({}, { orgId: org.id, name: 'Team Agent' }, ctx(admin.id));
  agentId = agent.id;
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `budget-${n}.example:team` }, select: { id: true } });
  await db.appMember.create({ data: { appId: app.id, userId: mia.id, role: 'member' } });
  for (const name of ['Anne', 'Rook', 'Kit']) {
    w[name] = await db.worker.create({
      data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name, slug: name.toLowerCase(), role: 'engineer', heldByUserId: mia.id },
      select: { id: true },
    });
  }
  await serveEveryAgent(db); // #2712: binds are served the Agent's boot prompt
});

const bind = (name: string, family: string | null, minutesAgo = 0) =>
  db.session.create({
    data: { id: generateId(), appId: app.id, workerId: w[name].id, agentId, family, startedAt: ago(minutesAgo), updatedAt: ago(minutesAgo) },
  });

describe('#4455: the bounded team-read budget', () => {
  it('withRosterAppRead asks Prisma for a 5 s transaction budget and an explicit 2 s pool maxWait (pin)', async () => {
    // $transaction is fully mocked, so nothing reaches the store: this pins only the OPTIONS —
    // the acceptance is "a test fails if the timeout exceeds 5 000 ms, or if maxWait is unset".
    const spy = vi.spyOn(db, '$transaction').mockImplementation(async () => 'pin' as never);
    try {
      await withRosterAppRead(ctx(mia.id), 'app-ref-unread', async () => 'projected');
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0]![1]).toEqual({
        isolationLevel: 'RepeatableRead',
        timeout: 5_000,
        maxWait: 2_000,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('a projection that overruns the budget surfaces a typed retryable refusal, not a raw P2028 (pin)', async () => {
    // 6 s of work inside the read: main's 20 s budget lets it finish (this pin is red because
    // the promise resolves), the 5 s budget aborts it and the refusal must be typed TEAM_READ_BUSY.
    // The test timeout is generous so the RED run fails on the assertion, not on vitest's clock.
    await expect(
      withRosterAppRead(ctx(mia.id), app.id, async (readCtx) => {
        // $executeRaw, not $queryRaw: pg_sleep returns void, which $queryRaw refuses to deserialize (P2010) —
        // the budget abort must be the only reason this projection fails.
        await readCtx.db.$executeRaw`SELECT pg_sleep(6)`;
        return 'overran the budget';
      }),
    ).rejects.toMatchObject({ extensions: { code: 'TEAM_READ_BUSY', retryable: true } });
  }, 25_000);
});

describe('#4455: which driver errors convert, and what the refusal carries', () => {
  // Real Prisma shapes, not plain Errors: the classifier is an instanceof + code test, and the
  // #4455 refusal must never swallow a driver error it does not own (blind review F3).
  const known = (message: string, code: string) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' });

  // #4476 added the 57014 cancel arms (P2010/meta.code for raw statements, the engine's rendered
  // PostgresError code for model ones) — pinned in resolvers.teamReadStatementTimeout4476.test.ts.
  it('isPrismaBusyExhaustion keeps its #4455 arms (P2028, P2024) — dropping either arm fails this pin', () => {
    expect(isPrismaBusyExhaustion(known('Transaction already closed during query execution.', 'P2028'))).toBe(true);
    expect(isPrismaBusyExhaustion(known('Timed out fetching a new connection from the connection pool.', 'P2024'))).toBe(true);
    // Not busy: another known code, a plain Error wearing the busy prose, a GraphQLError.
    expect(isPrismaBusyExhaustion(known('The table does not exist.', 'P2021'))).toBe(false);
    expect(isPrismaBusyExhaustion(new Error('Transaction already closed during query execution.'))).toBe(false);
    expect(isPrismaBusyExhaustion(new GraphQLError('x'))).toBe(false);
  });

  it('the refusal preserves the original driver error and names its arm (tx budget vs pool wait)', () => {
    const budget = new TeamReadBusyError(known('Transaction already closed during query execution.', 'P2028'));
    expect(budget.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true, budgetMs: 5_000, reason: 'TRANSACTION_BUDGET' });
    expect(budget.extensions).not.toHaveProperty('maxWaitMs');
    expect(budget.cause).toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
    // Prisma reuses P2028 for the expired maxWait; its message prefix is the only discriminator.
    const poolMaxWait = new TeamReadBusyError(known('Unable to start a transaction: the pool was full.', 'P2028'));
    expect(poolMaxWait.extensions.reason).toBe('POOL_WAIT');
    // #4467: the pool arm names the bound that fired (maxWait, 2 s), not the transaction budget.
    expect(poolMaxWait.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true, maxWaitMs: 2_000, reason: 'POOL_WAIT' });
    expect(poolMaxWait.extensions).not.toHaveProperty('budgetMs');
    const poolTimeout = new TeamReadBusyError(known('Timed out fetching a new connection from the connection pool.', 'P2024'));
    expect(poolTimeout.extensions.reason).toBe('POOL_WAIT');
    expect(poolTimeout.extensions).toMatchObject({ maxWaitMs: 2_000 });
    expect(poolTimeout.extensions).not.toHaveProperty('budgetMs');
  });

  it('#4467: busyReason splits on the INSTALLED query engine\'s real P2028 texts, not hand-written ones', () => {
    // The engine raises both arms as P2028; the texts live in the native binary. Pin that the
    // installed engine still carries exactly the strings busyReason relies on, so a Prisma
    // upgrade that rewords either fails here instead of silently reclassifying pool waits.
    const dir = fileURLToPath(new URL('../../../../../generated/prisma/', import.meta.url));
    const engines = readdirSync(dir).filter((f) => /^libquery_engine-.*\.node$/.test(f));
    expect(engines.length).toBeGreaterThan(0);
    const binary = readFileSync(join(dir, engines[0]!)).toString('latin1');
    const poolText = 'Unable to start a transaction in the given time.';
    const budgetText = 'Transaction already closed: ';
    expect(binary).toContain(poolText);
    expect(binary).toContain(budgetText);
    expect(busyReason(known(poolText, 'P2028'))).toBe('POOL_WAIT');
    expect(busyReason(known(`${budgetText}A query cannot be executed on an expired transaction.`, 'P2028'))).toBe('TRANSACTION_BUDGET');
  });

  it('a NON-busy driver error from the read rethrows unconverted (the typed refusal is only for busy exhaustion)', async () => {
    const foreign = known('An operation failed because it depends on one or more records that were required but not found.', 'P2025');
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async () => {
      throw foreign;
    }) as unknown as never);
    try {
      await expect(withRosterAppRead(ctx(mia.id), app.id, async () => 'projected')).rejects.toBe(foreign);
    } finally {
      spy.mockRestore();
    }
  });

  it('a busy P2028 raised by the $transaction call itself converts, with its arm named', async () => {
    const holder = known('Transaction already closed during query execution.', 'P2028');
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async () => {
      throw holder;
    }) as unknown as never);
    try {
      await expect(withRosterAppRead(ctx(mia.id), app.id, async () => 'projected')).rejects.toMatchObject({
        extensions: { code: 'TEAM_READ_BUSY', reason: 'TRANSACTION_BUDGET' },
        cause: holder,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('formatError maps TeamReadBusyError to its code with retryable, budget and arm, and stays reportable', () => {
    const err = new TeamReadBusyError(known('Transaction already closed during query execution.', 'P2028'));
    expect(isTrustedRefusal(err)).toBe(true);
    // Apollo wraps what the resolver threw; the mapping must surface the domain message and extensions over the wrap.
    const wrapped = new GraphQLError('Apollo wrap', { originalError: err });
    const formatted = formatGraphQLError({ message: 'Apollo wrap', extensions: { code: INTERNAL_ERROR_CODE } }, wrapped);
    expect(formatted.message).toBe(err.message);
    expect(formatted.extensions).toMatchObject({ code: 'TEAM_READ_BUSY', retryable: true, budgetMs: 5_000, reason: 'TRANSACTION_BUDGET' });
    // The original driver error never crosses to the client — only the typed extensions do.
    expect(JSON.stringify(formatted)).not.toContain('Transaction already closed');
    // NOT silenced: the busy refusal is the availability signal — the #4380 incident was found by counting these.
    expect(isExpectedClientError(err)).toBe(false);
  });

  it('a raw driver P2028 thrown OUTSIDE withRosterAppRead is NOT the typed refusal (only the wrapper converts)', () => {
    expect(isTrustedRefusal(known('Transaction already closed during query execution.', 'P2028'))).toBe(false);
  });
});

describe('#4455: differential — roster, composition and utilization answer the same for the same seed', () => {
  it('the three callers of withRosterAppRead stay mutually coherent (green on main; the fix changes only the budget)', async () => {
    await bind('Anne', 'glm');
    await bind('Rook', 'codex', 30); // a QUIET codex binding
    // Kit stays unbound (NOT_LAUNCHABLE).
    const roster = await Q.teamRoster({}, { appRef: app.id }, ctx(mia.id));
    const composition = await Q.teamComposition({}, { appRef: app.id }, ctx(mia.id));
    const utilization = await Q.teamUtilization({}, { appRef: app.id }, ctx(mia.id));

    expect(roster.workers.map((e: { name: string }) => e.name).sort()).toEqual(['Anne', 'Kit', 'Rook']);
    // Composition partitions the SAME roster rows: every lane's workers are roster rows, each once.
    const lanes = composition.lanes as Array<{ workers: Array<{ worker: { name: string } }> }>;
    const laneWorkers = lanes.flatMap((l) => l.workers.map((x) => x.worker.name));
    expect(laneWorkers.sort()).toEqual(['Anne', 'Kit', 'Rook']);
    // Utilization counts the same bound families the roster rows carry.
    expect(roster.workers.find((e: { name: string }) => e.name === 'Anne')).toMatchObject({ bound: true, family: 'glm' });
    expect(roster.workers.find((e: { name: string }) => e.name === 'Rook')).toMatchObject({ bound: true, family: 'codex' });
    expect(utilization).toMatchObject({ appId: app.id, windowHours: 24 });
    // Utilization counts the same bound families the roster rows carry (V2 combinations).
    const combos = utilization.combinations as Array<{ family: string; eligibleWorkers: number }>;
    const byFamily = new Map(combos.map((c) => [c.family, c.eligibleWorkers]));
    expect(byFamily.get('glm')).toBe(1);
    expect(byFamily.get('codex')).toBe(1);
  });
});

describe("#4472: the typed refusal is on every withRosterAppRead caller's path", () => {
  // The wrapper-level pins above prove withRosterAppRead converts a busy store; these prove each
  // RESOLVER still routes through it — #4460's QA measured teamRoster under load, composition and
  // utilization only through this shared wrapper, so a resolver refactor that drops the wrapper (or
  // swallows the refusal into its own shape) must turn one of these red. The mocked $transaction
  // throws before the projection runs, so the app need not exist; what is pinned is the wiring.
  const busy = (message: string, code: string) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' });

  const eachCallerConverts = async (call: () => Promise<unknown>, reason: 'TRANSACTION_BUDGET' | 'POOL_WAIT') => {
    // The spy patches the module-level db handle the resolvers read through; a resolver that
    // opened its own client would bypass it and the pin fails closed (red), not silently green.
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async () => {
      throw busy(
        reason === 'POOL_WAIT' ? 'Unable to start a transaction: the pool was full.' : 'Transaction already closed during query execution.',
        'P2028',
      );
    }) as unknown as never);
    try {
      // Only code/retryable/reason here: this pins WHICH caller surfaces the refusal, not the
      // per-arm envelope (budgetMs vs maxWaitMs), which the wrapper-level pins above own
      // (#4474 landed that split) — asserting the scalar here would couple this PR to that one's order.
      await expect(call()).rejects.toMatchObject({
        extensions: { code: 'TEAM_READ_BUSY', retryable: true, reason },
      });
      // The refusal must come from the spied transaction, not an earlier guard failing closed.
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  };

  it('teamRoster surfaces the typed refusal for both arms (tx budget and pool wait)', async () => {
    await eachCallerConverts(() => Q.teamRoster({}, { appRef: app.id }, ctx(mia.id)), 'TRANSACTION_BUDGET');
    await eachCallerConverts(() => Q.teamRoster({}, { appRef: app.id }, ctx(mia.id)), 'POOL_WAIT');
  });

  it('teamComposition surfaces the typed refusal for both arms (wiring pin: the mock throws before its lane grouping runs)', async () => {
    await eachCallerConverts(() => Q.teamComposition({}, { appRef: app.id }, ctx(mia.id)), 'TRANSACTION_BUDGET');
    await eachCallerConverts(() => Q.teamComposition({}, { appRef: app.id }, ctx(mia.id)), 'POOL_WAIT');
  });

  it('teamUtilization surfaces the typed refusal for both arms (wiring pin: valid input, the mock throws inside the read)', async () => {
    await eachCallerConverts(() => Q.teamUtilization({}, { appRef: app.id }, ctx(mia.id)), 'TRANSACTION_BUDGET');
    await eachCallerConverts(() => Q.teamUtilization({}, { appRef: app.id }, ctx(mia.id)), 'POOL_WAIT');
  });

  it('teamUtilization answers BAD_USER_INPUT for an invalid window on a healthy store', async () => {
    // windowHours is validated before the read wrapper (#4499 hoisted it above admission and
    // above the transaction); on a healthy store an invalid window is a caller fault. The
    // busy-store ordering is pinned by the next test.
    await expect(Q.teamUtilization({}, { appRef: app.id, windowHours: 0 }, ctx(mia.id))).rejects.toMatchObject({
      extensions: { code: 'BAD_USER_INPUT' },
    });
  });

  it('an invalid window answers BAD_USER_INPUT even on a busy store — the validation runs before the wrapper (#4497)', async () => {
    // #4499 hoisted the argument checks above withRosterAppRead: a caller fault is answered as
    // itself, never dressed as a retryable TEAM_READ_BUSY, and it takes no transaction slot. The
    // spy proves the ordering — validation first, so the busy transaction is never even attempted
    // for invalid input. (Before #4499 this pin read TEAM_READ_BUSY/POOL_WAIT: the validation sat
    // inside the transaction and the busy refusal won; the flip is the client-visible change
    // #4497 intended.)
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async () => {
      throw busy('Unable to start a transaction: the pool was full.', 'P2028');
    }) as unknown as never);
    try {
      await expect(Q.teamUtilization({}, { appRef: app.id, windowHours: 0 }, ctx(mia.id))).rejects.toMatchObject({
        extensions: { code: 'BAD_USER_INPUT' },
      });
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
