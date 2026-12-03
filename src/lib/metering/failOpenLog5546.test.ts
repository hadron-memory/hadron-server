/**
 * hadron-server#5546: `recordLlmUsage`'s fail-open catch logged "usage NOT recorded" for every failure, including a
 * debit that failed AFTER the usage row was written (the #5522 test 6b interleave). The log now says which half
 * failed:
 *  - the usage write failed: `recordLlmUsage failed (usage NOT recorded): …` (unchanged text);
 *  - only the debit failed: `recordLlmUsage failed (usage kept, debit NOT recorded): …`.
 * Both arms (a Prisma known-request error with its code and meta, any other error) keep their redaction posture: the
 * same arguments as before, no amount and no owner id added. Behaviour is unchanged: the call still returns null.
 *
 * Faults are injected through a proxy over the real client: `usageEvent.create` for the usage write, `creditLedgerEntry.create`
 * for the debit, on the client and on every transaction client (#5675: both writes now run in one transaction).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../integrations/db/client.js';
import { Prisma, type PrismaClient } from '../../generated/prisma/index.js';
import { cleanDb, createPriceRowForTest } from '../../test/helpers.js';
import { generateId } from '../id.js';
import { clearPriceCache, recordLlmUsage } from './index.js';

const MODEL = 'claude-5546';
let orgId: string;

beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  vi.stubEnv('BILLING_DEBIT_ENABLED', 'true');
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'o5546', urn: `o5546-${generateId()}` } })).id;
  await createPriceRowForTest(db, { data: {
    id: generateId(), provider: 'anthropic', model: MODEL, tier: 1, inputMicroCentsPerMTok: 30_000_000n,
    outputMicroCentsPerMTok: 150_000_000n, markupBasisPoints: null, effectiveAt: new Date('2026-01-01T00:00:00Z'), createdBy: null,
  } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

const prismaFault = () => new Prisma.PrismaClientKnownRequestError('fault 5546', { code: 'P2034', clientVersion: 'test', meta: { m: 1 } });
const plainFault = () => new Error('fault 5546');

/**
 * The real client with one fault: on the usage write, or on the debit's ledger insert. #5675: the unit and its debit are one
 * transaction now, so each fault is placed on its own write wherever it runs (the client, or a transaction client the wrapped
 * `$transaction` hands out), not on `$transaction` itself, which now carries the usage write too. The assertions are unchanged.
 */
function faulty(where: 'usage' | 'debit', fault: Error): PrismaClient {
  const failing = (client: PrismaClient): PrismaClient => new Proxy(client, {
    get(target, prop, receiver) {
      const model = where === 'usage' ? 'usageEvent' : 'creditLedgerEntry';
      if (prop === model) {
        return new Proxy((target as any)[model], {
          get(m, method, r) { return method === 'create' ? async () => { throw fault; } : Reflect.get(m, method, r); },
        });
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PrismaClient;
  return new Proxy(failing(db), {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) => (db.$transaction as any)((tx: PrismaClient) => fn(failing(tx)), opts);
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PrismaClient;
}

async function run(where: 'usage' | 'debit', fault: Error) {
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const returned = await recordLlmUsage(faulty(where, fault), {
    type: 'app-run', provider: 'anthropic', model: MODEL, tokensIn: 1000, tokensOut: 500,
    billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER',
  });
  const lines = spy.mock.calls.filter((c) => String(c[0]).startsWith('recordLlmUsage failed'));
  spy.mockRestore();
  return { returned, lines, usageRows: await db.usageEvent.count({ where: { model: MODEL } }), ledgerRows: await db.creditLedgerEntry.count() };
}

describe('#5546 the fail-open log says which half failed', () => {
  it('#5246 does not treat a debit-stage P2003 as a missing usage parent', async () => {
    const fault = new Prisma.PrismaClientKnownRequestError('fault', {
      code: 'P2003', clientVersion: 'test', meta: { modelName: 'UsageEvent', constraint: 'usage_events_organization_id_fkey' },
    });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = await run('debit', fault);
    expect([r.usageRows, r.ledgerRows, r.returned]).toEqual([1, 0, null]);
    expect(warning.mock.calls.some((c) => c[0] === 'metering.usage_parent_missing')).toBe(false);
    const event = await db.usageEvent.findFirstOrThrow({ where: { model: MODEL } });
    expect(event.organizationId).toBe(orgId);
  });
  it('debit fails after the usage write (Prisma error): one "usage kept, debit NOT recorded" line with code and meta', async () => {
    const fault = prismaFault();
    const r = await run('debit', fault);
    expect([r.usageRows, r.ledgerRows, r.returned]).toEqual([1, 0, null]);
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toEqual(['recordLlmUsage failed (usage kept, debit NOT recorded): PrismaClientKnownRequestError code=P2034', 'meta:', { m: 1 }, fault]);
  });

  it('debit fails after the usage write (other error): one "usage kept, debit NOT recorded" line', async () => {
    const fault = plainFault();
    const r = await run('debit', fault);
    expect([r.usageRows, r.ledgerRows, r.returned]).toEqual([1, 0, null]);
    expect(r.lines).toEqual([['recordLlmUsage failed (usage kept, debit NOT recorded):', fault]]);
  });

  it('the usage write fails (Prisma error): the loss line is unchanged', async () => {
    const fault = prismaFault();
    const r = await run('usage', fault);
    expect([r.usageRows, r.ledgerRows, r.returned]).toEqual([0, 0, null]);
    expect(r.lines).toEqual([['recordLlmUsage failed (usage NOT recorded): PrismaClientKnownRequestError code=P2034', 'meta:', { m: 1 }, fault]]);
  });

  it('the usage write fails (other error): the loss line is unchanged', async () => {
    const fault = plainFault();
    const r = await run('usage', fault);
    expect([r.usageRows, r.ledgerRows, r.returned]).toEqual([0, 0, null]);
    expect(r.lines).toEqual([['recordLlmUsage failed (usage NOT recorded):', fault]]);
  });
});
