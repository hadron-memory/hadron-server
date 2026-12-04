/**
 * #5024 (Billing A15, hrn:node:hadronmemory.com:specs:cor:dmo:170:06): a unit priced from the wrong price row is corrected
 * by a separate record (`usage_cost_corrections`), never by editing the unit; a charged unit's difference goes to the
 * ledger as one `cost-correction` adjustment naming the correction. Every pin is red on main: nothing exists there.
 *
 * Rates (micro-cents per MTok, 1000 tokens in and 500 out):
 *   W  (the wrong row)      30M / 150M -> cost 105_000, charge at 2500 bp 131_250
 *   C1 (dearer than W? no)  15M /  75M -> cost  52_500, charge at 2500 bp  65_625   (W overcharged)
 *   D  (dearer)             60M / 300M -> cost 210_000, charge at 2500 bp 262_500   (W undercharged)
 *   C2                      10M /  50M -> cost  35_000, charge at 2500 bp  43_750
 */
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { clearPriceCache, recordLlmUsage } from './index.js';
import { correctUsageCosts, CostCorrectionInputError } from './costCorrections.js';

const BASE = { type: 'app-run', provider: 'anthropic', model: 'claude-5024', tokensIn: 1000, tokensOut: 500 } as const;

let pg: Client;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });

let orgA: string;
let personP: string;
let actor: string;
let W: string;

let rowSeq = 0;
async function mkRow(inRate: bigint, outRate: bigint, extra: { model?: string; provider?: string; tier?: number; markupBasisPoints?: number | null; at?: Date } = {}) {
  return (await createPriceRowForTest(db, {
    data: {
      id: generateId(),
      provider: extra.provider ?? BASE.provider,
      model: extra.model ?? BASE.model,
      tier: extra.tier ?? 1,
      inputMicroCentsPerMTok: inRate,
      outputMicroCentsPerMTok: outRate,
      markupBasisPoints: extra.markupBasisPoints ?? null,
      effectiveAt: extra.at ?? new Date(Date.UTC(2026, 0, 1) + (rowSeq += 1) * 86_400_000),
    },
  })).id;
}
const C1_RATES = [15_000_000n, 75_000_000n] as const;

/** One unit priced from W: org-billed (charged), person-billed (charged) or own-key (never charged). */
async function unit(kind: 'org' | 'person' | 'own', over: Record<string, unknown> = {}) {
  const ev = await recordLlmUsage(db, {
    ...BASE,
    billableAccount: kind === 'person' ? { userId: personP } : { organizationId: orgA },
    keyOwnerType: kind === 'own' ? 'ORGANIZATION' : 'HADRON_SERVER',
    ...over,
  });
  expect(ev).not.toBeNull();
  return ev!.id;
}
const corr = async (usageEventId?: string) => (await pg.query(
  `SELECT * FROM usage_cost_corrections ${usageEventId ? 'WHERE usage_event_id = $1' : ''} ORDER BY created_at, id`, usageEventId ? [usageEventId] : [])).rows;
const adjustments = async () => (await pg.query(
  `SELECT owner_user_id, organization_id, amount_micro_cents::text AS amount, source_id, note FROM credit_ledger_entries WHERE kind = 'adjustment' AND source_type = 'cost-correction' ORDER BY source_id`)).rows;
const unitCost = async (id: string) => (await pg.query('SELECT cost_micro_cents::text AS c, price_row_id FROM usage_events WHERE id = $1', [id])).rows[0];
const call = (corrected: string, over: Record<string, unknown> = {}, wrong = W) =>
  correctUsageCosts(db, { wrongPriceRowId: wrong, correctedPriceRowId: corrected, reason: 'mis-entered rate', actorId: actor, ...over });

beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
  vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
  orgA = (await db.organization.create({ data: { id: generateId(), name: 'cc-org', urn: `cc-${generateId()}` } })).id;
  personP = (await db.user.create({ data: { id: generateId(), githubId: 50241, githubUsername: 'cc-person' } })).id;
  actor = (await db.user.create({ data: { id: generateId(), githubId: 50242, githubUsername: 'cc-admin', roles: ['ADMIN'] } })).id;
  W = await mkRow(30_000_000n, 150_000_000n);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('#5024 the core, the sign and the owner', () => {
  it('pin 1: two charged units and one own-key unit: three corrections, two adjustments of +(old - new charge) on the right owners, originals untouched', async () => {
    const uOrg = await unit('org');
    const uPerson = await unit('person');
    const uOwn = await unit('own');
    const C1 = await mkRow(...C1_RATES);
    expect(await call(C1)).toEqual({ corrected: 3, remaining: 0 });

    const rows = await corr();
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => r.price_row_id === C1 && r.reason === 'mis-entered rate' && r.created_by === actor)).toBe(true);
    const byUnit = Object.fromEntries(rows.map((r) => [r.usage_event_id, r]));
    expect(String(byUnit[uOrg].corrected_cost_micro_cents)).toBe('52500');
    expect(String(byUnit[uOrg].corrected_charge_micro_cents)).toBe('65625');
    expect(byUnit[uOwn].corrected_charge_micro_cents).toBeNull();

    // 131_250 charged, 65_625 now owed: +65_625 returns credit, on the owner of each unit's debit.
    const adj = await adjustments();
    expect(adj).toHaveLength(2);
    expect(adj.map((a) => a.amount)).toEqual(['65625', '65625']);
    expect(adj.map((a) => a.source_id).sort()).toEqual([byUnit[uOrg].id, byUnit[uPerson].id].sort());
    const ownerOf = (cid: string) => adj.find((a) => a.source_id === cid)!;
    expect(ownerOf(byUnit[uOrg].id).organization_id).toBe(orgA);
    expect(ownerOf(byUnit[uPerson].id).owner_user_id).toBe(personP);
    expect(ownerOf(byUnit[uOrg].id).note).toContain(uOrg);

    // The original cost and the price row of every unit are unchanged.
    for (const id of [uOrg, uPerson, uOwn]) expect(await unitCost(id)).toEqual({ c: '105000', price_row_id: W });
  });

  it('pin 1c: the corrected charge uses the corrected row\'s own markup when it has one', async () => {
    const u = await unit('org');
    const C1 = await mkRow(...C1_RATES, { markupBasisPoints: 5000 });
    await call(C1);
    // 52_500 at 5000 bp = 78_750 owed against 131_250 charged: +52_500 back.
    expect((await corr(u))[0].corrected_charge_micro_cents.toString()).toBe('78750');
    expect((await adjustments()).map((a) => a.amount)).toEqual(['52500']);
  });

  it('pin 1d: a corrected row with no markup falls back to the unit\'s recorded markup, not the fleet default of today', async () => {
    // The unit was charged at its row's 5000 bp; the env default (2500) says nothing about it.
    const W2 = await mkRow(30_000_000n, 150_000_000n, { model: 'claude-5024-b', markupBasisPoints: 5000 });
    const u = await unit('org', { model: 'claude-5024-b' });
    expect((await pg.query('SELECT markup_basis_points FROM usage_events WHERE id = $1', [u])).rows[0].markup_basis_points).toBe(5000);
    const C = await mkRow(...C1_RATES, { model: 'claude-5024-b' });
    await call(C, {}, W2);
    // 105_000 x 1.5 = 157_500 charged; 52_500 x 1.5 = 78_750 owed: +78_750 back (at 2500 bp it would be +91_875).
    expect((await corr(u))[0].corrected_charge_micro_cents.toString()).toBe('78750');
    expect((await adjustments()).map((a) => a.amount)).toEqual(['78750']);
  });

  it('pin 1e (#5679 item 1): a charged unit with NO recorded markup, corrected to a row with none, falls back to the fleet default in force at correction time', async () => {
    // No server writer leaves a charged unit without its markup (the writer that records a unit's price row writes the markup in the
    // same insert whenever it debits), and no CHECK forbids it, so the third arm is pinned, not claimed unreachable: the fixture
    // writes that state by hand. Charged at 2500 bp (131_250), then the default moves to 40%, and the corrected charge follows it.
    const u = await unit('org');
    await pg.query('UPDATE usage_events SET markup_basis_points = NULL WHERE id = $1', [u]);
    expect((await pg.query('SELECT markup_basis_points FROM usage_events WHERE id = $1', [u])).rows[0].markup_basis_points).toBeNull();
    const C = await mkRow(...C1_RATES);
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '40');
    await call(C);
    // 52_500 x 1.4 = 73_500 owed; the debit was 131_250, so +57_750 back (with no markup at all it would be 52_500 and +78_750).
    expect((await corr(u))[0].corrected_charge_micro_cents.toString()).toBe('73500');
    expect((await adjustments()).map((a) => a.amount)).toEqual(['57750']);
  });

  it('pin 2: a second identical call answers {0, 0} and writes nothing', async () => {
    await unit('org'); await unit('own');
    const C1 = await mkRow(...C1_RATES);
    await call(C1);
    const before = [(await corr()).length, (await adjustments()).length];
    expect(await call(C1)).toEqual({ corrected: 0, remaining: 0 });
    expect([(await corr()).length, (await adjustments()).length]).toEqual(before);
  });

  it('pin 3: a dearer corrected row takes more: the adjustment is -(new - old charge)', async () => {
    const u = await unit('org');
    const D = await mkRow(60_000_000n, 300_000_000n);
    await call(D);
    expect((await corr(u))[0].corrected_charge_micro_cents.toString()).toBe('262500');
    expect((await adjustments()).map((a) => a.amount)).toEqual(['-131250']); // 131_250 charged, 262_500 owed
  });

  it('pin 4: three units and limit 2: {2, 1}, then {1, 0}', async () => {
    await unit('org'); await unit('org'); await unit('org');
    const C1 = await mkRow(...C1_RATES);
    expect(await call(C1, { limit: 2 })).toEqual({ corrected: 2, remaining: 1 });
    expect(await call(C1, { limit: 2 })).toEqual({ corrected: 1, remaining: 0 });
    expect(await corr()).toHaveLength(3);
  });

  it('pin 5: a unit corrected twice adjusts the second time against the first correction, not the original', async () => {
    const u = await unit('org');
    const C1 = await mkRow(...C1_RATES);
    const C2 = await mkRow(10_000_000n, 50_000_000n);
    await call(C1);
    expect(await call(C2, {}, C1)).toEqual({ corrected: 1, remaining: 0 });
    const rows = await corr(u);
    expect(rows.map((r) => r.price_row_id)).toEqual([C1, C2]);
    // C1's charge 65_625 -> C2's 43_750: a further +21_875 (not +87_500 against the original 131_250).
    expect((await adjustments()).map((a) => a.amount).sort()).toEqual(['21875', '65625']);
    // The old row no longer selects the unit: it now stands on C2.
    expect(await call(C1)).toEqual({ corrected: 0, remaining: 0 });
  });
});

