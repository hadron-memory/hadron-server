/**
 * #5505 EXPAND step (hrn:node:hadronmemory.com:specs:cor:dmo:170:06, Holger A 2026-11-28; Xan's gate and its amendment):
 * the database will enforce the 60-second price-row lead, so before the CONTRACT migration moves the trigger's INSERT
 * bound from now to now + 60 s, `setAiModelPrice` must already write rows that bound accepts, with a named margin for a
 * clock difference between this process and the database, and must map the contract trigger's refusal to its own typed
 * refusal. This step changes nothing in the database.
 *
 * The contract arm does not exist yet, so the pins that need it install it on this worker's own database for the test
 * (`installContractArm`: the shared SQL source with its INSERT bound moved to now + 60 s and its refusal text replaced by
 * the contract wording) and restore the shared source afterwards.
 *
 * Red on main: pins 1, 2, 3 and 5 (main's default is now + 60 s on the app clock, which the contract arm refuses as soon
 * as the app clock is behind the database's, and main does not recognise the contract arm's refusal, so a caller sees an
 * internal error). Pins 4 and 6 are guards that pass on main by design: the previous image's default is still accepted
 * during the overlap, and the shared SQL source is untouched by this step.
 */
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { typeDefs } from './typeDefs.js';
import { resolvers, type Context } from './resolvers.js';
import * as priceCache from '../../../lib/metering/priceCache.js';

const { clearPriceCache, PRICE_CACHE_TTL_MS } = priceCache;
// Read off the module object so that main (which has neither) fails these pins on their values rather than at import.
const MIN_LEAD_MS = (priceCache as Record<string, unknown>).PRICE_ROW_MIN_LEAD_MS as number | undefined;
const MARGIN_MS = (priceCache as Record<string, unknown>).PRICE_ROW_LEAD_MARGIN_MS as number | undefined;

const SOURCE = readFileSync(new URL('../../../../prisma/ai-model-price-invariants.sql', import.meta.url), 'utf8');
const EXPAND_BOUND = "IF NEW.effective_at < (clock_timestamp() AT TIME ZONE 'UTC')\n";
const EXPAND_REFUSAL = "'Price rows are never dated in the past: a new price takes effect from now on'";
/** The contract arm's refusal wording (#5505 contract step): the expand image must recognise it. */
const CONTRACT_REFUSAL = "'Price rows take effect at least 60 seconds from now: a new price is never dated sooner'";

/** The shared source with the contract step's INSERT bound (now + 60 s) and refusal text, for these pins only. */
function contractArmSql(): string {
  expect(SOURCE.split(EXPAND_BOUND)).toHaveLength(2);
  expect(SOURCE.split(EXPAND_REFUSAL)).toHaveLength(2);
  return SOURCE
    .replace(EXPAND_BOUND, `IF NEW.effective_at < (clock_timestamp() AT TIME ZONE 'UTC') + interval '${PRICE_CACHE_TTL_MS / 1000} seconds'\n`)
    .replace(EXPAND_REFUSAL, CONTRACT_REFUSAL);
}

const server = new ApolloServer<Context>({ typeDefs, resolvers });
async function gql(query: string, ctx: Partial<Context>, variables?: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  return res.body.singleResult;
}
const SET_PRICE = `mutation($input: SetAiModelPriceInput!) { setAiModelPrice(input: $input) { id effectiveAt } }`;
const priceInput = { provider: 'anthropic', model: 'claude-lead-5505', inputMicroCentsPerMTok: '30000000', outputMicroCentsPerMTok: '150000000' };

let pg: Client;
let admin: string;
const adminCtx = (): Partial<Context> => ({ userId: admin, roles: ['ADMIN'] });

beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });
beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  admin = (await db.user.create({ data: { id: generateId(), githubId: 55051, githubUsername: 'lead-5505-admin', roles: ['ADMIN'] } })).id;
});
afterEach(async () => {
  vi.useRealTimers();
  await pg.query(SOURCE); // restore the shared (expand) arm whatever a pin installed
});

