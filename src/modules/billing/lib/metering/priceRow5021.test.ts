/**
 * #5021 (billing A16, hrn:node:hadronmemory.com:specs:cor:dmo:170:06): a unit records the price row that priced it, the
 * markup applied to its charge and its run; the price lookup switches to a new row at its effective instant in every
 * process; and price rows are kept: the database refuses every DELETE and every content UPDATE, and an audit user id
 * moves only along a recorded account merge. Pins 9 and 9b pass on main (guards for the merge exception); the rest are
 * red there.
 */
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { mergeUsers } from '../../../../shared/test/mergeConsent.js';
import { testRunAgentId } from '../../../platform/test/runAgent.js';
import { generateId } from '../../../../shared/lib/id.js';
import { applyMarkupBp, clearPriceCache, getAiModelPrice, MARKUP_DEBIT_COST_BOUND, recordLlmUsage, resetMeteringWarningsForTests } from './index.js';

const IN_RATE = 30_000_000n;
const OUT_RATE = 150_000_000n;
const BASE = { type: 'app-run', provider: 'anthropic', model: 'claude-5021', tokensIn: 1000, tokensOut: 500 } as const;
// 1000 in @ $3/MTok + 500 out @ $15/MTok = 105_000 micro-cents.
const COST = 105_000n;

let pg: Client;
beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });

let orgId: string;
let userS: string;
let userT: string;
let admin: string;

async function mkPrice(effectiveAt: Date, extra: { inRate?: bigint; markupBasisPoints?: number | null; createdBy?: string | null; model?: string } = {}) {
  return createPriceRowForTest(db, {
    data: {
      id: generateId(),
      provider: 'anthropic',
      model: extra.model ?? BASE.model,
      tier: 1,
      inputMicroCentsPerMTok: extra.inRate ?? IN_RATE,
      outputMicroCentsPerMTok: OUT_RATE,
      markupBasisPoints: extra.markupBasisPoints ?? null,
      effectiveAt,
      createdBy: extra.createdBy ?? null,
    },
  });
}
async function unitRow(id: string) {
  return (await pg.query('SELECT price_row_id, markup_basis_points, app_run_id, cost_micro_cents FROM usage_events WHERE id = $1', [id])).rows[0];
}

let lastMessage = '';
async function code(sql: string, params: unknown[] = []): Promise<string | null> {
  lastMessage = '';
  try { await pg.query(sql, params); return null; } catch (e) { lastMessage = (e as { message?: string }).message ?? ''; return (e as { code?: string }).code ?? 'unknown'; }
}

beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'price-org', urn: `price-${generateId()}` } })).id;
  userS = (await db.user.create({ data: { id: generateId(), githubId: 50211, githubUsername: 'price-s' } })).id;
  userT = (await db.user.create({ data: { id: generateId(), githubId: 50212, githubUsername: 'price-t' } })).id;
  admin = (await db.user.create({ data: { id: generateId(), githubId: 50213, githubUsername: 'price-admin', roles: ['ADMIN'] } })).id;
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe('#5021 a unit records its price row', () => {
  it('pin 1: a priced unit carries the id of the row in force', async () => {
    await mkPrice(new Date('2026-01-01T00:00:00Z'), { inRate: 1n });
    const inForce = await mkPrice(new Date('2026-02-01T00:00:00Z'));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect(event).not.toBeNull();
    const row = await unitRow(event!.id);
    expect([row.price_row_id, row.cost_micro_cents]).toEqual([inForce.id, COST.toString()]);
  });

  it('pin 1b: an unpriced unit carries no price row', async () => {
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const row = await unitRow(event!.id);
    expect([row.price_row_id, row.cost_micro_cents]).toEqual([null, null]);
  });

  it('pin 1d (#5216 item 3): a zero-token unit records the row in force, at cost 0', async () => {
    const row = await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const event = await recordLlmUsage(db, { ...BASE, tokensIn: 0, tokensOut: 0, billableAccount: { organizationId: orgId } });
    const unit = await unitRow(event!.id);
    expect(unit.price_row_id).toBe(row.id);
    expect(BigInt(unit.cost_micro_cents)).toBe(0n);
  });

  it('pin 1c: an openai-compatible unit carries no price row even when a row exists for it', async () => {
    await createPriceRowForTest(db, { data: { id: generateId(), provider: 'openai-compatible', model: BASE.model, tier: 1, inputMicroCentsPerMTok: IN_RATE, outputMicroCentsPerMTok: OUT_RATE, effectiveAt: new Date('2026-01-01T00:00:00Z') } });
    const event = await recordLlmUsage(db, { ...BASE, provider: 'openai-compatible', billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect((await unitRow(event!.id)).price_row_id).toBeNull();
  });
});

describe('#5021 a unit records the markup of its charge', () => {
  it('pin 2: a charged platform-key unit with a row of no markup records the fleet default (2500) and is debited at it', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect((await unitRow(event!.id)).markup_basis_points).toBe(2500);
    const [debit] = await db.creditLedgerEntry.findMany({ where: { sourceId: event!.id } });
    expect(debit.amountMicroCents).toBe(-131_250n); // 105_000 x 1.25
  });

  it('pin 2b: an own-key unit records no markup', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'ORGANIZATION' });
    expect((await unitRow(event!.id)).markup_basis_points).toBeNull();
  });

  it('pin 2c: with debits off, a platform-key unit records no markup', async () => {
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
    const price = await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const row = await unitRow(event!.id);
    expect([row.price_row_id, row.markup_basis_points]).toEqual([price.id, null]);
  });

  it('pin 2d: a platform-key unit with no billable organization is not charged and records no markup', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: null, keyOwnerType: 'HADRON_SERVER' });
    expect((await unitRow(event!.id)).markup_basis_points).toBeNull();
  });

  it('pin 3: a row with its own markup (1000) is what the unit records, whatever the env says', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
    await mkPrice(new Date('2026-01-01T00:00:00Z'), { markupBasisPoints: 1000 });
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect((await unitRow(event!.id)).markup_basis_points).toBe(1000);
    const [debit] = await db.creditLedgerEntry.findMany({ where: { sourceId: event!.id } });
    expect(debit.amountMicroCents).toBe(-115_500n); // 105_000 x 1.10
  });
});

describe('#5021 a unit records its run (gate ruling 9)', () => {
  async function mkRun() {
    const app = await db.app.create({ data: { name: 'Price app', urn: `price.test:${generateId()}`, organizationId: orgId } });
    return (await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n } })).id;
  }

  it('pin 11: a priced unit of a run names the run, and the run total still moves in the same transaction', async () => {
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const runId = await mkRun();
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appRunId: runId });
    expect((await unitRow(event!.id)).app_run_id).toBe(runId);
    expect((await db.appRun.findUniqueOrThrow({ where: { id: runId } })).costMicroCents).toBe(COST);
  });

  it('pin 11b: an unpriced unit of a run names the run too', async () => {
    const runId = await mkRun();
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appRunId: runId });
    expect((await unitRow(event!.id)).app_run_id).toBe(runId);
  });
});

