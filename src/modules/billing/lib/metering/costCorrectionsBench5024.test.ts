/**
 * #5024 (Billing A15) measurement, not a CI check. Runs only with COST_CORRECTION_BENCH=1:
 *
 *   COST_CORRECTION_BENCH=1 COST_CORRECTION_BENCH_OUT=/path/to/out.txt pnpm vitest run src/lib/metering/costCorrectionsBench5024.test.ts
 *
 * 1,000 charged units of one organization priced from a wrong row, among 50,000 units of other rows, each with its debit on the
 * ledger. Times one `correctUsageCosts` call of the maximum limit (the one transaction: lock, selection, 1,000 corrections and
 * 1,000 adjustments, the remaining count), then the call that finds nothing left.
 */
import { appendFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { correctUsageCosts } from './costCorrections.js';

const UNITS = 1000;
const OTHERS = 50_000;

describe('#5024 measurement: one correctUsageCosts call of 1,000 charged units', () => {
  it.runIf(process.env.COST_CORRECTION_BENCH === '1')('duration of the call', async () => {
    await cleanDb(db);
    const orgId = (await db.organization.create({ data: { id: generateId(), name: 'cc-bench', urn: 'cc-bench' } })).id;
    const actor = (await db.user.create({ data: { id: generateId(), githubId: 50299, githubUsername: 'cc-bench', roles: ['ADMIN'] } })).id;
    const mk = async (model: string, inRate: bigint) => (await createPriceRowForTest(db, { data: { id: generateId(), provider: 'anthropic', model, tier: 1, inputMicroCentsPerMTok: inRate, outputMicroCentsPerMTok: inRate * 5n, effectiveAt: new Date('2026-01-01T00:00:00Z') } })).id;
    const W = await mk('bench-wrong', 30_000_000n);
    const C = (await createPriceRowForTest(db, { data: { id: generateId(), provider: 'anthropic', model: 'bench-wrong', tier: 1, inputMicroCentsPerMTok: 15_000_000n, outputMicroCentsPerMTok: 75_000_000n, effectiveAt: new Date('2026-02-01T00:00:00Z') } })).id;
    const other = await mk('bench-other', 1_000_000n);
    const unit = (priceRowId: string, model: string) => ({ id: generateId(), type: 'app-run', provider: 'anthropic', model, tokensIn: 1000, tokensOut: 500, costMicroCents: 105_000n, organizationId: orgId, priceRowId, markupBasisPoints: 2500 });
    const wrong = Array.from({ length: UNITS }, () => unit(W, 'bench-wrong'));
    const rest = Array.from({ length: OTHERS }, () => unit(other, 'bench-other'));
    for (let i = 0; i < rest.length; i += 5_000) await db.usageEvent.createMany({ data: rest.slice(i, i + 5_000) });
    await db.usageEvent.createMany({ data: wrong });
    await db.creditLedgerEntry.createMany({ data: wrong.map((u) => ({ id: generateId(), organizationId: orgId, kind: 'debit', amountMicroCents: -131_250n, sourceType: 'usage-event', sourceId: u.id })) });
    await db.$executeRawUnsafe('ANALYZE usage_events');
    const t0 = performance.now();
    const first = await correctUsageCosts(db, { wrongPriceRowId: W, correctedPriceRowId: C, reason: 'bench', actorId: actor });
    const ms = performance.now() - t0;
    const t1 = performance.now();
    const second = await correctUsageCosts(db, { wrongPriceRowId: W, correctedPriceRowId: C, reason: 'bench', actorId: actor });
    const ms2 = performance.now() - t1;
    expect(first).toEqual({ corrected: UNITS, remaining: 0 });
    expect(second).toEqual({ corrected: 0, remaining: 0 });
    const line = `#5024 bench: ${UNITS} corrected in ${ms.toFixed(0)} ms (${(ms / UNITS).toFixed(2)} ms/unit); empty call ${ms2.toFixed(0)} ms; ${OTHERS} other units present`;
    console.log(line);
    if (process.env.COST_CORRECTION_BENCH_OUT) appendFileSync(process.env.COST_CORRECTION_BENCH_OUT, `${line}\n`);
  }, 600_000);
});