const installContractArm = () => pg.query(contractArmSql());
/** This process's clock runs `ms` behind the database's (the database and the test share one real clock). */
function appClockBehindBy(ms: number): Date {
  const appNow = new Date(Date.now() - ms);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(appNow);
  return appNow;
}
const insertDirect = (effectiveAt: Date) => pg.query(
  `INSERT INTO ai_model_prices (id, provider, model, tier, input_micro_cents_per_mtok, output_micro_cents_per_mtok, effective_at)
   VALUES ($1, 'anthropic', 'claude-direct-5505', 1, 7, 9, $2::timestamptz AT TIME ZONE 'UTC')`,
  [generateId(), effectiveAt.toISOString()],
);

describe('#5505 expand: setAiModelPrice keeps a named margin over the database lead', () => {
  it('pin 5: the minimum lead is the cache lifetime plus a named, positive margin', () => {
    expect(MARGIN_MS).toBeGreaterThan(0);
    expect(MIN_LEAD_MS).toBe(PRICE_CACHE_TTL_MS + (MARGIN_MS ?? NaN));
  });

  it('pin 1: an omitted effectiveAt is now plus the cache lifetime plus the margin (app clock)', async () => {
    const appNow = appClockBehindBy(0);
    const res = await gql(SET_PRICE, adminCtx(), { input: priceInput });
    expect(res.errors).toBeUndefined();
    const at = new Date((res.data as { setAiModelPrice: { effectiveAt: string } }).setAiModelPrice.effectiveAt).getTime();
    expect(at - appNow.getTime()).toBe(PRICE_CACHE_TTL_MS + (MARGIN_MS ?? NaN));
  });

  it('pin 2: under the contract arm, with the app clock 3 s behind the database, the default and an effectiveAt at exactly the earliest both succeed', async () => {
    await installContractArm();
    const appNow = appClockBehindBy(3_000);
    const dflt = await gql(SET_PRICE, adminCtx(), { input: priceInput });
    expect(dflt.errors).toBeUndefined();
    const exact = new Date(appNow.getTime() + (MIN_LEAD_MS ?? PRICE_CACHE_TTL_MS)).toISOString();
    const atEarliest = await gql(SET_PRICE, adminCtx(), { input: { ...priceInput, tier: 2, effectiveAt: exact } });
    expect(atEarliest.errors).toBeUndefined();
    expect(await db.aiModelPrice.count()).toBe(2);
  });

  it('pin 3: under the contract arm, a clock difference beyond the margin is the typed BAD_USER_INPUT and writes nothing', async () => {
    await installContractArm();
    appClockBehindBy(10_000);
    const res = await gql(SET_PRICE, adminCtx(), { input: priceInput });
    expect(res.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(res.errors?.[0]?.message).toMatch(/too soon by the database's clock/);
    expect(await db.aiModelPrice.count()).toBe(0);
  });

  it('pin 4 (guard, overlap): the previous image\'s default (now + the cache lifetime, written a request later) is accepted by the trigger as shipped, and refused only by the contract arm', async () => {
    const oldDefault = () => new Date(Date.now() + PRICE_CACHE_TTL_MS);
    await expect(insertDirect(oldDefault())).resolves.toBeTruthy();
    await installContractArm();
    await expect(insertDirect(new Date(Date.now() + PRICE_CACHE_TTL_MS - 1_000))).rejects.toMatchObject({ code: '23514' });
    await expect(insertDirect(new Date(Date.now() + PRICE_CACHE_TTL_MS + 1_000))).resolves.toBeTruthy();
  });

  it('pin 6 (guard): the expand step leaves the database bound at "not in the past" (the contract is a later migration)', () => {
    expect(SOURCE).toContain(EXPAND_BOUND);
    expect(SOURCE).not.toMatch(/clock_timestamp\(\) AT TIME ZONE 'UTC'\)\s*\+/);
  });
});
