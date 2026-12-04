/**
 * #5817 (cor:agt:070:07): every call a HOST KEY makes is a use, "reads included, and calls the platform refuses", recorded
 * in a write of its own. This file inventories the callers of `mayReadAppTasks` (resolvers.agentTask.ts) and pins a record
 * per door. At main b24702d8 the callers are:
 *
 *   caller                                           door(s)                         recorded by
 *   appUpdateAccess.ts `mayReach`                    updateApp                       THIS ISSUE (`app_write`, refusals only)
 *   resolvers.instruction.ts `readActInstruction`    every instructed-act door       unreachable for a key: requireInstructedAct
 *                                                                                     refuses `ctx.appKeyId` before it reads the
 *                                                                                     instruction (pinned below)
 *   resolvers.agentTaskMatching.ts `projectTeamRoster` teamRoster                    #5810 (control below)
 *   resolvers.teamMetrics.ts                         teamMetrics                     #5810 (control below)
 *   resolvers.query.org.ts `taskReadGate` closure    globalSearch                    #5810 (the closure answers false for a key
 *                                                                                     before calling; control below)
 *   lib/tickers/dueWakes.ts                          dueWakes                        #5799 (pinned in lib/tickers/hostKeyWakeUse5799.test.ts)
 *
 * `updateApp` admits no key: `mayManage` (requireOwnerOrOrgRole) needs a user, so a key is only ever refused, FORBIDDEN where
 * it reaches the App (its own App, through `keyMayReadApp`) and the not-found answer elsewhere. A refused App write is not a
 * task write, so it is recorded as `app_write` with the door's own code and no count (the issue's label).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { requireInstructedAct } from '../../../../platform/lib/auth/instructedAct.js';
import { AppNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { recordedKeyCall } from '../../../lib/hostOperations/hostKey.js';
import { GraphQLError } from 'graphql';
import { formatGraphQLError } from '../../../../../composition/api/graphql/formatError.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let otherApp: { id: string; urn: string };
let manager: { id: string };
let hostKey: { id: string };
let plainKey: { id: string };

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }, extra: Partial<Context> = {}): Context => ({ db, appId: app.id, appKeyId: k.id, organizationId: org.id, roles: [], ...extra }) as Context;
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });
const shape = async (keyId: string) => (await uses(keyId)).map((r) => [r.action, r.count, r.refusedCode]);
/** The code the CLIENT sees: a GraphQLError's own, or, for a not-found class, the code formatError maps it to (#1174). */
/** The code the client sees: the thrown error as Apollo hands it to server.ts's formatGraphQLError (blind P3 at 9a6c581c). */
const clientCodeOf = (e: unknown): string => {
  const error = e instanceof GraphQLError ? e : new GraphQLError((e as Error).message, { originalError: e as Error });
  const formatted = { message: error.message, extensions: { code: String(error.extensions?.code ?? 'INTERNAL_SERVER_ERROR') } };
  return String(formatGraphQLError(formatted, error).extensions?.code);
};
const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'ADMITTED'; } catch (e) { return clientCodeOf(e); }
};
const appRow = (id: string) => db.app.findUniqueOrThrow({ where: { id }, select: { name: true, description: true, updatedAt: true } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Inv', urn: `inv5817-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 92 * 1_000_000 + n, githubUsername: `inv5817-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true, urn: true } });
  hostKey = await mkKey(app.id, 'orca1');
  plainKey = await mkKey(app.id, 'plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager.id, roles: ['READER'] } as Context);
  await db.hostKeyUse.deleteMany({});
});

const update = (ref: string, c: Context) => M.updateApp({}, { ref, description: 'changed by a key' }, c);

describe('#5817 updateApp (appUpdateAccess.ts mayReach -> mayReadAppTasks): a host key is refused, and the refusal is one app_write use', () => {
  const CASES: Array<[string, () => string, Partial<Context>, string]> = [
    // The key reaches its own App (keyMayReadApp), and mayManage then refuses it: FORBIDDEN, never admitted.
    ['its own App', () => app.id, {}, 'FORBIDDEN'],
    ['its own App by URN', () => app.urn, {}, 'FORBIDDEN'],
    // Another App, and an App that does not exist, answer the same not-found (the key learns nothing).
    ['another App', () => otherApp.id, {}, 'APP_NOT_FOUND'],
    ['an App that does not exist', () => generateId(), {}, 'APP_NOT_FOUND'],
    // A key never reads through a session (keyMayReadApp): that refusal is its own code.
    ['its own App with a session', () => app.id, { sessionId: 's-5817' }, 'APP_KEY_SESSION_BOUND'],
  ];
  for (const [name, ref, extra, code] of CASES) {
    it(`${name}: ${code}, one app_write row with that code and no count, and the App is unchanged`, async () => {
      const before = await appRow(app.id);
      const outcome = await codeOf(update(ref(), keyCtx(hostKey, extra)));
      expect(outcome).toBe(code);
      expect(await shape(hostKey.id)).toEqual([['app_write', null, code]]);
      expect(await appRow(app.id)).toEqual(before);
    });
  }

  it('the row is the calling key\'s, under its host and its own App, even when the ref named another App', async () => {
    await codeOf(update(otherApp.id, keyCtx(hostKey)));
    const rows = await uses(hostKey.id);
    expect(rows.map((r) => [r.appKeyId, r.appId, r.hostId, r.operationId])).toEqual([[hostKey.id, app.id, 'orca1', null]]);
  });

  it('a key whose host:operate was revoked is still a host key for the record (its last host)', async () => {
    await M.revokeAppKeyScope({}, { id: hostKey.id, scope: 'host:operate' }, { db, userId: manager.id, roles: ['READER'] } as Context);
    await db.hostKeyUse.deleteMany({});
    // The refusal is stated here, not taken from the call (blind P3 at 9a6c581c).
    expect(await codeOf(update(app.id, keyCtx(hostKey)))).toBe('FORBIDDEN');
    expect((await uses(hostKey.id)).map((r) => [r.action, r.hostId, r.refusedCode])).toEqual([['app_write', 'orca1', 'FORBIDDEN']]);
  });

  it('a revoked key is refused not-found, and recorded', async () => {
    await db.appKey.update({ where: { id: hostKey.id }, data: { revokedAt: new Date() } });
    expect(await codeOf(update(app.id, keyCtx(hostKey)))).toBe('APP_NOT_FOUND');
    expect(await shape(hostKey.id)).toEqual([['app_write', null, 'APP_NOT_FOUND']]);
  });

  it('a key that never held host:operate records nothing (not a host key), and is refused the same way', async () => {
    expect(await codeOf(update(app.id, keyCtx(plainKey)))).toBe('FORBIDDEN');
    expect(await codeOf(update(otherApp.id, keyCtx(plainKey)))).toBe('APP_NOT_FOUND');
    expect(await uses(plainKey.id)).toEqual([]);
  });

  it('a person (the manager) is admitted and records nothing (only a key\'s call is a host-key use)', async () => {
    await update(app.id, { db, userId: manager.id, roles: ['READER'] } as Context);
    expect((await appRow(app.id)).description).toBe('changed by a key');
    expect(await db.hostKeyUse.count()).toBe(0);
  });

  it('a call that fails part-way through the gate (no code of its own) still leaves one row, INTERNAL_SERVER_ERROR, and the error is rethrown unchanged', async () => {
    const boom = new Error('organization lookup went away');
    // The gate reads the organization (keyMayReadApp); the record reads the key's scope and writes host_key_uses, so the
    // record is unaffected by this fault.
    const failing = new Proxy(db, {
      get(target, prop, recv) {
        if (prop === 'organization') return new Proxy(target.organization, { get: (o, p, r) => (p === 'findFirst' ? () => Promise.reject(boom) : Reflect.get(o, p, r)) });
        return Reflect.get(target, prop, recv);
      },
    });
    await expect(update(app.id, keyCtx(hostKey, { db: failing as typeof db }))).rejects.toBe(boom);
    expect(await shape(hostKey.id)).toEqual([['app_write', null, 'INTERNAL_SERVER_ERROR']]);
  });
});

describe('#5817 the record carries the code the client sees, for a not-found class too (recordedKeyCall)', () => {
  it('an AppNotFoundError (no extensions; formatError maps it to APP_NOT_FOUND) is recorded as APP_NOT_FOUND, not INTERNAL_SERVER_ERROR, and rethrown unchanged', async () => {
    const miss = new AppNotFoundError('nope');
    await expect(recordedKeyCall(db, { appKeyId: hostKey.id, appId: app.id }, 'app_write', () => Promise.reject(miss), null)).rejects.toBe(miss);
    expect(clientCodeOf(miss)).toBe('APP_NOT_FOUND');
    expect(await shape(hostKey.id)).toEqual([['app_write', null, clientCodeOf(miss)]]);
  });
});

describe('#5817 readActInstruction (resolvers.instruction.ts): a key never reaches it, so it needs no record of its own', () => {
  it('requireInstructedAct refuses an App key before it reads the instruction or asks the holder predicate', async () => {
    const readReference = vi.fn(async () => true);
    const allowsHolder = vi.fn(async () => true);
    const refusal = new Error('refused');
    await expect(requireInstructedAct(keyCtx(hostKey), app.id, { kind: 'TASK', ref: 'hrn:agenttask:x' }, allowsHolder, readReference, () => refusal)).rejects.toBe(refusal);
    expect(readReference).not.toHaveBeenCalled();
    expect(allowsHolder).not.toHaveBeenCalled();
  });

  it('a key that also carries a user (not a pure key caller) is still refused before the instruction is read', async () => {
    const readReference = vi.fn(async () => true);
    await expect(requireInstructedAct(keyCtx(hostKey, { userId: manager.id }), app.id, { kind: 'TASK', ref: 'hrn:agenttask:x' }, async () => true, readReference, () => new Error('refused'))).rejects.toThrow('refused');
    expect(readReference).not.toHaveBeenCalled();
  });
});

/** The callers another issue already records: a host key's call there is still exactly ONE row (no double count). */
describe('#5817 control: the mayReadAppTasks callers #5810 records stay one row per call', () => {
  it('teamRoster (agentTaskMatching.ts projectTeamRoster)', async () => {
    const code = await codeOf(Q.teamRoster({}, { appRef: app.id }, keyCtx(hostKey)));
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['read', code === 'ADMITTED' ? null : code]]);
  });
  it('teamMetrics (teamMetrics.ts)', async () => {
    const code = await codeOf(Q.teamMetrics({}, { appRef: app.id }, keyCtx(hostKey)));
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['read', code === 'ADMITTED' ? null : code]]);
  });
  it('globalSearch (query.org.ts taskReadGate closure)', async () => {
    await Q.globalSearch({}, { query: 'T', entityTypes: ['agentTask'], orgRef: org.id }, keyCtx(hostKey));
    expect((await uses(hostKey.id)).map((r) => r.action)).toEqual(['read']);
  });
});

describe('#5817 the CHECK: app_write is only ever a refusal', () => {
  const row = (extra: Record<string, unknown>) => ({ id: generateId(), appKeyId: hostKey.id, appId: app.id, hostId: 'orca1', action: 'app_write', ...extra });
  it('a refused app_write row is accepted', async () => {
    await expect(db.hostKeyUse.create({ data: row({ refusedCode: 'FORBIDDEN' }) })).resolves.toBeTruthy();
  });
  it('an app_write row with no refused_code is rejected', async () => {
    await expect(db.hostKeyUse.create({ data: row({}) })).rejects.toThrow(/chk_host_key_uses_shape/);
  });
  it('a refused app_write row carrying a count is rejected', async () => {
    await expect(db.hostKeyUse.create({ data: row({ refusedCode: 'FORBIDDEN', count: 0 }) })).rejects.toThrow(/chk_host_key_uses_shape/);
  });
});
