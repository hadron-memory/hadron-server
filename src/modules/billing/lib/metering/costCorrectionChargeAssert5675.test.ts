/**
 * hadron-server#5675 item 1: the cost-correction writer asserts its own invariant. A unit with a live debit is charged, so its
 * corrected charge is never null; the adjustment's skip (`correctedCharge != null`) leans on that. Should a future change make
 * the corrected charge null for a charged unit, the correction must refuse loudly and write nothing, not skip the adjustment
 * silently (hrn:node:hadronmemory.com:specs:cor:dmo:170:06: "Where the unit was charged, a ledger adjustment carries the
 * difference"). A DB CHECK cannot say this: "a debit exists" is a row in another table.
 *
 * The impossible state is made through a test double on the writer's import of `applyMarkupBp` (only `costCorrections.ts`
 * sees it; `recordLlmUsage` keeps the real one). Red on main: the correction is written and its adjustment skipped.
 */
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// `nullCharge` nulls every corrected charge; `nullOnCall` (#5723) nulls only the Nth call of the writer's `applyMarkupBp`
// (1-based, counted in `calls`), which is the Nth charged unit of the batch (the loop prices units in its selection order).
const stub = vi.hoisted(() => ({ nullCharge: false, nullOnCall: 0, calls: 0 }));
vi.mock('./index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./index.js')>();
  return {
    ...real,
    applyMarkupBp: (cost: bigint, bp: number) => {
      stub.calls += 1;
      if (stub.nullCharge || (stub.nullOnCall > 0 && stub.calls === stub.nullOnCall)) return null as unknown as bigint;
      return real.applyMarkupBp(cost, bp);
    },
  };
});

import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { clearPriceCache, recordLlmUsage } from './index.js';
import { correctUsageCosts } from './costCorrections.js';

const BASE = { type: 'app-run', provider: 'anthropic', model: 'claude-5675a', tokensIn: 1000, tokensOut: 500 } as const;

let pg: Client;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });

let orgId: string;
let rowSeq = 0;
const mkRow = async (inRate: bigint, outRate: bigint) => (await createPriceRowForTest(db, { data: {
  id: generateId(), provider: BASE.provider, model: BASE.model, tier: 1, inputMicroCentsPerMTok: inRate, outputMicroCentsPerMTok: outRate,
  markupBasisPoints: null, effectiveAt: new Date(Date.UTC(2026, 0, 1) + (rowSeq += 1) * 86_400_000),
} })).id;
const count = async (sql: string) => (await pg.query<{ n: number }>(sql)).rows[0].n;

beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  stub.nullCharge = false;
  stub.nullOnCall = 0;
  stub.calls = 0;
  vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
  vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'c5675-org', urn: `c5675-${generateId()}` } })).id;
});
afterEach(() => { stub.nullCharge = false; stub.nullOnCall = 0; vi.unstubAllEnvs(); });

describe('#5675 item 1: a charged unit whose corrected charge is null is refused, not skipped', () => {
  it('a live debit and a null corrected charge: the correction throws the named refusal and writes nothing', async () => {
    const W = await mkRow(30_000_000n, 150_000_000n);
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect(event).not.toBeNull();
    expect(await count(`SELECT count(*)::int AS n FROM credit_ledger_entries WHERE kind = 'debit'`)).toBe(1);
    const C1 = await mkRow(15_000_000n, 75_000_000n);

    stub.nullCharge = true;
    await expect(correctUsageCosts(db, { wrongPriceRowId: W, correctedPriceRowId: C1, reason: 'mis-entered rate', actorId: null }))
      .rejects.toMatchObject({ name: 'CostCorrectionChargeMissingError' });
    expect(await count('SELECT count(*)::int AS n FROM usage_cost_corrections')).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM credit_ledger_entries WHERE kind = 'adjustment'`)).toBe(0);
  });

  it('control: with the real markup the same correction is written with its adjustment', async () => {
    const W = await mkRow(30_000_000n, 150_000_000n);
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const C1 = await mkRow(15_000_000n, 75_000_000n);
    expect(await correctUsageCosts(db, { wrongPriceRowId: W, correctedPriceRowId: C1, reason: 'mis-entered rate', actorId: null }))
      .toEqual({ corrected: 1, remaining: 0 });
    expect(await count(`SELECT count(*)::int AS n FROM credit_ledger_entries WHERE kind = 'adjustment'`)).toBe(1);
  });
});

/**
 * hadron-server#5723 pin 2 (deferred from #5702, BLIND F1, Jane): the refusal on a LATER unit rolls back what the same call
 * already wrote for earlier units. Holds because the whole loop runs in one `db.$transaction`; a change that commits each unit
 * on its own leaves the first unit's correction and adjustment behind, and turns this red.
 */
describe('#5723 pin 2: a refusal on the second unit rolls back the first unit\'s correction and adjustment', () => {
  it('two charged units under one wrong row, a null corrected charge on the second only: the call throws and writes nothing', async () => {
    const W = await mkRow(30_000_000n, 150_000_000n);
    const first = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const second = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(await count(`SELECT count(*)::int AS n FROM credit_ledger_entries WHERE kind = 'debit'`)).toBe(2);
    const C1 = await mkRow(15_000_000n, 75_000_000n);

    stub.calls = 0; // count only the writer's calls from here (recordLlmUsage's markup was taken above)
    stub.nullOnCall = 2;
    await expect(correctUsageCosts(db, { wrongPriceRowId: W, correctedPriceRowId: C1, reason: 'mis-entered rate', actorId: null }))
      .rejects.toMatchObject({ name: 'CostCorrectionChargeMissingError' });
    // The first unit was priced and reached its writes before the second refused: the refusal came from the second unit.
    expect(stub.calls).toBe(2);
    expect(await count('SELECT count(*)::int AS n FROM usage_cost_corrections')).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM credit_ledger_entries WHERE kind = 'adjustment'`)).toBe(0);
  });

  it('control: unstubbed, the same two units are both corrected, each with its adjustment', async () => {
    const W = await mkRow(30_000_000n, 150_000_000n);
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const C1 = await mkRow(15_000_000n, 75_000_000n);
    expect(await correctUsageCosts(db, { wrongPriceRowId: W, correctedPriceRowId: C1, reason: 'mis-entered rate', actorId: null }))
      .toEqual({ corrected: 2, remaining: 0 });
    expect(await count('SELECT count(*)::int AS n FROM usage_cost_corrections')).toBe(2);
    expect(await count(`SELECT count(*)::int AS n FROM credit_ledger_entries WHERE kind = 'adjustment'`)).toBe(2);
  });
});
