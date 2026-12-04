/**
 * hadron-server#5675 item 3 (ruling (a), Bruce, issue comment 7292851754; spec FIT, Vera, comment 7292940893): a unit of usage,
 * its debit and its run's cost increment commit together, so a cost correction (#5024,
 * hrn:node:hadronmemory.com:specs:cor:dmo:170:06) sees the unit and its debit, or neither.
 *
 * On main `recordLlmUsage` commits the unit first and writes the debit in a later transaction. A correction that runs between the
 * two finds a charged unit with no debit, stores a null corrected charge, and the next correction of that unit reads that null
 * as "never charged" and writes no adjustment: the debit stays at the wrong row's charge for good.
 *
 * The race pin (acceptance 4) drives the real writer. It holds `recordLlmUsage` AT ITS DEBIT by holding
 * `credit_ledger_entries` in SHARE mode on another connection: SHARE conflicts with the debit's INSERT (ROW EXCLUSIVE) and not
 * with the corrections' reads of the ledger, and nothing before the debit writes that table. Sequence (Vera's): W->C1 while
 * held, release, W->C1 again, then C1->C2; the debit plus the unit's `cost-correction` adjustments must equal the charge under
 * C2. Red on main (the W debit alone); green once the unit and its debit are one transaction.
 *
 * The fail-open pins (acceptance 2) hold on main and must keep holding: a refused (#5352) or failed (#5546) debit still records
 * the unit, with no debit, and counts the run cost once; the #5216 missing-run retry still records the unit, now with its debit.
 *
 * Rates (micro-cents per MTok; 1000 tokens in, 500 out; markup 2500 bp from CREDIT_MARKUP_PERCENT=25):
 *   W  30M / 150M -> cost 105_000, charge 131_250
 *   C1 15M /  75M -> cost  52_500, charge  65_625
 *   C2 10M /  50M -> cost  35_000, charge  43_750
 */
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import type { PrismaClient } from '../../../../generated/prisma/index.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { waitForLockWaitersBlockedBy } from '../../../../shared/test/lockWait.js';
import { testRunAgentId } from '../../../platform/test/runAgent.js';
import { generateId } from '../../../../shared/lib/id.js';
import { clearPriceCache, recordLlmUsage } from './index.js';
import { correctUsageCosts } from './costCorrections.js';

const BASE = { type: 'app-run', provider: 'anthropic', model: 'claude-5675', tokensIn: 1000, tokensOut: 500 } as const;
const W_CHARGE = 131_250n;
const C2_CHARGE = 43_750n;
const W_COST = 105_000n;

let pg: Client;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });

let orgId: string;
let actor: string;
let rowSeq = 0;
async function mkRow(inRate: bigint, outRate: bigint) {
  return (await createPriceRowForTest(db, {
    data: {
      id: generateId(), provider: BASE.provider, model: BASE.model, tier: 1, inputMicroCentsPerMTok: inRate, outputMicroCentsPerMTok: outRate,
      markupBasisPoints: null, effectiveAt: new Date(Date.UTC(2026, 0, 1) + (rowSeq += 1) * 86_400_000),
    },
  })).id;
}
async function mkRun() {
  const app = await db.app.create({ data: { name: 'Run app', urn: `u5675.test:${generateId()}`, organizationId: orgId } });
  return (await db.appRun.create({ data: {
    id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL',
    entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n,
  } })).id;
}
const correct = (wrong: string, corrected: string) =>
  correctUsageCosts(db, { wrongPriceRowId: wrong, correctedPriceRowId: corrected, reason: 'mis-entered rate', actorId: actor });
/** Every ledger entry naming the unit: its debit, and the adjustments of its corrections. */
async function unitLedgerSum(usageEventId: string): Promise<bigint> {
  const { rows } = await pg.query<{ s: string | null }>(
    `SELECT sum(e.amount_micro_cents)::text AS s FROM credit_ledger_entries e
      WHERE (e.source_type = 'usage-event' AND e.source_id = $1)
         OR (e.source_type = 'cost-correction' AND e.source_id IN (SELECT id FROM usage_cost_corrections WHERE usage_event_id = $1))`,
    [usageEventId],
  );
  return BigInt(rows[0].s ?? '0');
}
const debitsOf = async (usageEventId: string) =>
  (await pg.query(`SELECT amount_micro_cents::text AS a FROM credit_ledger_entries WHERE source_type = 'usage-event' AND source_id = $1`, [usageEventId])).rows;
const units = async () => (await pg.query(`SELECT id, app_run_id FROM usage_events WHERE model = $1`, [BASE.model])).rows;
const runCost = async (runId: string) => (await db.appRun.findUniqueOrThrow({ where: { id: runId } })).costMicroCents;

beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
  vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'u5675-org', urn: `u5675-${generateId()}` } })).id;
  actor = (await db.user.create({ data: { id: generateId(), githubId: 5_675_001, githubUsername: `u5675-admin-${generateId()}`, roles: ['ADMIN'] } })).id;
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await pg.query('ROLLBACK').catch(() => undefined);
});

