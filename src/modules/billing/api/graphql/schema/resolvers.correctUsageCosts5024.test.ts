/**
 * #5024 (Billing A15, hrn:node:hadronmemory.com:specs:cor:dmo:170:06): `correctUsageCosts` is a platform-admin write
 * (a pricing act, not a payment), and every place that shows a unit's cost shows the correction beside it. Red on main:
 * neither the mutation nor the fields exist.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../../platform/test/appWithKey.js';
import { testRunAgentId } from '../../../../platform/test/runAgent.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { clearPriceCache, recordLlmUsage } from '../../../lib/metering/index.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
async function gql(query: string, ctx: Partial<Context>, variables?: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  return res.body.singleResult;
}

const CORRECT = `mutation($input: CorrectUsageCostsInput!) { correctUsageCosts(input: $input) { corrected remaining } }`;
const BASE = { type: 'app-run', provider: 'anthropic', model: 'claude-gql5024', tokensIn: 1000, tokensOut: 500 } as const;

let platformAdmin: string, orgAdmin: string, billingUser: string, member: string, other: string;
let orgId: string;
let W: string, C1: string;
let appKeyCtx: Partial<Context>;

let rowSeq = 0;
const mkRow = async (inRate: bigint, outRate: bigint) => (await createPriceRowForTest(db, {
  data: { id: generateId(), provider: BASE.provider, model: BASE.model, tier: 1, inputMicroCentsPerMTok: inRate, outputMicroCentsPerMTok: outRate, effectiveAt: new Date(Date.UTC(2026, 0, 1) + (rowSeq += 1) * 86_400_000) },
})).id;
const input = (over: Record<string, unknown> = {}) => ({ input: { wrongPriceRowId: W, correctedPriceRowId: C1, reason: 'mis-entered rate', ...over } });
const adminCtx = (): Partial<Context> => ({ userId: platformAdmin, roles: ['ADMIN'] });
const count = async (table: string) => Number((await db.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM ${table}`))[0].n);

beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
  vi.stubEnv('CREDIT_MARKUP_PERCENT', '25');
  const mkUser = (n: number, name: string, roles: ('ADMIN' | 'READER' | 'BILLING')[] = ['READER']) =>
    db.user.create({ data: { id: generateId(), githubId: 50250 + n, githubUsername: name, roles } });
  platformAdmin = (await mkUser(1, 'cu-platform', ['ADMIN'])).id;
  orgAdmin = (await mkUser(2, 'cu-orgadmin')).id;
  billingUser = (await db.user.create({ data: { id: generateId(), handle: 'cu-billing', roles: ['BILLING'] } })).id;
  member = (await mkUser(4, 'cu-member')).id;
  other = (await mkUser(5, 'cu-other')).id;
  const org = await db.organization.create({ data: { id: generateId(), name: 'cu-org', urn: `cu-${generateId()}` } });
  orgId = org.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: orgAdmin, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: member, role: 'READER' } });
  const { app, key } = await createDbAppWithKey(db, 'cu-app', orgId) as unknown as { app: { id: string }; key?: { id: string } };
  appKeyCtx = { appId: app.id, appKeyId: key?.id ?? generateId(), roles: [] };
  W = await mkRow(30_000_000n, 150_000_000n);
});
// #5679 item 3: the stubs above never leak into a later file in the same worker.
afterEach(() => { vi.unstubAllEnvs(); });

describe('#5024 pin 7: who may call', () => {
  it('an organization ADMIN, a BILLING-only user, an App key, a plain member and an anonymous caller are FORBIDDEN and nothing is written', async () => {
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    C1 = await mkRow(15_000_000n, 75_000_000n);
    const callers: Array<[string, Partial<Context>]> = [
      ['org admin', { userId: orgAdmin, roles: ['READER'] }],
      ['billing role', { userId: billingUser, roles: ['BILLING'] }],
      ['app key', appKeyCtx],
      ['member', { userId: member, roles: ['READER'] }],
      ['anonymous', { roles: [] }],
    ];
    for (const [label, ctx] of callers) {
      const res = await gql(CORRECT, ctx, input());
      expect(res.errors?.[0]?.extensions?.code, label).toBe('FORBIDDEN');
    }
    expect(await count('usage_cost_corrections')).toBe(0);
  });

  it('a platform admin corrects, and a bad input answers BAD_USER_INPUT', async () => {
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    C1 = await mkRow(15_000_000n, 75_000_000n);
    const ok = await gql(CORRECT, adminCtx(), input());
    expect(ok.errors).toBeUndefined();
    expect((ok.data as { correctUsageCosts: unknown }).correctUsageCosts).toEqual({ corrected: 1, remaining: 0 });
    for (const bad of [{ reason: ' ' }, { limit: 0 }, { limit: 1001 }, { correctedPriceRowId: W }, { correctedPriceRowId: 'nope' }]) {
      const res = await gql(CORRECT, adminCtx(), input(bad));
      expect(res.errors?.[0]?.extensions?.code, JSON.stringify(bad)).toBe('BAD_USER_INPUT');
    }
  });
});

describe('#5024 pin 13: the correction beside the cost', () => {
  const ago = () => new Date(Date.now() - 86_400_000).toISOString();
  const ahead = () => new Date(Date.now() + 86_400_000).toISOString();

  it('UsageEvent.correctedCostMicroCents is null for a unit never corrected and the newest correction otherwise; costMicroCents stays the original', async () => {
    const mem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `cu-${generateId()}:k`, name: 'k', class: 'knowledge' } });
    const corrected = await recordLlmUsage(db, { ...BASE, userId: member, memoryId: mem.id, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    C1 = await mkRow(15_000_000n, 75_000_000n);
    await gql(CORRECT, adminCtx(), input());
    clearPriceCache(); // the lookup caches the row in force for a minute
    // A unit recorded after the correction is priced from the newest row (C1) and has no correction.
    const clean = await recordLlmUsage(db, { ...BASE, userId: member, memoryId: mem.id, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    const q = `query($m: ID!) { usageEvents(memoryRef: $m) { id costMicroCents correctedCostMicroCents userId } }`;
    // The member's own rows (whole) and another reader's view of them (volume only) both show the figure: it is a volume field.
    for (const ctx of [{ userId: member, roles: ['READER'] }, { userId: orgAdmin, roles: ['READER'] }] as Partial<Context>[]) {
      const res = await gql(q, ctx, { m: mem.id });
      expect(res.errors).toBeUndefined();
      const rows = (res.data as { usageEvents: Array<{ id: string; costMicroCents: string; correctedCostMicroCents: string | null }> }).usageEvents;
      const a = rows.find((r) => r.id === corrected!.id)!;
      const b = rows.find((r) => r.id === clean!.id)!;
      expect([a.costMicroCents, a.correctedCostMicroCents]).toEqual(['105000', '52500']);
      expect([b.costMicroCents, b.correctedCostMicroCents]).toEqual(['52500', null]);
    }
  });

  it('AppRun.correctedCostMicroCents is the run counter plus the corrections of its units; null counter stays null', async () => {
    const app = await db.app.create({ data: { name: 'cu app', urn: `cu.test:${generateId()}`, organizationId: orgId } });
    const mkRun = async (costMicroCents: bigint | null) => (await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents } })).id;
    const run = await mkRun(0n);
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appRunId: run });
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, appRunId: run });
    C1 = await mkRow(15_000_000n, 75_000_000n);
    await gql(CORRECT, adminCtx(), input());
    const q = `query($r: ID!) { appRun(ref: $r) { costMicroCents correctedCostMicroCents } }`;
    const res = await gql(q, adminCtx(), { r: run });
    expect(res.errors).toBeUndefined();
    expect((res.data as { appRun: unknown }).appRun).toEqual({ costMicroCents: '210000', correctedCostMicroCents: '105000' });
    // #5679 item 6: a run with a KNOWN cost and no corrected unit has no corrected figure (null), never its own cost restated.
    const untouched = await mkRun(4200n);
    const res3 = await gql(q, adminCtx(), { r: untouched });
    expect(res3.errors).toBeUndefined();
    expect((res3.data as { appRun: unknown }).appRun).toEqual({ costMicroCents: '4200', correctedCostMicroCents: null });
    const unknownRun = await mkRun(null);
    const res2 = await gql(q, adminCtx(), { r: unknownRun });
    expect((res2.data as { appRun: unknown }).appRun).toEqual({ costMicroCents: null, correctedCostMicroCents: null });
  });

  it('aiSpend shows correctionMicroCents, and chargedMicroCents includes the adjustments', async () => {
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    await recordLlmUsage(db, { ...BASE, billableAccount: { organizationId: orgId }, keyOwnerType: 'ORGANIZATION' });
    const q = `query($o: String!, $f: String!, $t: String!) { aiSpend(orgRef: $o, from: $f, to: $t, groupBy: MODEL) { rows { key costMicroCents correctionMicroCents chargedMicroCents } } }`;
    const vars = { o: orgId, f: ago(), t: ahead() };
    const before = await gql(q, adminCtx(), vars);
    expect(before.errors).toBeUndefined();
    expect((before.data as { aiSpend: { rows: unknown[] } }).aiSpend.rows).toEqual([
      { key: 'anthropic/claude-gql5024', costMicroCents: '210000', correctionMicroCents: '0', chargedMicroCents: '131250' }]);
    C1 = await mkRow(15_000_000n, 75_000_000n);
    await gql(CORRECT, adminCtx(), input());
    const after = await gql(q, adminCtx(), vars);
    // Cost stays the original (210_000); the correction is its own figure (2 x (52_500 - 105_000)); the charge is what is now owed
    // (the debit 131_250 less the adjustment 65_625), and the own-key unit still has none.
    expect((after.data as { aiSpend: { rows: unknown[] } }).aiSpend.rows).toEqual([
      { key: 'anthropic/claude-gql5024', costMicroCents: '210000', correctionMicroCents: '-105000', chargedMicroCents: '65625' }]);
  });

  it('pin 13b: a unit corrected twice shows the NEWEST correction on every read, and charged follows both adjustments', async () => {
    const app = await db.app.create({ data: { name: 'cu app2', urn: `cu.test:${generateId()}`, organizationId: orgId } });
    const run = (await db.appRun.create({ data: { id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL', entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n } })).id;
    const mem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `cu-${generateId()}:k2`, name: 'k2', class: 'knowledge' } });
    const unit = await recordLlmUsage(db, { ...BASE, userId: member, memoryId: mem.id, appRunId: run, billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER' });
    C1 = await mkRow(15_000_000n, 75_000_000n);
    const C2 = await mkRow(10_000_000n, 50_000_000n);
    await gql(CORRECT, adminCtx(), input());
    await gql(CORRECT, adminCtx(), input({ wrongPriceRowId: C1, correctedPriceRowId: C2 }));
    const ue = await gql(`query($m: ID!) { usageEvents(memoryRef: $m) { id costMicroCents correctedCostMicroCents } }`, { userId: member, roles: ['READER'] }, { m: mem.id });
    expect((ue.data as { usageEvents: unknown[] }).usageEvents).toEqual([{ id: unit!.id, costMicroCents: '105000', correctedCostMicroCents: '35000' }]);
    const r = await gql(`query($r: ID!) { appRun(ref: $r) { costMicroCents correctedCostMicroCents } }`, adminCtx(), { r: run });
    expect((r.data as { appRun: unknown }).appRun).toEqual({ costMicroCents: '105000', correctedCostMicroCents: '35000' });
    const spend = await gql(`query($o: String!, $f: String!, $t: String!) { aiSpend(orgRef: $o, from: $f, to: $t, groupBy: MODEL) { rows { costMicroCents correctionMicroCents chargedMicroCents } } }`, adminCtx(),
      { o: orgId, f: new Date(Date.now() - 86_400_000).toISOString(), t: new Date(Date.now() + 86_400_000).toISOString() });
    // Debit 131_250, adjusted +65_625 then +21_875: the account paid 43_750 (35_000 at 2500 bp).
    expect((spend.data as { aiSpend: { rows: unknown[] } }).aiSpend.rows).toEqual([{ costMicroCents: '105000', correctionMicroCents: '-70000', chargedMicroCents: '43750' }]);
  });
});

describe('#5679 item 4: the correctUsageCosts description', () => {
  it('says which units cannot be corrected in plain words', () => {
    const doc = buildSchema(typeDefs as unknown as string, { assumeValid: true }).getMutationType()!.getFields().correctUsageCosts.description ?? '';
    expect(doc).toContain('Units with no recorded price row cannot be corrected.');
    expect(doc).not.toContain('Units recorded before price rows were recorded on units');
  });
});
