/**
 * #5810 (cor:agt:070:07; builds #5803's inventory, whose probes below were red on main): every call a HOST KEY makes is a
 * use, "reads included, and calls the platform refuses", recorded in a write of its own. Each probe is ONE door:
 *   - ADMITTED: with the host key and the key's own App; exactly one new `host_key_uses` row, action `read`, `count` the rows.
 *   - REFUSED:  with the host key and ANOTHER App's ref (the one APP_NOT_FOUND refusal every gate shares); exactly one new row
 *               carrying that `refusedCode`.
 *   - refused WRITES (createAgentTask, a task mutation, linkDefectToPullRequest) leave one `task_write` row, never a `read`.
 * The rows are read after the call returns, from a connection outside any transaction of the call (each door's expected outcome is written down below).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { composeAppEventUrn } from '../../../../platform/lib/entityRef/appEventRef.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { countListOrOne, recordedKeyCall } from '../../../lib/hostOperations/hostKey.js';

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
const keyCtx = (k: { id: string }): Context => ({ db, appId: app.id, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Inv', urn: `inv5803-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 91 * 1_000_000 + n, githubUsername: `inv-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  otherApp = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true, urn: true } });
  hostKey = await mkKey(app.id, 'orca1');
  plainKey = await mkKey(app.id, 'plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager.id, roles: ['READER'] } as Context);
});

type Door = { name: string; at: string; expect?: string; call: (ref: string, c: Context) => Promise<unknown> };

/**
 * Every door of the issue's first scope bullet: the callers of `withReadableApp` (and of its roster sibling
 * `withRosterAppRead`) outside the doors that already record. `at` is the resolver file and line at server b19bcdb061.
 */
const DOORS: Door[] = [
  { name: 'agentTasks', at: 'resolvers.agentTask.ts:3184', call: (r, c) => Q.agentTasks({}, { appRef: r }, c) },
  { name: 'agentTasksPage', at: 'resolvers.agentTask.ts:3207', call: (r, c) => Q.agentTasksPage({}, { appRef: r }, c) },
  { name: 'agentTeamEvents', at: 'resolvers.agentTask.ts:3248', call: (r, c) => Q.agentTeamEvents({}, { appRef: r }, c) },
  { name: 'agentTeamEventsPage', at: 'resolvers.agentTask.ts:3261', call: (r, c) => Q.agentTeamEventsPage({}, { appRef: r }, c) },
  { name: 'agentTaskExternalIdChanges', at: 'resolvers.agentTask.ts:3301', call: (r, c) => Q.agentTaskExternalIdChanges({}, { appRef: r }, c) },
  { name: 'teamAvailability', at: 'resolvers.agentTaskAlarms.ts:717', call: (r, c) => Q.teamAvailability({}, { appRef: r }, c) },
  { name: 'teamRoster', at: 'resolvers.agentTaskMatching.ts:102 (withRosterAppRead)', expect: 'APP_NOT_FOUND', call: (r, c) => Q.teamRoster({}, { appRef: r }, c) },
  { name: 'saturationAlarmWakeRoles', at: 'resolvers.agentTaskAlarms.ts:686 (withRosterAppRead)', expect: 'APP_NOT_FOUND', call: (r, c) => Q.saturationAlarmWakeRoles({}, { appRef: r }, c) },
  { name: 'externalTasksReport', at: 'resolvers.agentTaskAlarms.ts:693 (withRosterAppRead)', expect: 'APP_NOT_FOUND', call: (r, c) => Q.externalTasksReport({}, { appRef: r }, c) },
  { name: 'appRoleLists', at: 'resolvers.agentTaskAlarms.ts:700 (withRosterAppRead)', expect: 'APP_NOT_FOUND', call: (r, c) => Q.appRoleLists({}, { appRef: r }, c) },
  // #5045: teamHealth admits the App's own key (its key arm reads through withReadableApp), so its answer is ADMITTED.
  { name: 'teamHealth', at: 'resolvers.agentTaskAlarms.ts:749 (key arm: withReadableApp, #5045)', expect: 'ADMITTED', call: (r, c) => Q.teamHealth({}, { appRef: r }, c) },
  { name: 'teamMetrics', at: 'resolvers.teamMetrics.ts:32 (withRosterAppRead)', expect: 'APP_NOT_FOUND', call: (r, c) => Q.teamMetrics({}, { appRef: r }, c) },
  { name: 'teamUtilization', at: 'resolvers.utilization.ts:23 (withRosterAppRead)', expect: 'APP_NOT_FOUND', call: (r, c) => Q.teamUtilization({}, { appRef: r }, c) },
  { name: 'accountUsageAccounts', at: 'resolvers.accountUsage.ts:85', call: (r, c) => Q.accountUsageAccounts({}, { appRef: r }, c) },
  { name: 'accountUsageProjection', at: 'resolvers.accountUsage.ts:92', call: (r, c) => Q.accountUsageProjection({}, { appRef: r, account: 'a' }, c) },
  { name: 'reviewQualityReport', at: 'resolvers.reviewQuality.ts:110', call: (r, c) => Q.reviewQualityReport({}, { appRef: r, month: '2026-11' }, c) },
];