describe('#5216 a unit survives what would drop it', () => {
  async function runGone() {
    const app = await db.app.create({ data: { name: 'Gone app', urn: `price.test:${generateId()}`, organizationId: orgId } });
    const runId = (await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n } })).id;
    await pg.query('DELETE FROM app_runs WHERE id = $1', [runId]);
    return { runId, appId: app.id };
  }

  it('C1: a unit whose run row was hard-deleted is still recorded, with its cost and tokens and no run', async () => {
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const { runId } = await runGone();
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appRunId: runId });
    expect(event).toBeTruthy();
    const row = await unitRow(event!.id);
    expect(row.app_run_id).toBeNull();
    expect(BigInt(row.cost_micro_cents)).toBe(COST);
    expect((await db.usageEvent.findUniqueOrThrow({ where: { id: event!.id } })).tokensIn).toBe(1000);
  });

  it('C2 (#5246): a missing app keeps the unit with its app ID null', async () => {
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appId: generateId() });
    spy.mockRestore();
    expect(event).toMatchObject({ appId: null, organizationId: orgId, costMicroCents: COST });
    expect((await pg.query('SELECT count(*)::int AS n FROM usage_events')).rows[0].n).toBe(1);
  });

  it('D1: an env markup past the column is not a dropped unit: it records markup 0, debits the cost, and warns once', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '1e10');
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    resetMeteringWarningsForTests(); // #5444 item 3: the once-per-process flag, so this count does not depend on test order
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    // #5444 item 3: a second unit under the same bad value adds no second line.
    const second = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect(second).toBeTruthy();
    expect(warn.mock.calls.filter((c) => c[0] === 'credit_markup_percent_env_invalid')).toHaveLength(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('1e10');
    warn.mockRestore();
    expect(event).toBeTruthy();
    expect((await unitRow(event!.id)).markup_basis_points).toBe(0);
    const [debit] = await db.creditLedgerEntry.findMany({ where: { sourceId: event!.id } });
    expect(debit.amountMicroCents).toBe(-COST);
  });

  it('D2: 21474836.47 is used as is; 21474836.48 falls back to 0', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '21474836.47');
    const ok = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect((await unitRow(ok!.id)).markup_basis_points).toBe(2147483647);
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '21474836.48');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    warn.mockRestore();
    expect((await unitRow(bad!.id)).markup_basis_points).toBe(0);
  });
});

