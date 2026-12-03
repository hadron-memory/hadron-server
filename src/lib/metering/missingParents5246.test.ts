/** #5246: a unit outlives each nullable parent that disappears before its insert. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../integrations/db/client.js';
import { cleanDb, createPriceRowForTest } from '../../test/helpers.js';
import { generateId } from '../id.js';
import { clearPriceCache, recordLlmUsage } from './index.js';

const base = { type: 'app-run', provider: 'anthropic', model: 'missing-parent-5246', tokensIn: 1000, tokensOut: 500, keyOwnerType: 'HADRON_SERVER' as const };
let orgId: string;
let userId: string;
let appId: string;
let sessionId: string;
let nodeId: string;
let appKeyId: string;

beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
  orgId = (await db.organization.create({ data: { id: generateId(), name: '5246 org', urn: `p5246-${generateId()}` } })).id;
  userId = (await db.user.create({ data: { id: generateId(), githubId: 52461, githubUsername: 'p5246-user' } })).id;
  appId = (await db.app.create({ data: { id: generateId(), name: '5246 app', urn: `p5246:${generateId()}`, organizationId: orgId } })).id;
  sessionId = (await db.session.create({ data: { id: generateId() } })).id;
  const memory = await db.memory.create({ data: { id: generateId(), name: '5246 memory', urn: `p5246:${generateId()}`, class: 'knowledge', organizationId: orgId } });
  nodeId = (await db.node.create({ data: { id: generateId(), name: 'node', loc: 'node', memoryId: memory.id, tags: [] } })).id;
  appKeyId = (await db.appKey.create({ data: { id: generateId(), appId, keyHash: generateId(), keyPreview: '5246' } })).id;
  await createPriceRowForTest(db, { data: { id: generateId(), provider: base.provider, model: base.model, tier: 1, inputMicroCentsPerMTok: 30_000_000n, outputMicroCentsPerMTok: 150_000_000n, effectiveAt: new Date('2026-01-01'), markupBasisPoints: 2500 } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const params = () => ({ ...base, appId, sessionId, userId, nodeId, appKeyId, billableAccount: { organizationId: orgId } });
const expectUnit = async (result: Awaited<ReturnType<typeof recordLlmUsage>>) => {
  expect(result).not.toBeNull();
  expect(result).toMatchObject({ tokensIn: 1000, tokensOut: 500, costMicroCents: 105_000n });
  expect(await db.usageEvent.count({ where: { id: result!.id } })).toBe(1);
};

describe('#5246 deleted nullable parent', () => {
  for (const [label, remove, field] of [
    ['app', () => db.app.delete({ where: { id: appId } }), 'appId'],
    ['session', () => db.session.delete({ where: { id: sessionId } }), 'sessionId'],
    ['user', () => db.user.delete({ where: { id: userId } }), 'userId'],
    ['node', () => db.node.delete({ where: { id: nodeId } }), 'nodeId'],
    ['app key', () => db.appKey.delete({ where: { id: appKeyId } }), 'appKeyId'],
  ] as const) {
    it(`records a unit after the ${label} is hard-deleted`, async () => {
      // App deletion cascades its key; this pin isolates the App FK.
      const p = { ...params(), appKeyId: field === 'appId' ? null : appKeyId };
      // The key was not previously an input to this writer: prove the same call shape
      // records it while it exists before checking its deletion fallback.
      if (field === 'appKeyId') {
        const live = await recordLlmUsage(db, p);
        expect(live?.appKeyId).toBe(appKeyId);
      }
      await remove();
      const event = await recordLlmUsage(db, p);
      await expectUnit(event);
      expect(event![field]).toBeNull();
      for (const key of ['appId', 'sessionId', 'userId', 'nodeId', 'appKeyId'] as const) if (key !== field) expect(event![key]).toBe(p[key]);
      expect(event!.organizationId).toBe(orgId);
    });
  }
  it('keeps spend but records no markup or debit when the organization is gone', async () => {
    const p = { ...base, billableAccount: { organizationId: orgId } };
    await db.organization.delete({ where: { id: orgId } });
    const event = await recordLlmUsage(db, p);
    await expectUnit(event);
    expect(event).toMatchObject({ organizationId: null, billableUserId: null, markupBasisPoints: null });
    expect(await db.creditLedgerEntry.count({ where: { sourceId: event!.id } })).toBe(0);
  });
  it('keeps spend but records no markup or debit when the billable person is gone', async () => {
    const p = { ...base, billableAccount: { userId } };
    await db.user.delete({ where: { id: userId } });
    const event = await recordLlmUsage(db, p);
    await expectUnit(event);
    expect(event).toMatchObject({ organizationId: null, billableUserId: null, markupBasisPoints: null });
    expect(await db.creditLedgerEntry.count({ where: { sourceId: event!.id } })).toBe(0);
  });
  it('survives two missing parents with a bounded retry', async () => {
    const p = { ...base, appId, userId, billableAccount: { organizationId: orgId } };
    await db.app.delete({ where: { id: appId } });
    await db.user.delete({ where: { id: userId } });
    const transaction = vi.spyOn(db, '$transaction');
    const event = await recordLlmUsage(db, p);
    await expectUnit(event);
    expect(event).toMatchObject({ appId: null, userId: null, organizationId: orgId });
    expect(transaction).toHaveBeenCalledTimes(3);
  });
  it('keeps all present keys and inserts once', async () => {
    const transaction = vi.spyOn(db, '$transaction');
    const event = await recordLlmUsage(db, params());
    await expectUnit(event);
    expect(event).toMatchObject({ appId, sessionId, userId, nodeId, appKeyId, organizationId: orgId, markupBasisPoints: 2500 });
    expect(transaction).toHaveBeenCalledTimes(1);
  });
  it('does not retry unrelated failures', async () => {
    const create = vi.spyOn(db.usageEvent, 'create').mockRejectedValue(new Error('unrelated'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = await recordLlmUsage(db, { ...base, keyOwnerType: null, billableAccount: null });
    expect(event).toBeNull();
    expect(create).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalled();
  });
});
