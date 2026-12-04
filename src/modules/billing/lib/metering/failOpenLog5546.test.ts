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
 *
 * Which branch each block exercises (#5575): the `#5546` block passes no `appRunId`, so every case there is the NO-RUN
 * branch (the unit and its debit in one transaction, no run cost). The `#5575` blocks add the #5216 retry arm (a real
 * P2003 on `app_run_id` from a run id that names no row, then a fault on the retry's create), the debit recovery whose
 * re-record fails, and the RUN-PRESENT branch (`appRunId` of a real run: the same transaction also increments
 * `app_runs.cost_micro_cents`) at each of its fault points. Their faults fire on one numbered call only, so a recovery
 * path that writes again is not masked by the same fault firing a second time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { Prisma, type PrismaClient } from '../../../../generated/prisma/index.js';
import { cleanDb, createPriceRowForTest } from '../../../../shared/test/helpers.js';
import { testRunAgentId } from '../../../platform/test/runAgent.js';
import { generateId } from '../../../../shared/lib/id.js';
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
    expect(r.lines).toEqual([['recordLlmUsage failed (usage kept, debit NOT recorded): PrismaClientKnownRequestError code=P2034', 'meta:', { m: 1 }, fault]]);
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

type Write = 'usage' | 'debit' | 'run';
const MODEL_OF: Record<Write, string> = { usage: 'usageEvent', debit: 'creditLedgerEntry', run: 'appRun' };
const METHOD_OF: Record<Write, string> = { usage: 'create', debit: 'create', run: 'updateMany' };

/**
 * #5575: the real client where each named write throws its own fault on the listed calls only (1 = its first call), counted
 * across the client and every transaction client. Every other call, before and after, is the real write. Each write gets
 * its own Error, so a case with two faults can tell which one reached the log.
 */
type FaultPlan = Partial<Record<Write, { at: number[]; fault: Error }>>;
function faultyAt(plan: FaultPlan): { client: PrismaClient; calls: Record<Write, number> } {
  const calls: Record<Write, number> = { usage: 0, debit: 0, run: 0 };
  const failing = (client: PrismaClient): PrismaClient => new Proxy(client, {
    get(target, prop, receiver) {
      const write = (Object.keys(MODEL_OF) as Write[]).find((w) => MODEL_OF[w] === prop);
      if (!write) return Reflect.get(target, prop, receiver);
      const model = (target as any)[prop];
      return new Proxy(model, {
        get(m, method, r) {
          if (method !== METHOD_OF[write]) return Reflect.get(m, method, r);
          return async (...args: unknown[]) => {
            calls[write] += 1;
            const p = plan[write];
            if (p?.at.includes(calls[write])) throw p.fault;
            return (m as any)[method](...args);
          };
        },
      });
    },
  }) as PrismaClient;
  const client = new Proxy(failing(db), {
    get(target, prop, receiver) {
      if (prop === '$transaction') {
        return (fn: (tx: PrismaClient) => Promise<unknown>, opts?: unknown) => (db.$transaction as any)((tx: PrismaClient) => fn(failing(tx)), opts);
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as PrismaClient;
  return { client, calls };
}

/** A real run of an App of the test organization, its cost started at 0 (so the increment is counted, not skipped as NULL). */
async function mkRun(): Promise<string> {
  const app = await db.app.create({ data: { name: 'Run app 5575', urn: `u5575.test:${generateId()}`, organizationId: orgId } });
  return (await db.appRun.create({ data: {
    id: generateId(), organizationId: orgId, appId: app.id, agentId: await testRunAgentId(db, orgId, app.id), triggerKind: 'MANUAL',
    entryNodeUrn: 'hrn:node:example.com:synthetic:entry', costMicroCents: 0n,
  } })).id;
}

async function runAt(plan: FaultPlan, appRunId?: string) {
  const { client, calls } = faultyAt(plan);
  const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  let returned: Awaited<ReturnType<typeof recordLlmUsage>>;
  let lines: unknown[][];
  let warnings: unknown[];
  try {
    returned = await recordLlmUsage(client, {
      type: 'app-run', provider: 'anthropic', model: MODEL, tokensIn: 1000, tokensOut: 500,
      billableAccount: { organizationId: orgId }, keyOwnerType: 'HADRON_SERVER', ...(appRunId ? { appRunId } : {}),
    });
    lines = spy.mock.calls.filter((c) => String(c[0]).startsWith('recordLlmUsage failed'));
    warnings = warn.mock.calls.map((c) => c[0]);
  } finally {
    spy.mockRestore();
    warn.mockRestore();
  }
  const units = await db.usageEvent.findMany({ where: { model: MODEL }, select: { appRunId: true, costMicroCents: true } });
  return { returned, lines, warnings, calls, units, ledgerRows: await db.creditLedgerEntry.count() };
}
const runCost = async (id: string) => (await db.appRun.findUniqueOrThrow({ where: { id }, select: { costMicroCents: true } })).costMicroCents;
const KEPT = 'recordLlmUsage failed (usage kept, debit NOT recorded):';
const LOST = 'recordLlmUsage failed (usage NOT recorded):';

describe('#5575 the #5216 retry arm and the debit recovery: a unit lost on the second write is logged as lost', () => {
  it('the run row is missing (a real P2003 on app_run_id) and the retry\'s create fails: "usage NOT recorded"', async () => {
    const fault = plainFault();
    const r = await runAt({ usage: { at: [2], fault } }, generateId());
    // The first create met the real foreign key (the retry arm ran: one run-missing warning), the second was the fault.
    expect(r.calls.usage).toBe(2);
    expect(r.warnings).toEqual(['metering.usage_run_missing']);
    expect([r.units, r.ledgerRows, r.returned]).toEqual([[], 0, null]);
    expect(r.lines).toEqual([[LOST, fault]]);
  });

  it('the debit fails, and the unit\'s re-record without the debit fails too: "usage NOT recorded", with the re-record\'s error', async () => {
    // Different messages, so toEqual (which compares an Error by its message) tells them apart.
    const debitFault = new Error('debit fault 5575');
    const usageFault = new Error('re-record fault 5575');
    const r = await runAt({ debit: { at: [1], fault: debitFault }, usage: { at: [2], fault: usageFault } });
    expect([r.calls.debit, r.calls.usage]).toEqual([1, 2]);
    expect([r.units, r.ledgerRows, r.returned]).toEqual([[], 0, null]);
    // The logged error is the re-record's, not the debit's that started the recovery.
    expect(r.lines).toEqual([[LOST, usageFault]]);
  });
});

describe('#5575 the run-present branch (the unit, the run cost and the debit in one transaction) at each fault point', () => {
  it('the debit fails: the unit is re-recorded with its run cost and without the debit, "usage kept, debit NOT recorded"', async () => {
    const runId = await mkRun();
    const fault = plainFault();
    const r = await runAt({ debit: { at: [1], fault } }, runId);
    // Both attempts incremented the run cost: the first inside the transaction the debit fault rolled back, the second in
    // the re-record.
    expect([r.calls.usage, r.calls.run, r.calls.debit]).toEqual([2, 2, 1]);
    expect(r.units).toHaveLength(1);
    expect(r.units[0].appRunId).toBe(runId);
    // The rolled-back first attempt left no increment; the re-record added the unit's cost once.
    expect(await runCost(runId)).toBe(r.units[0].costMicroCents);
    expect(r.units[0].costMicroCents! > 0n).toBe(true);
    expect([r.ledgerRows, r.returned]).toEqual([0, null]);
    expect(r.lines).toEqual([[KEPT, fault]]);
  });

  it('the usage write fails: nothing is written and the run cost is untouched, "usage NOT recorded"', async () => {
    const runId = await mkRun();
    const fault = plainFault();
    const r = await runAt({ usage: { at: [1], fault } }, runId);
    expect(r.calls.usage).toBe(1);
    expect([r.units, r.ledgerRows, r.returned]).toEqual([[], 0, null]);
    expect(await runCost(runId)).toBe(0n);
    expect(r.lines).toEqual([[LOST, fault]]);
  });

  it('the run cost increment fails: the transaction takes the unit with it, "usage NOT recorded"', async () => {
    const runId = await mkRun();
    const fault = plainFault();
    const r = await runAt({ run: { at: [1], fault } }, runId);
    expect([r.calls.usage, r.calls.run]).toEqual([1, 1]);
    expect([r.units, r.ledgerRows, r.returned]).toEqual([[], 0, null]);
    expect(await runCost(runId)).toBe(0n);
    expect(r.lines).toEqual([[LOST, fault]]);
  });
});