describe('#5444 metering follow-ups from the #5440 reviews', () => {
  async function liveRun() {
    const app = await db.app.create({ data: { name: 'Live app', urn: `price.test:${generateId()}`, organizationId: orgId } });
    const runId = (await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n } })).id;
    return { runId, appId: app.id };
  }
  const RUN_GONE = 'metering.usage_run_missing';

  it('item 1: the retry without a hard-deleted run writes one warn line, which echoes no value', async () => {
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const { runId } = await liveRun();
    await pg.query('DELETE FROM app_runs WHERE id = $1', [runId]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appRunId: runId });
    const calls = warn.mock.calls;
    warn.mockRestore();
    expect(event).toBeTruthy();
    expect((await unitRow(event!.id)).app_run_id).toBeNull(); // the retry records the unit without the run
    expect(calls.filter((c) => c[0] === RUN_GONE)).toHaveLength(1);
    expect(JSON.stringify(calls)).not.toContain(runId);
  });

  it('item 2 (#5246): a live run with a missing app keeps the unit and increments the run without a run-gone line', async () => {
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const { runId } = await liveRun();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appRunId: runId, appId: generateId() });
    const warns = warn.mock.calls;
    warn.mockRestore();
    err.mockRestore();
    expect(event).toMatchObject({ appId: null, appRunId: runId, costMicroCents: COST });
    expect(warns.filter((c) => c[0] === RUN_GONE)).toHaveLength(0);
    expect((await pg.query('SELECT count(*)::int AS n FROM usage_events')).rows[0].n).toBe(1);
    expect(BigInt((await pg.query('SELECT cost_micro_cents FROM app_runs WHERE id = $1', [runId])).rows[0].cost_micro_cents)).toBe(COST);
  });

  it('item 3: the reset hook re-arms the once-per-process line, so each test that counts it sees its own', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    vi.stubEnv('CREDIT_MARKUP_PERCENT', 'junk');
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    resetMeteringWarningsForTests();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const count = () => warn.mock.calls.filter((c) => c[0] === 'credit_markup_percent_env_invalid').length;
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const beforeReset = count();
    resetMeteringWarningsForTests();
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const afterReset = count();
    warn.mockRestore();
    expect(beforeReset).toBe(1);
    expect(afterReset).toBe(2);
  });

  it('item 4: the env percent is rounded to the nearest basis point (0.125% is 12.5 bp, recorded as 13; floor would give 12)', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    vi.stubEnv('CREDIT_MARKUP_PERCENT', '0.125');
    await mkPrice(new Date('2026-01-01T00:00:00Z'));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect((await unitRow(event!.id)).markup_basis_points).toBe(13);
    const [debit] = await db.creditLedgerEntry.findMany({ where: { sourceId: event!.id } });
    expect(debit.amountMicroCents).toBe(-105_137n); // ceil(105000 * 10013 / 10000)
  });

  // Item 6, a documented bound (the arithmetic is on MARKUP_DEBIT_COST_BOUND in ./index.ts): at the largest markup a unit
  // can carry (2147483647 bp, a factor of 214749.3647) the int8 debit holds any unit cost up to 42949472980931 micro-cents
  // (about 429,495 USD for ONE call). 6a is a large real unit far under it; 6b is a unit past it.
  it('item 6: MARKUP_DEBIT_COST_BOUND is the exact largest cost whose debit at the largest markup fits int8', () => {
    const INT8_MAX = 2n ** 63n - 1n;
    expect(applyMarkupBp(MARKUP_DEBIT_COST_BOUND, 2147483647) <= INT8_MAX).toBe(true);
    expect(applyMarkupBp(MARKUP_DEBIT_COST_BOUND + 1n, 2147483647) > INT8_MAX).toBe(true);
  });

  it('item 6a (guard): at the largest markup, a 4M-token unit at 600 USD/MTok is recorded and debited exactly', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    const RATE = 60_000_000_000n; // 600 USD per MTok in micro-cents (1e-8 USD)
    await createPriceRowForTest(db, { data: { id: generateId(), provider: 'anthropic', model: 'claude-5444-big', tier: 1, inputMicroCentsPerMTok: RATE, outputMicroCentsPerMTok: RATE, markupBasisPoints: 2147483647, effectiveAt: new Date('2026-01-01T00:00:00Z'), createdBy: null } });
    const event = await recordLlmUsage(db, { ...BASE, model: 'claude-5444-big', tokensIn: 2_000_000, tokensOut: 2_000_000, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    expect(event).toBeTruthy();
    const cost = 240_000_000_000n; // 4e6 tokens * 6e10 / 1e6
    expect(BigInt((await unitRow(event!.id)).cost_micro_cents)).toBe(cost);
    const [debit] = await db.creditLedgerEntry.findMany({ where: { sourceId: event!.id } });
    expect(debit.amountMicroCents).toBe(-51_539_847_528_000_000n); // ceil(2.4e11 * 2147493647 / 10000), computed independently
  });

  it('item 6b (guard): past the bound the markup never drops the unit: the usage row is kept, no ledger row is written, and the failure is logged once', async () => {
    vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
    // 1M tokens at 5e13 micro-cents per MTok: cost 5e13, above the bound, so the marked-up debit (about 1.07e19) is past int8.
    await createPriceRowForTest(db, { data: { id: generateId(), provider: 'anthropic', model: 'claude-5444-over', tier: 1, inputMicroCentsPerMTok: 50_000_000_000_000n, outputMicroCentsPerMTok: 0n, markupBasisPoints: 2147483647, effectiveAt: new Date('2026-01-01T00:00:00Z'), createdBy: null } });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const returned = await recordLlmUsage(db, { ...BASE, model: 'claude-5444-over', tokensIn: 1_000_000, tokensOut: 0, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const errors = err.mock.calls;
    err.mockRestore();
    const rows = (await pg.query("SELECT id, cost_micro_cents, markup_basis_points FROM usage_events WHERE model = 'claude-5444-over'")).rows;
    expect(rows).toHaveLength(1);
    expect(BigInt(rows[0].cost_micro_cents)).toBe(50_000_000_000_000n);
    expect(rows[0].markup_basis_points).toBe(2147483647);
    // The debit is not written at all: no ledger row, neither clamped nor wrapped.
    expect(await db.creditLedgerEntry.count()).toBe(0);
    // ...and the failure is logged, once, by the fail-open catch (which returns null). #5546: the line says the usage row
    // is kept and only the debit failed.
    const failed = errors.filter((c) => String(c[0]).startsWith('recordLlmUsage failed'));
    expect(failed).toHaveLength(1);
    expect(String(failed[0][0])).toMatch(/^recordLlmUsage failed \(usage kept, debit NOT recorded\):/);
    expect(returned).toBeNull();
  });
});

describe('#5021 every process switches to a new row at its effective instant', () => {
  it('pin 6: a unit recorded 1 s after a new row takes effect is priced from it, by a process that cached the old row', async () => {
    const T = new Date(Date.now() + 120_000);
    await mkPrice(new Date('2026-01-01T00:00:00Z'), { inRate: 1n });
    const next = await mkPrice(T); // seeded directly, as another process's setAiModelPrice would have written it
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(T.getTime() - 10_000));
    const cached = await getAiModelPrice(db, 'anthropic', BASE.model); // fills this process's cache with the old row
    expect(cached?.inputMicroCentsPerMTok).toBe(1n);
    vi.setSystemTime(new Date(T.getTime() + 1_000));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId } });
    expect(event!.costMicroCents).toBe(COST); // the old row (input rate 1) would give 75_001
    const row = await unitRow(event!.id);
    expect([row.price_row_id, row.cost_micro_cents]).toEqual([next.id, COST.toString()]);
  });

  it('pin 6b: the unit is priced at its own recorded instant', async () => {
    const T = new Date(Date.now() + 120_000);
    const next = await mkPrice(T);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(T.getTime() + 1_000));
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId } });
    expect(event!.createdAt.getTime()).toBe(T.getTime() + 1_000);
    expect((await unitRow(event!.id)).price_row_id).toBe(next.id);
  });

  it('pin 6c (gate ruling 5): the row that priced a unit is the row in force at its recorded instant, even when the clock passes a new row during the lookup', async () => {
    const T = new Date(Date.now() + 120_000);
    const old = await mkPrice(new Date('2026-01-01T00:00:00Z'), { inRate: 1n });
    const next = await mkPrice(T);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(T.getTime() - 1_000));
    // The clock crosses T while the price lookup runs, as it can on a busy server.
    const slow = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== 'aiModelPrice') return Reflect.get(target, prop, receiver);
        return new Proxy(target.aiModelPrice, {
          get(model, method, r) {
            const fn = Reflect.get(model, method, r);
            if (method !== 'findFirst') return fn;
            return async (...args: unknown[]) => {
              const out = await (fn as (...a: unknown[]) => Promise<unknown>).apply(model, args);
              vi.setSystemTime(new Date(T.getTime() + 1_000));
              return out;
            };
          },
        });
      },
    }) as typeof db;
    const event = await recordLlmUsage(slow, { ...BASE, billableAccount: { organizationId: orgId } });
    const inForceAtStamp = event!.createdAt.getTime() >= T.getTime() ? next.id : old.id;
    expect((await unitRow(event!.id)).price_row_id).toBe(inForceAtStamp);
  });
});