describe('#5024 refusals before any write', () => {
  it('pin 6: other model, tier or provider, the same row twice, an unknown row, a blank or long reason, and a limit outside 1..1000', async () => {
    await unit('org');
    const sameTriple = await mkRow(...C1_RATES);
    const otherModel = await mkRow(...C1_RATES, { model: 'other-model' });
    const otherTier = await mkRow(...C1_RATES, { tier: 2 });
    const otherProvider = await mkRow(...C1_RATES, { provider: 'openai' });
    const bad: Array<[string, Record<string, unknown>, string?]> = [
      ['other model', {}, otherModel],
      ['other tier', {}, otherTier],
      ['other provider', {}, otherProvider],
      ['same row twice', {}, W],
      ['unknown corrected row', {}, 'no-such-row'],
      ['blank reason', { reason: '   ' }],
      ['reason over 500 characters', { reason: 'x'.repeat(501) }],
      ['limit 0', { limit: 0 }],
      ['limit 1001', { limit: 1001 }],
      ['limit 1.5', { limit: 1.5 }],
    ];
    for (const [label, over, corrected] of bad) {
      await expect(call(corrected ?? sameTriple, over), label).rejects.toBeInstanceOf(CostCorrectionInputError);
    }
    await expect(call(sameTriple, {}, 'no-such-wrong-row')).rejects.toBeInstanceOf(CostCorrectionInputError);
    expect(await corr()).toHaveLength(0);
    expect(await adjustments()).toHaveLength(0);
    // The boundary values are accepted.
    expect(await call(sameTriple, { reason: 'x'.repeat(500), limit: 1000 })).toEqual({ corrected: 1, remaining: 0 });
  });
});