/** What a door did with the host key (admitted, or the refusal code), by door, for the inventory comment. */
const OUTCOME = new Map<string, string>();
async function outcomeOf(p: Promise<unknown>): Promise<string> {
  try { await p; return 'ADMITTED'; } catch (e) { return String((e as { extensions?: { code?: string } }).extensions?.code ?? 'ERROR'); }
}
afterAll(() => { console.log(`#5803 outcomes (host key, own App):\n${[...OUTCOME].map(([k, v]) => `  ${k}: ${v}`).join('\n')}`); });

describe('#5803 a host key calling a door on its own App leaves exactly one HostKeyUse, admitted or refused (cor:agt:070:07)', () => {
  for (const d of DOORS) {
    it(`${d.name} (${d.at})`, async () => {
      const outcome = await outcomeOf(d.call(app.id, keyCtx(hostKey)));
      OUTCOME.set(d.name, outcome);
      // The expected outcome is written down per door: a door that changes its answer fails here, not silently.
      const expected = d.expect ?? 'ADMITTED';
      expect(outcome).toBe(expected);
      const rows = await uses(hostKey.id);
      expect(rows.map((r) => [r.action, r.refusedCode])).toEqual([['read', expected === 'ADMITTED' ? null : expected]]);
    });
  }

  it('resolveUrn hrn:appevent (the appevent kind, proj/api/graphql/schema/resolvers.urnKinds.ts)', async () => {
    const outcome = await outcomeOf(Q.resolveUrn({}, { urn: composeAppEventUrn(app.urn, generateId()) }, keyCtx(hostKey)));
    OUTCOME.set('resolveUrn appevent', outcome);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode]), `outcome ${outcome}`).toEqual([['read', null]]);
  });
});

