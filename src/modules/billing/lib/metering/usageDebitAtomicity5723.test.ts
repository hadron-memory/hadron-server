/**
 * hadron-server#5723 pin 1 (deferred from #5702 / #5675, SEC10 F1, Rook): the debit commits and rolls back WITH its unit in
 * `recordLlmUsage` (hrn:node:hadronmemory.com:specs:cor:dmo:170:06, Spend is priced when it is recorded), and a failed debit still
 * does not fail the call (hrn:node:hadronmemory.com:specs:cor:dmo:170:09, Metering never blocks the work it measures).
 *
 * The fault: a test double on `appendForLiveOwner` (the debit's append; `debitCredits` lives in the same module as
 * `recordLlmUsage`, so it cannot be doubled from outside) runs the REAL append, lets it return, and then throws a plain `Error`,
 * armed for one call. That is a debit-stage failure: the unit's transaction rolls back and the unit is recorded once more without
 * its debit (`writeKeepingUnit(false)`).
 *
 * Why this fault point: under the mutant that sends `debitCredits` through `db` instead of `tx`, the real append opens and
 * commits a transaction of its own before it returns (`appendForLiveOwner`'s `db.$transaction`), so its debit row survives the
 * unit's rollback and this pin goes red by assertion. A throw from `creditLedgerEntry.create` instead would roll that inner
 * transaction back too, and the mutant would survive.
 */
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fault = vi.hoisted(() => ({ armed: false, fired: 0 }));
vi.mock('./ledgerOwner.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./ledgerOwner.js')>();
  return {
    ...real,
    appendForLiveOwner: async (...args: Parameters<typeof real.appendForLiveOwner>) => {
      const out = await real.appendForLiveOwner(...args);
      if (fault.armed) {
        fault.armed = false;
        fault.fired += 1;
        throw new Error('#5723 fault after the debit append');
      }
      return out;
    },
  };
});

import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { testRunAgentId } from '../../../platform/test/runAgent.js';
import { generateId } from '../../../../shared/lib/id.js';
import { clearPriceCache, recordLlmUsage } from './index.js';

const BASE = { type: 'app-run', provider: 'anthropic', model: 'claude-5723', tokensIn: 1000, tokensOut: 500 } as const;
// 30M / 150M micro-cents per MTok, 1000 in and 500 out: cost 105_000; markup 2500 bp (CREDIT_MARKUP_PERCENT=25): charge 131_250.
const COST = 105_000n;
const CHARGE = 131_250n;

let pg: Client;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });

let orgId: string;
beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  fault.armed = false;
  fault.fired = 0;
  vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
  vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'u5723-org', urn: `u5723-${generateId()}` } })).id;
  await createPriceRowForTest(db, { data: {
    id: generateId(), provider: BASE.provider, model: BASE.model, tier: 1, inputMicroCentsPerMTok: 30_000_000n,
    outputMicroCentsPerMTok: 150_000_000n, markupBasisPoints: null, effectiveAt: new Date(Date.UTC(2026, 0, 1)),
  } });
});
afterEach(() => {
  fault.armed = false;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function mkRun() {
  const app = await db.app.create({ data: { name: 'Run app', urn: `u5723.test:${generateId()}`, organizationId: orgId } });
  return (await db.appRun.create({ data: {
    id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL',
    entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n,
  } })).id;
}
const units = async () => (await pg.query<{ id: string; app_run_id: string | null }>(
  `SELECT id, app_run_id FROM usage_events WHERE model = $1`, [BASE.model])).rows;
const debitsOf = async (usageEventId: string) => (await pg.query<{ a: string }>(
  `SELECT amount_micro_cents::text AS a FROM credit_ledger_entries WHERE kind = 'debit' AND source_id = $1`, [usageEventId])).rows;

describe('#5723 pin 1: the debit commits and rolls back with its unit (fault after the real append returns)', () => {
  it('one unit, no debit row for it, the run cost once; the call answers null and logs "usage kept, debit NOT recorded"', async () => {
    const runId = await mkRun();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    fault.armed = true;

    // cor:dmo:170:09: a failed debit does not fail the work, so the call resolves (null, unchanged since #5546).
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER', appRunId: runId });
    expect(fault.fired).toBe(1); // the fault was reached: the real append ran and returned first
    expect(event).toBeNull();
    expect(error.mock.calls.filter((c) => String(c[0]).startsWith('recordLlmUsage failed')).map((c) => String(c[0])))
      .toEqual(['recordLlmUsage failed (usage kept, debit NOT recorded):']);

    const kept = await units();
    expect(kept).toHaveLength(1);
    expect(kept[0].app_run_id).toBe(runId);
    // The append committed only if it ran outside the unit's transaction: a row here is the `db`-instead-of-`tx` mutant.
    expect(await debitsOf(kept[0].id)).toEqual([]);
    expect(await db.creditLedgerEntry.count()).toBe(0);
    expect((await db.appRun.findUniqueOrThrow({ where: { id: runId } })).costMicroCents).toBe(COST);
  });

  it('control: unarmed, the same call records the unit with its debit', async () => {
    const runId = await mkRun();
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER', appRunId: runId });
    expect(fault.fired).toBe(0);
    expect(event).not.toBeNull();
    expect(await units()).toEqual([{ id: event!.id, app_run_id: runId }]);
    expect(await debitsOf(event!.id)).toEqual([{ a: (-CHARGE).toString() }]);
    expect((await db.appRun.findUniqueOrThrow({ where: { id: runId } })).costMicroCents).toBe(COST);
  });
});