describe('#5021 price rows are kept', () => {
  let priceId: string;
  beforeEach(async () => {
    priceId = (await mkPrice(new Date('2026-01-01T00:00:00Z'), { createdBy: userS, markupBasisPoints: 500 })).id;
  });
  const priceRow = async () => (await pg.query('SELECT * FROM ai_model_prices WHERE id = $1', [priceId])).rows[0];

  it('pin 7: DELETE of a row nothing references is refused', async () => {
    expect(await code('DELETE FROM ai_model_prices WHERE id = $1', [priceId])).toBe('23514');
    expect(lastMessage).toMatch(/never deleted/); // #5216: the UPDATE arm also refuses a DELETE with 23514; the message names the DELETE arm
    expect(await priceRow()).toBeTruthy();
  });

  it('pin 7b: DELETE of a row a unit references is refused', async () => {
    const event = await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId } });
    expect((await unitRow(event!.id)).price_row_id).toBe(priceId);
    expect(await code('DELETE FROM ai_model_prices WHERE id = $1', [priceId])).toBe('23514');
    expect(lastMessage).toMatch(/never deleted/);
    expect(await priceRow()).toBeTruthy();
  });

  const changes: Array<[string, string, unknown]> = [
    ['id', 'id = $2', 'changed-id'],
    ['provider', 'provider = $2', 'other'],
    ['model', 'model = $2', 'other'],
    ['tier', 'tier = $2', 2],
    ['input_micro_cents_per_mtok', 'input_micro_cents_per_mtok = $2', '1'],
    ['output_micro_cents_per_mtok', 'output_micro_cents_per_mtok = $2', '1'],
    ['markup_basis_points', 'markup_basis_points = $2', 9],
    ['markup_basis_points to null', 'markup_basis_points = $2', null],
    ['effective_at', 'effective_at = $2', new Date('2030-01-01T00:00:00Z')],
    ['created_at', 'created_at = $2', new Date('2001-01-01T00:00:00Z')],
    ['updated_at', 'updated_at = $2', new Date('2001-01-01T00:00:00Z')],
    ['deleted_at', 'deleted_at = $2', new Date('2030-01-01T00:00:00Z')],
  ];
  it.each(changes)('pin 8: UPDATE of %s is refused with 23514 and the row is unchanged', async (_c, set, value) => {
    const before = await priceRow();
    expect(await code(`UPDATE ai_model_prices SET ${set} WHERE id = $1`, [priceId, value])).toBe('23514');
    expect(lastMessage).toMatch(/kept/);
    expect(await priceRow()).toEqual(before);
  });

  it('pin 8b: re-pointing an audit id with no recorded merge is refused, for each audit column', async () => {
    expect(await code('UPDATE ai_model_prices SET created_by = $2 WHERE id = $1', [priceId, userT])).toBe('23514');
    expect(await code('UPDATE ai_model_prices SET updated_by = $2 WHERE id = $1', [priceId, userT])).toBe('23514');
    expect(await code('UPDATE ai_model_prices SET deleted_by = $2 WHERE id = $1', [priceId, userT])).toBe('23514');
    expect((await priceRow()).created_by).toBe(userS);
  });

  it('pin 8c: a merge recorded the other way round does not authorise it', async () => {
    await db.userMerge.create({ data: { sourceUserId: userT, targetUserId: userS, mergedBy: userS } });
    expect(await code('UPDATE ai_model_prices SET created_by = $2 WHERE id = $1', [priceId, userT])).toBe('23514');
  });

  it('pin 8d: an audit id along a recorded merge AND a price change in one UPDATE is refused', async () => {
    await db.userMerge.create({ data: { sourceUserId: userS, targetUserId: userT, mergedBy: userT } });
    expect(await code("UPDATE ai_model_prices SET created_by = $2, input_micro_cents_per_mtok = 1 WHERE id = $1", [priceId, userT])).toBe('23514');
    expect((await priceRow()).created_by).toBe(userS);
  });

  it('pin 8e: a session temp table named user_merges cannot forge the merge proof', async () => {
    await pg.query('CREATE TEMP TABLE user_merges (LIKE public.user_merges INCLUDING DEFAULTS)');
    try {
      await pg.query('INSERT INTO pg_temp.user_merges (source_user_id, target_user_id, merged_by) VALUES ($1, $2, $2)', [userS, userT]);
      expect(await code('UPDATE ai_model_prices SET created_by = $2 WHERE id = $1', [priceId, userT])).toBe('23514');
    } finally {
      await pg.query('DROP TABLE pg_temp.user_merges');
    }
  });

  it('pin 9 (guard): merging away a user who set a price row succeeds and re-points created_by; nothing else changes', async () => {
    const before = await priceRow();
    await mergeUsers(db, { sourceUserId: userS, targetUserId: userT, actorUserId: admin });
    const after = await priceRow();
    expect(after.created_by).toBe(userT);
    expect({ ...after, created_by: null }).toEqual({ ...before, created_by: null });
  });

  it('pin 9b (guard): with the merge recorded, every audit column may follow it', async () => {
    await db.userMerge.create({ data: { sourceUserId: userS, targetUserId: userT, mergedBy: userT } });
    expect(await code('UPDATE ai_model_prices SET created_by = $2 WHERE id = $1', [priceId, userT])).toBeNull();
  });

  it('pin 12: cleanDb empties the price table and the units that reference it, though the trigger refuses a DELETE', async () => {
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId } });
    await cleanDb(db);
    expect((await pg.query('SELECT (SELECT count(*) FROM ai_model_prices)::int AS p, (SELECT count(*) FROM usage_events)::int AS u')).rows[0]).toEqual({ p: 0, u: 0 });
  });
});