describe('#5803 refused reads by a host key leave a HostKeyUse carrying the code', () => {
  for (const d of DOORS) {
    it(`${d.name} (${d.at})`, async () => {
      await expect(d.call(otherApp.id, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
      const rows = await uses(hostKey.id);
      expect(rows.map((r) => [r.action, r.refusedCode])).toEqual([['read', 'APP_NOT_FOUND']]);
    });
  }

  it('resolveUrn hrn:appevent answers null for another App; the use is still a use (the appevent kind, proj/api/graphql/schema/resolvers.urnKinds.ts)', async () => {
    await Q.resolveUrn({}, { urn: composeAppEventUrn(otherApp.urn, generateId()) }, keyCtx(hostKey));
    expect((await uses(hostKey.id)).length).toBe(1);
  });
});

describe('#5803 control: doors that already record, and a key that never held host:operate records nothing', () => {
  it('hostSetup-family read (teamHostRegistrations / hostRegistrations) records, so the fixture can see a record', async () => {
    await Q.hostRegistrations({}, { appRef: app.id }, keyCtx(hostKey));
    expect((await uses(hostKey.id)).map((r) => r.action)).toEqual(['read']);
  });

  it('a key that never held host:operate records nothing on any probed door (not a host key, cor:agt:070:07 Built line)', async () => {
    for (const d of DOORS) await outcomeOf(d.call(app.id, keyCtx(plainKey)));
    expect(await uses(plainKey.id)).toEqual([]);
  });
});

/**
 * The refusal doors of the issue's second bullet, plus the task write doors a host key also reaches. A host key holds no
 * actor (resolveTaskActor needs a user), so each of these is a call the platform refuses or answers as absent. Each probe
 * expects the use record cor:agt:070:07 requires; a null answer (no refusal code) is named in the inventory, not asserted.
 */
describe('#5803 refusal doors: a host key whose call is refused or answered as absent leaves a HostKeyUse', () => {
  let taskId: string;
  beforeEach(async () => {
    const made = await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', closeSessionWhenDone: false } }, { db, userId: manager.id, roles: ['READER'] } as Context);
    taskId = made.id ?? made.task?.id;
    await db.hostKeyUse.deleteMany({});
  });
  const WRITES: Array<[string, string, (c: Context) => Promise<unknown>]> = [
    ['createAgentTask', 'resolvers.agentTask.ts:2146', (c) => M.createAgentTask({}, { input: { appRef: app.id, title: 'X', closeSessionWhenDone: false } }, c)],
    ['updateAgentTask', 'resolvers.agentTask.ts:2027', (c) => M.updateAgentTask({}, { taskRef: taskId, input: { title: 'Y' } }, c)],
    ['setAgentTaskPriority', 'resolvers.agentTask.ts:2110', (c) => M.setAgentTaskPriority({}, { taskRef: taskId, priority: 2 }, c)],
    ['linkDefectToPullRequest', 'resolvers.prProtocol.ts:294', (c) => M.linkDefectToPullRequest({}, { defectRef: 'https://github.com/hadron-memory/hadron-server/issues/1', prTaskRef: taskId }, c)],
  ];
  for (const [name, at, call] of WRITES) {
    it(`${name} (${at})`, async () => {
      const outcome = await outcomeOf(call(keyCtx(hostKey)));
      OUTCOME.set(`WRITE ${name}`, outcome);
      const rows = await uses(hostKey.id);
      expect(rows.length, `outcome ${outcome}`).toBe(1);
      // A refused WRITE is never recorded as a read (cor:agt:070:07, #5810): its own action, the door's own code, no count.
      expect(rows[0]).toMatchObject({ action: 'task_write', refusedCode: outcome, count: null });
      expect(outcome).not.toBe('ADMITTED');
      await expect(db.agentTask.findUniqueOrThrow({ where: { id: taskId }, select: { title: true } })).resolves.toEqual({ title: 'T' });
    });
  }
  const GRANTS: Array<[string, string, (c: Context) => Promise<unknown>]> = [
    ['grant(ref:)', 'resolvers.grant.ts:58 (resolveGrantReader null -> null)', (c) => Q.grant({}, { ref: generateId() }, c)],
    ['grants', 'resolvers.grant.ts:80 (resolveGrantReader null -> empty page)', (c) => Q.grants({}, {}, c)],
    ['myGrants', 'resolvers.grant.ts:85 (resolveGrantPerson null -> empty page)', (c) => Q.myGrants({}, {}, c)],
  ];
  for (const [name, at, call] of GRANTS) {
    it(`${name} (${at})`, async () => {
      const outcome = await outcomeOf(call(keyCtx(hostKey)));
      OUTCOME.set(`GRANT ${name}`, outcome);
      const rows = await uses(hostKey.id);
      expect(rows.map((r) => [r.action, r.count, r.refusedCode]), `outcome ${outcome}`).toEqual([['read', 0, null]]);
    });
  }
});

describe('#5803 a key whose host:operate was revoked is still a host key for the record (cor:agt:070:07, hostOfKeyForRecord)', () => {
  it('agentTasks by a formerly scoped key leaves a HostKeyUse under its last host', async () => {
    await M.revokeAppKeyScope({}, { id: hostKey.id, scope: 'host:operate' }, { db, userId: manager.id, roles: ['READER'] } as Context);
    await db.hostKeyUse.deleteMany({});
    const outcome = await outcomeOf(Q.agentTasks({}, { appRef: app.id }, keyCtx(hostKey)));
    OUTCOME.set('formerly scoped agentTasks', outcome);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.hostId, r.refusedCode]), `outcome ${outcome}`).toEqual([['read', 'orca1', outcome === 'ADMITTED' ? null : outcome]]);
  });
});