describe('#5024 concurrency', () => {
  it('pin 8: two calls for the same wrong row wait on its advisory lock and correct and adjust each unit once', async () => {
    await unit('org'); await unit('person'); await unit('own');
    const C1 = await mkRow(...C1_RATES);
    const holder = new Client({ connectionString: process.env.DATABASE_URL });
    await holder.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(`SELECT pg_advisory_xact_lock(hashtext('usage-cost-correction'), hashtext($1))`, [W]);
      let settled = 0;
      const calls = [call(C1), call(C1)].map((p) => p.finally(() => { settled += 1; }));
      await new Promise((r) => setTimeout(r, 400));
      expect(settled, 'both calls must still be waiting for the lock').toBe(0);
      expect(await corr()).toHaveLength(0);
      await holder.query('COMMIT');
      const results = await Promise.all(calls);
      expect(results.map((r) => r.corrected).sort()).toEqual([0, 3]);
    } finally { await holder.end(); }
    expect(await corr()).toHaveLength(3);
    expect(await adjustments()).toHaveLength(2);
  });
});

describe('#5024 owners and selection', () => {
  it('pin 9: a charged unit whose organization was soft-deleted gets its correction and no adjustment', async () => {
    const u = await unit('org');
    await db.organization.update({ where: { id: orgA }, data: { deletedAt: new Date() } });
    const C1 = await mkRow(...C1_RATES);
    expect(await call(C1)).toEqual({ corrected: 1, remaining: 0 });
    expect(await corr(u)).toHaveLength(1);
    expect(await adjustments()).toHaveLength(0);
  });

  it('pin 10: a unit with no recorded price row is never selected, whatever its provider and model', async () => {
    await pg.query(`INSERT INTO usage_events (id, type, provider, model, tokens_in, tokens_out, cost_micro_cents, organization_id)
                    VALUES ($1, 'app-run', $2, $3, 1000, 500, 105000, $4)`, [generateId(), BASE.provider, BASE.model, orgA]);
    const C1 = await mkRow(...C1_RATES);
    expect(await call(C1)).toEqual({ corrected: 0, remaining: 0 });
    expect(await corr()).toHaveLength(0);
  });

  it('pin 11: a unit with a recorded markup and no debit is corrected with a null charge and no adjustment ("charged" is read from the ledger)', async () => {
    const id = generateId();
    await pg.query(`INSERT INTO usage_events (id, type, provider, model, tokens_in, tokens_out, cost_micro_cents, organization_id, price_row_id, markup_basis_points)
                    VALUES ($1, 'app-run', $2, $3, 1000, 500, 105000, $4, $5, 2500)`, [id, BASE.provider, BASE.model, orgA, W]);
    const C1 = await mkRow(...C1_RATES);
    expect(await call(C1)).toEqual({ corrected: 1, remaining: 0 });
    const [row] = await corr(id);
    expect(row.corrected_charge_micro_cents).toBeNull();
    expect(await adjustments()).toHaveLength(0);
  });

  it('pin 12: a corrected row with the same prices: the correction is written, no adjustment, and the call succeeds', async () => {
    const u = await unit('org');
    const same = await mkRow(30_000_000n, 150_000_000n);
    expect(await call(same)).toEqual({ corrected: 1, remaining: 0 });
    expect(await corr(u)).toHaveLength(1);
    expect(await adjustments()).toHaveLength(0);
  });

  it('pin 7b: a soft-deleted unit is corrected too (its charge was real)', async () => {
    const u = await unit('org');
    await db.usageEvent.update({ where: { id: u }, data: { deletedAt: new Date() } });
    const C1 = await mkRow(...C1_RATES);
    expect(await call(C1)).toEqual({ corrected: 1, remaining: 0 });
    expect(await adjustments()).toHaveLength(1);
  });

  it('pin 15: the one log line names the actor, both rows and the count, and never the reason', async () => {
    await unit('org'); await unit('own');
    const C1 = await mkRow(...C1_RATES);
    const lines: string[] = [];
    for (const m of ['log', 'info', 'warn'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(' ')); });
    await call(C1, { reason: 'secret-operator-text' });
    const ours = lines.filter((l) => l.includes('usage.cost.corrected'));
    expect(ours).toHaveLength(1);
    expect(ours[0]).toContain(`actor=${actor}`);
    expect(ours[0]).toContain(`wrong=${W}`);
    expect(ours[0]).toContain(`corrected=${C1}`);
    expect(ours[0]).toContain('count=2');
    expect(lines.join('\n')).not.toContain('secret-operator-text');
  });
});