describe('#5675 acceptance 4: a correction never splits a unit from its debit (the real writer, held at its debit)', () => {
  it('W->C1 while held, release, W->C1 again, C1->C2: the debit plus the adjustments equal the charge under C2', async () => {
    const W = await mkRow(30_000_000n, 150_000_000n);
    // Hold the debit: SHARE on the ledger table blocks its INSERT and nothing else this test runs.
    await pg.query('BEGIN');
    const { rows: [{ pid: holder }] } = await pg.query<{ pid: number }>('SELECT pg_backend_pid() AS pid');
    await pg.query('LOCK TABLE credit_ledger_entries IN SHARE MODE');
    const recording = recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    await waitForLockWaitersBlockedBy(db, holder, 1, 5_000);
    // Priced from W already (the price is read before the debit); the corrected rows come later.
    const C1 = await mkRow(15_000_000n, 75_000_000n);
    const C2 = await mkRow(10_000_000n, 50_000_000n);
    await correct(W, C1); // during the hold
    await pg.query('COMMIT');
    const event = await recording;
    expect(event).not.toBeNull();
    await correct(W, C1); // after the release
    await correct(C1, C2);

    expect(await debitsOf(event!.id)).toEqual([{ a: (-W_CHARGE).toString() }]);
    expect(await unitLedgerSum(event!.id)).toBe(-C2_CHARGE);
  });
});

describe('#5675 acceptance 2: metering stays fail-open and the unit is never lost', () => {
  it('a refused debit (#5352, owner deleted) on a run: the unit is recorded with no debit and the run cost counts once', async () => {
    await mkRow(30_000_000n, 150_000_000n);
    const runId = await mkRun();
    await pg.query('UPDATE organizations SET deleted_at = now() WHERE id = $1', [orgId]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER', appRunId: runId });
    expect(event).not.toBeNull();
    expect(warn.mock.calls.filter((c) => c[0] === 'metering.debit_refused_owner_deleted')).toEqual([['metering.debit_refused_owner_deleted', { usageEventId: event!.id }]]);
    expect(await units()).toEqual([{ id: event!.id, app_run_id: runId }]);
    expect(await debitsOf(event!.id)).toEqual([]);
    expect(await runCost(runId)).toBe(W_COST);
  });

  it('a failed debit (#5546, a real SQL error at the ledger insert) on a run: one unit, no debit, the run cost once, the "usage kept" line', async () => {
    await mkRow(30_000_000n, 150_000_000n);
    const runId = await mkRun();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = await recordLlmUsage(failingLedgerInsert(), { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER', appRunId: runId });
    const lines = error.mock.calls.filter((c) => String(c[0]).startsWith('recordLlmUsage failed'));
    expect(event).toBeNull(); // unchanged since #5546: the call answers null when the debit failed
    expect(lines.map((c) => String(c[0]))).toEqual(['recordLlmUsage failed (usage kept, debit NOT recorded): PrismaClientKnownRequestError code=P2010']);
    const kept = await units();
    expect(kept).toHaveLength(1);
    expect(kept[0].app_run_id).toBe(runId);
    expect(await debitsOf(kept[0].id)).toEqual([]);
    expect(await runCost(runId)).toBe(W_COST);
    expect(await db.creditLedgerEntry.count()).toBe(0);
  });

  it('the #5216 missing-run retry: a unit whose run row is gone is recorded without its run, and with its debit', async () => {
    await mkRow(30_000_000n, 150_000_000n);
    const runId = await mkRun();
    await pg.query('DELETE FROM app_runs WHERE id = $1', [runId]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER', appRunId: runId });
    expect(event).not.toBeNull();
    expect(warn.mock.calls.filter((c) => c[0] === 'metering.usage_run_missing')).toHaveLength(1);
    expect(await units()).toEqual([{ id: event!.id, app_run_id: null }]);
    expect(await debitsOf(event!.id)).toEqual([{ a: (-W_CHARGE).toString() }]);
  });
});

/**
 * The real client, whose ledger inserts fail with a real Postgres error (division by zero) inside whatever transaction they run
 * in, so that transaction is aborted as a failed SQL statement aborts it. Every other write is untouched.
 */
function failingLedgerInsert(): PrismaClient {
  const wrapTx = (tx: PrismaClient) => new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop !== 'creditLedgerEntry') return Reflect.get(target, prop, receiver);
      return new Proxy(target.creditLedgerEntry, {
        get(model, method, r) {
          return method === 'create' ? async () => target.$queryRawUnsafe('SELECT 1/0') : Reflect.get(model, method, r);
        },
      });
    },
  });
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) =>
          (target.$transaction as any)((tx: PrismaClient) => fn(wrapTx(tx)), opts);
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PrismaClient;
}