/** `withReadableTask`, the task-level sibling of `withReadableApp` (same key arm, `inKeyReadTx`): found while inventorying, outside the issue's list. */
describe('#5803 (found, outside the listed scope) task-level reads by a host key', () => {
  let taskId: string;
  beforeEach(async () => {
    const made = await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', closeSessionWhenDone: false } }, { db, userId: manager.id, roles: ['READER'] } as Context);
    taskId = made.id ?? made.task?.id;
    await db.hostKeyUse.deleteMany({});
  });
  const READS: Array<[string, string, (c: Context) => Promise<unknown>]> = [
    ['agentTask(ref:)', 'resolvers.agentTask.ts:3179', (c) => Q.agentTask({}, { ref: taskId }, c)],
    ['agentTaskTree', 'resolvers.agentTask.ts:3220', (c) => Q.agentTaskTree({}, { root: taskId }, c)],
    ['pullRequestReadiness', 'resolvers.prProtocol.ts:227', (c) => Q.pullRequestReadiness({}, { taskRef: taskId, head: 'a'.repeat(40) }, c)],
  ];
  for (const [name, at, call] of READS) {
    it(`${name} (${at})`, async () => {
      const outcome = await outcomeOf(call(keyCtx(hostKey)));
      OUTCOME.set(`TASKREAD ${name}`, outcome);
      expect((await uses(hostKey.id)).length, `outcome ${outcome}`).toBe(1);
    });
  }
});

/** Seat finding F1 (Andi, #5803): `globalSearch` is a door a host key reaches (resolvers.query.org.ts:394-480); a key gets no org read and its task hits are dropped. */
describe('#5803 globalSearch by a host key (resolvers.query.org.ts, taskReadGate/taskAppScope key arms)', () => {
  const search = (c: Context, extra: Record<string, unknown> = {}) =>
    Q.globalSearch({}, { query: 'T', entityTypes: ['agentTask'], ...extra }, c);
  it('on the key\'s own organization leaves a HostKeyUse', async () => {
    const outcome = await outcomeOf(search(keyCtx(hostKey), { orgRef: org.id }));
    OUTCOME.set('globalSearch own org', outcome);
    expect((await uses(hostKey.id)).length, `outcome ${outcome}`).toBe(1);
  });
  it('with no organization leaves a HostKeyUse', async () => {
    const outcome = await outcomeOf(search(keyCtx(hostKey)));
    OUTCOME.set('globalSearch no org', outcome);
    expect((await uses(hostKey.id)).length, `outcome ${outcome}`).toBe(1);
  });
  it('on another organization (the early empty return) leaves a HostKeyUse', async () => {
    const other = await db.organization.create({ data: { name: 'Elsewhere', urn: `else5803-${Math.floor(Math.random() * 1e6)}.example` }, select: { id: true } });
    const outcome = await outcomeOf(search(keyCtx(hostKey), { orgRef: other.id }));
    OUTCOME.set('globalSearch other org', outcome);
    expect((await uses(hostKey.id)).length, `outcome ${outcome}`).toBe(1);
  });
});

describe('#5810 globalSearch records the number of hits it returned (0 for an empty search)', () => {
  it('an empty search is a use of count 0', async () => {
    const out = await Q.globalSearch({}, { query: 'zzz-no-such-task', entityTypes: ['agentTask'], orgRef: org.id }, keyCtx(hostKey));
    expect(out.hits).toHaveLength(0);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode])).toEqual([['read', 0, null]]);
  });
  it('another organization (the early empty return) is a use of count 0', async () => {
    const other = await db.organization.create({ data: { name: 'Elsewhere2', urn: `else5810-${Math.floor(Math.random() * 1e6)}.example` }, select: { id: true } });
    await Q.globalSearch({}, { query: 'T', entityTypes: ['agentTask'], orgRef: other.id }, keyCtx(hostKey));
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count])).toEqual([['read', 0]]);
  });
  // #5988: the old pin here checked the removed property-name inference on a hand-made `{ hits }` object. A host key's
  // task hits are dropped (#5803 F1), so through the door the key is served 0 hits even where tasks match: the door's
  // own counter (`hits.length`) records the 0 it served, not 1 for the envelope.
  it('matching tasks the key may not see: the 0 hits served are recorded as 0 (#5988: globalSearch\'s own counter counts hits)', async () => {
    for (const title of ['Tidewater alpha', 'Tidewater beta', 'Tidewater gamma']) {
      await M.createAgentTask({}, { input: { appRef: app.id, title, closeSessionWhenDone: false } }, { db, userId: manager.id, roles: ['READER'] } as Context);
    }
    await db.hostKeyUse.deleteMany({});
    const out = await Q.globalSearch({}, { query: 'Tidewater', entityTypes: ['agentTask'], orgRef: org.id }, keyCtx(hostKey));
    expect(await Q.globalSearch({}, { query: 'Tidewater', entityTypes: ['agentTask'], orgRef: org.id }, { db, userId: manager.id, roles: ['READER'] } as Context))
      .toMatchObject({ hits: expect.arrayContaining([expect.anything()]) });
    expect(out.hits.length).toBe(0);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode])).toEqual([['read', 0, null]]);
  });
});

describe('#5810 counts: a list is its length, one object is 1, an empty or absent answer is 0', () => {
  let taskId: string;
  beforeEach(async () => {
    const mk = (title: string) => M.createAgentTask({}, { input: { appRef: app.id, title, closeSessionWhenDone: false } }, { db, userId: manager.id, roles: ['READER'] } as Context);
    taskId = (await mk('one')).id;
    await mk('two');
    await db.hostKeyUse.deleteMany({});
  });
  it('agentTasks records the number of tasks it returned', async () => {
    const out = (await Q.agentTasks({}, { appRef: app.id }, keyCtx(hostKey))) as unknown[];
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode])).toEqual([['read', out.length, null]]);
    expect(out.length).toBeGreaterThanOrEqual(2);
  });
  it('agentTask(ref:) records 1 for the task it returned', async () => {
    expect(await Q.agentTask({}, { ref: taskId }, keyCtx(hostKey))).toBeTruthy();
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count])).toEqual([['read', 1]]);
  });
  it('agentTask(ref:) for a task that does not exist is a use of count 0', async () => {
    expect(await Q.agentTask({}, { ref: generateId() }, keyCtx(hostKey))).toBeNull();
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode])).toEqual([['read', 0, null]]);
  });
});

describe('#5810 ONE row per call: the doors that already record for themselves are not recorded a second time', () => {
  it('hostRegistrations (admitted)', async () => {
    await Q.hostRegistrations({}, { appRef: app.id }, keyCtx(hostKey));
    expect((await uses(hostKey.id)).map((r) => r.action)).toEqual(['read']);
  });
  it('hostRegistrationsPage (admitted)', async () => {
    await Q.hostRegistrationsPage({}, { appRef: app.id }, keyCtx(hostKey));
    expect((await uses(hostKey.id)).map((r) => r.action)).toEqual(['read']);
  });
  it('hostOperations (a host key is refused the listing: one refusal row)', async () => {
    await expect(Q.hostOperations({}, { appRef: app.id }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['read', 'FORBIDDEN']]);
  });
  it('hostRegistrations on another App (one refusal row)', async () => {
    await expect(Q.hostRegistrations({}, { appRef: otherApp.id }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['read', 'APP_NOT_FOUND']]);
  });
});

describe('#5810 a refusal inside the call\'s own transaction keeps its record (the record is a write of its own)', () => {
  it('agentTasks refused INSIDE the key arm\'s transaction (the key was revoked first) still leaves its row', async () => {
    await db.appKey.update({ where: { id: hostKey.id }, data: { revokedAt: new Date() } });
    await expect(Q.agentTasks({}, { appRef: app.id }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    expect((await uses(hostKey.id)).map((r) => [r.action, r.hostId, r.refusedCode])).toEqual([['read', 'orca1', 'APP_NOT_FOUND']]);
  });
  it('a refused task write records its row on the context\'s own client, apart from the write\'s transaction', async () => {
    const made = await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', closeSessionWhenDone: false } }, { db, userId: manager.id, roles: ['READER'] } as Context);
    await db.hostKeyUse.deleteMany({});
    await expect(M.updateAgentTask({}, { taskRef: made.id, input: { title: 'Y' } }, keyCtx(hostKey))).rejects.toBeTruthy();
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode])).toEqual([['task_write', null, 'TASK_NOT_FOUND']]);
  });
  it('a call that throws a plain Error (no code) still leaves one row with INTERNAL_SERVER_ERROR, and the Error is rethrown unchanged', async () => {
    const boom = new Error('database went away');
    await expect(recordedKeyCall(db, { appKeyId: hostKey.id, appId: app.id }, 'read', () => Promise.reject(boom), countListOrOne)).rejects.toBe(boom);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.count, r.refusedCode])).toEqual([['read', null, 'INTERNAL_SERVER_ERROR']]);
  });
});

describe('#5810 a key is never ADMITTED at a task write door: the call changes nothing', () => {
  it('createAgentTask by a host key creates no task', async () => {
    const before = await db.agentTask.count();
    await expect(M.createAgentTask({}, { input: { appRef: app.id, title: 'X', closeSessionWhenDone: false } }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'APP_NOT_FOUND' } });
    expect(await db.agentTask.count()).toBe(before);
  });
  it('linkDefectToPullRequest by a host key writes no event', async () => {
    const made = await M.createAgentTask({}, { input: { appRef: app.id, title: 'T', closeSessionWhenDone: false } }, { db, userId: manager.id, roles: ['READER'] } as Context);
    const before = await db.agentTeamEvent.count();
    await expect(M.linkDefectToPullRequest({}, { defectRef: 'https://github.com/hadron-memory/hadron-server/issues/1', prTaskRef: made.id }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'DEFECT_LINK_FORBIDDEN' } });
    expect(await db.agentTeamEvent.count()).toBe(before);
    expect((await uses(hostKey.id)).map((r) => [r.action, r.refusedCode])).toEqual([['task_write', 'DEFECT_LINK_FORBIDDEN']]);
  });
});

describe('#5810 the CHECK: task_write is only ever a refusal', () => {
  it('a task_write row with no refused_code is rejected by chk_host_key_uses_shape', async () => {
    await expect(db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKey.id, appId: app.id, hostId: 'orca1', action: 'task_write' } })).rejects.toThrow(/chk_host_key_uses_shape/);
  });
  it('a refused task_write row carrying a count is rejected (the schema says a null count)', async () => {
    await expect(db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKey.id, appId: app.id, hostId: 'orca1', action: 'task_write', refusedCode: 'TASK_NOT_FOUND', count: 2 } })).rejects.toThrow(/chk_host_key_uses_shape/);
  });
  it('a refused task_write row is accepted', async () => {
    await expect(db.hostKeyUse.create({ data: { id: generateId(), appKeyId: hostKey.id, appId: app.id, hostId: 'orca1', action: 'task_write', refusedCode: 'TASK_NOT_FOUND' } })).resolves.toBeTruthy();
  });
});
