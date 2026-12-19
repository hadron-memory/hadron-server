/**
 * #6321: the personal-data access record through the executable schema: who may write the list and name reviewers, who may
 * append, whose name the server stores, and who may read the log.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { lockAuthorityAnchors } from '../../../../auth/lib/auth/authorityAnchors.js';
import { mergeUsers } from '../../../../auth/test/mergeConsent.js';
import { lockPiiSettings, replaceReviewers } from '../../../lib/piiAccess/store.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });

const SET_LIST = `mutation($a: ID!, $e: [PiiAccessListEntryInput!]!) { setAppPiiAccessList(appRef: $a, entries: $e) { appId revision entries { kind pattern } } }`;
const GET_LIST = `query($a: ID!) { appPiiAccessList(appRef: $a) { appId revision entries { kind pattern } } }`;
const SET_REVIEWERS = `mutation($a: ID!, $u: [ID!]!) { setAppSecurityReviewers(appRef: $a, userRefs: $u) { userId name } }`;
const GET_REVIEWERS = `query($a: ID!) { appSecurityReviewers(appRef: $a) { userId name } }`;
const RECORD = `mutation($a: ID!, $e: PiiAccessEntryInput!) { recordPiiAccess(appRef: $a, entry: $e) { id recordedAt } }`;
const LOG = `query($a: ID!, $limit: Int, $after: String) { piiAccessRecords(appRef: $a, limit: $limit, after: $after) { hasMore endCursor items {
  id kind actor { kind id name erased } sessionId toolName harness path listRevision missedCount gapFirstAt gapLastAt entries { kind pattern } reviewerUserIds recordedAt } } }`;

const ENTRIES = [{ kind: 'PATH', pattern: 'data/**' }, { kind: 'TOOL', pattern: 'mcp__crm__export' }];
const ACCESS = { kind: 'ACCESS', toolName: 'Read', harness: 'claude', path: 'data/users.csv', listRevision: 1 };
const GAP = { kind: 'GAP', harness: 'claude', missedCount: 3, gapFirstAt: '2026-01-01T00:00:00.000Z', gapLastAt: '2026-01-01T00:05:00.000Z' };

let org: { id: string }, app: { id: string }, otherApp: { id: string };
let manager: string, member: string, outsider: string, workerId: string, sessionId: string;

const as = (userId: string, more: Partial<Context> = {}): Partial<Context> => ({ userId, roles: ['READER'], ...more });
async function run(query: string, variables: Record<string, unknown>, ctx: Partial<Context>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, roles: [], ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  const { data, errors } = res.body.singleResult;
  return { data: data as any, code: errors?.[0]?.extensions?.code as string | undefined, message: errors?.[0]?.message };
}
const user = async (handle: string, inOrg?: 'ADMIN' | 'READER') => {
  const u = await db.user.create({ data: { id: generateId(), handle, name: handle } });
  if (inOrg) await db.orgMember.create({ data: { organizationId: org.id, userId: u.id, role: inOrg } });
  return u.id;
};
const makeApp = (slug: string, owner: { organizationId?: string; ownerUserId?: string }) =>
  db.app.create({ data: { id: generateId(), name: slug, urn: `pii.example:${slug}`, ...owner } });
async function makeWorker(appId: string, slug: string, userId: string | null) {
  const agent = await db.agent.create({ data: { organizationId: org.id, name: slug, urn: `pii.example:${slug}-agent` } });
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id: generateId(), appId, agentId: agent.id, name: slug, slug } });
  const s = await db.session.create({ data: { id: generateId(), workerId: w.id, userId, appId } });
  return { workerId: w.id, sessionId: s.id };
}
const rows = () => db.piiAccessRecord.findMany({ orderBy: { seq: 'asc' } });
const setList = () => run(SET_LIST, { a: app.id, e: ENTRIES }, as(manager));

/** The one answer every caller without standing gets, and the proof that nothing was written. */
async function expectConcealed(r: Promise<{ data: any; code?: string; message?: string }>) {
  const before = (await rows()).length;
  const { code, message } = await r;
  expect({ code, message }).toEqual({ code: 'APP_NOT_FOUND', message: 'App not found.' });
  expect((await rows()).length).toBe(before);
}

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'PII', urn: 'pii.example' } });
  manager = await user('mia', 'ADMIN');
  member = await user('max', 'READER');
  outsider = await user('oli');
  app = await makeApp('team', { organizationId: org.id });
  otherApp = await makeApp('other', { organizationId: org.id });
  for (const a of [app, otherApp]) await db.appMember.create({ data: { appId: a.id, userId: member, role: 'guide' } });
  ({ workerId, sessionId } = await makeWorker(app.id, 'wendy', member));
});

describe('recordPiiAccess', () => {
  it('stores one row with the credential\'s person as actor and the database time', async () => {
    await setList();
    const before = (await db.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`)[0].now;
    const r = await run(RECORD, { a: app.id, e: ACCESS }, as(member));
    expect(r.code).toBeUndefined();
    const row = (await rows()).at(-1)!;
    expect(row).toMatchObject({ id: r.data.recordPiiAccess.id, appId: app.id, kind: 'ACCESS', actorUserId: member, workerId: null, sessionId: null,
      toolName: 'Read', harness: 'claude', path: 'data/users.csv', listRevision: 1, missedCount: null, settings: null });
    expect(Math.abs(row.recordedAt.getTime() - before.getTime())).toBeLessThan(10_000);
  });

  it('stores the WORKER of a named own session, not the person who holds it', async () => {
    await setList();
    expect((await run(RECORD, { a: app.id, e: { ...ACCESS, sessionId } }, as(member))).code).toBeUndefined();
    expect((await rows()).at(-1)).toMatchObject({ actorUserId: null, workerId, sessionId });
  });

  it('stores the worker of the request\'s own bound session when the entry names none', async () => {
    await setList();
    expect((await run(RECORD, { a: app.id, e: ACCESS }, as(member, { sessionId }))).code).toBeUndefined();
    expect((await rows()).at(-1)).toMatchObject({ actorUserId: null, workerId, sessionId });
  });

  it('a host\'s App key records its own user-less worker session, and nothing without one', async () => {
    await setList();
    const own = await makeWorker(app.id, 'hosted', null);
    expect((await run(RECORD, { a: app.id, e: { ...ACCESS, sessionId: own.sessionId } }, { appId: app.id })).code).toBeUndefined();
    expect((await rows()).at(-1)).toMatchObject({ workerId: own.workerId, actorUserId: null });
    await expectConcealed(run(RECORD, { a: app.id, e: ACCESS }, { appId: app.id }));
    await expectConcealed(run(RECORD, { a: app.id, e: { ...ACCESS, sessionId } }, { appId: app.id })); // a person's worker
    await expectConcealed(run(RECORD, { a: app.id, e: { ...ACCESS, sessionId: own.sessionId } }, { appId: otherApp.id }));
  });

  it('refuses a session that is not the caller\'s, has ended, has no worker, is of another App, or is of a retired worker', async () => {
    await setList();
    const record = (s: string, ctx = as(member)) => run(RECORD, { a: app.id, e: { ...ACCESS, sessionId: s } }, ctx);
    await expectConcealed(record(sessionId, as(manager)));
    await expectConcealed(record(generateId()));
    await expectConcealed(record((await makeWorker(otherApp.id, 'olga', member)).sessionId));
    const plain = await db.session.create({ data: { id: generateId(), userId: member, appId: app.id } });
    await expectConcealed(record(plain.id));
    const second = await makeWorker(app.id, 'sam', member);
    await expectConcealed(record(second.sessionId, as(member, { sessionId }))); // bound to one worker, naming another
    await db.worker.update({ where: { id: second.workerId }, data: { retiredAt: new Date() } });
    await expectConcealed(record(second.sessionId));
    await db.session.update({ where: { id: sessionId }, data: { endedAt: new Date() } });
    await expectConcealed(record(sessionId));
  });

  it('refuses everyone without standing in the App with one answer and writes nothing', async () => {
    await setList();
    for (const ctx of [as(outsider), {}, as(member, { impersonation: { actorUserId: manager } as never }), as(member, { appId: app.id, clientId: 'run:x' }),
      as(member, { sessionBindingRefused: 'x' as never })]) {
      await expectConcealed(run(RECORD, { a: app.id, e: ACCESS }, ctx));
    }
    for (const a of [generateId(), 'hrn:app:nobody.example:none', 'not a ref']) await expectConcealed(run(RECORD, { a, e: ACCESS }, as(member)));
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    await expectConcealed(run(RECORD, { a: app.id, e: ACCESS }, as(member)));
  });

  it('a run, an impersonation and a refused binding cannot speak for the person\'s own worker session', async () => {
    await setList();
    for (const more of [{ appId: app.id, clientId: 'run:x' }, { impersonation: { actorUserId: manager } as never }, { sessionBindingRefused: true }]) {
      await expectConcealed(run(RECORD, { a: app.id, e: { ...ACCESS, sessionId } }, as(member, more)));
    }
  });

  it('refuses another App\'s key even for a session that key owns whose worker is of this App', async () => {
    await setList();
    const own = await makeWorker(app.id, 'hosted', null);
    await db.session.update({ where: { id: own.sessionId }, data: { appId: otherApp.id } });
    await expectConcealed(run(RECORD, { a: app.id, e: { ...ACCESS, sessionId: own.sessionId } }, { appId: otherApp.id }));
  });

  it('refuses a holder whose participation ended, worker session or not', async () => {
    await setList();
    await db.appMember.deleteMany({ where: { userId: member } });
    await db.orgMember.updateMany({ where: { userId: member }, data: { deletedAt: new Date() } });
    await expectConcealed(run(RECORD, { a: app.id, e: { ...ACCESS, sessionId } }, as(member)));
    await expectConcealed(run(RECORD, { a: app.id, e: ACCESS }, as(member)));
  });

  it('has no field for an actor, a time, an outcome or content', async () => {
    await setList();
    for (const extra of [{ actorUserId: manager }, { workerId }, { recordedAt: '2026-01-01T00:00:00Z' }, { outcome: 'OK' }, { content: 'x' }]) {
      expect((await run(RECORD, { a: app.id, e: { ...ACCESS, ...extra } }, as(member))).code).toBe('BAD_USER_INPUT');
    }
    expect((await rows()).filter((r) => r.kind === 'ACCESS')).toEqual([]);
  });

  it('refuses an over-long field and never cuts it; the bound itself is stored', async () => {
    await setList();
    for (const [field, max] of [['path', 1024], ['toolName', 128], ['harness', 32], ['sessionId', 64]] as const) {
      expect((await run(RECORD, { a: app.id, e: { ...ACCESS, [field]: 'x'.repeat(max + 1) } }, as(member))).code, field).toBe('BAD_USER_INPUT');
    }
    expect((await run(RECORD, { a: app.id, e: { ...ACCESS, path: 'é'.repeat(1024), toolName: 'x'.repeat(128), harness: 'x'.repeat(32) } }, as(member))).code).toBeUndefined();
    expect((await rows()).filter((r) => r.kind === 'ACCESS').map((r) => r.path!.length)).toEqual([1024]);
  });

  it('refuses a missing or blank field, a NUL, the other kind\'s fields, and a revision the App never had', async () => {
    await setList();
    for (const bad of [{ toolName: null }, { harness: ' ' }, { path: 'a\u0000b' }, { path: '' }, { listRevision: null }, { listRevision: 0 }, { listRevision: 2 }, { missedCount: 1 },
      { gapFirstAt: GAP.gapFirstAt }]) {
      expect((await run(RECORD, { a: app.id, e: { ...ACCESS, ...bad } }, as(member))).code, JSON.stringify(bad)).toBe('BAD_USER_INPUT');
    }
    expect((await run(RECORD, { a: otherApp.id, e: ACCESS }, as(member))).code).toBe('BAD_USER_INPUT'); // no list there
    expect((await rows()).filter((r) => r.kind === 'ACCESS')).toEqual([]);
  });

  it('a listed tool that names no path is recorded without one', async () => {
    await setList();
    const { path: _path, ...noPath } = ACCESS;
    expect((await run(RECORD, { a: app.id, e: noPath }, as(member))).code).toBeUndefined();
    expect((await rows()).at(-1)).toMatchObject({ kind: 'ACCESS', path: null });
  });

  it('a gap row keeps the count and both times, no path, and is bounded (a last time ahead of the clock is lowered: resolvers.piiGapClockSkew4001.test.ts)', async () => {
    expect((await run(RECORD, { a: app.id, e: GAP }, as(member))).code).toBeUndefined();
    expect((await rows())[0]).toMatchObject({ kind: 'GAP', missedCount: 3, gapFirstAt: new Date(GAP.gapFirstAt), gapLastAt: new Date(GAP.gapLastAt), path: null, toolName: null });
    for (const bad of [{ missedCount: 0 }, { missedCount: 1_000_001 }, { missedCount: null }, { gapFirstAt: null }, { gapFirstAt: GAP.gapLastAt, gapLastAt: GAP.gapFirstAt },
      { path: 'data/a' }, { toolName: 'Read' }, { listRevision: 1 }]) {
      expect((await run(RECORD, { a: app.id, e: { ...GAP, ...bad } }, as(member))).code, JSON.stringify(bad)).toBe('BAD_USER_INPUT');
    }
    expect(await rows()).toHaveLength(1);
  });
});

describe('setAppPiiAccessList and appPiiAccessList', () => {
  it('replaces the whole list, moves the revision every time, and records each change', async () => {
    expect((await run(GET_LIST, { a: app.id }, as(member))).data.appPiiAccessList).toEqual({ appId: app.id, revision: 0, entries: [] });
    expect((await setList()).data.setAppPiiAccessList).toEqual({ appId: app.id, revision: 1, entries: ENTRIES });
    expect((await setList()).data.setAppPiiAccessList.revision).toBe(2);
    const shorter = [ENTRIES[1]];
    await run(SET_LIST, { a: app.id, e: shorter }, as(manager));
    expect((await run(GET_LIST, { a: app.id }, as(member))).data.appPiiAccessList).toEqual({ appId: app.id, revision: 3, entries: shorter });
    expect((await rows()).map((r) => [r.kind, r.actorUserId, r.listRevision, r.settings])).toEqual([
      ['LIST_CHANGE', manager, 1, ENTRIES], ['LIST_CHANGE', manager, 2, ENTRIES], ['LIST_CHANGE', manager, 3, shorter]]);
  });

  it('concurrent replaces each get their own revision', async () => {
    const done = await Promise.all(Array.from({ length: 5 }, setList));
    expect(done.map((r) => r.data.setAppPiiAccessList.revision).sort()).toEqual([1, 2, 3, 4, 5]);
    expect((await rows()).map((r) => r.listRevision).sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('only a manager, as a person, writes it', async () => {
    const w = await makeWorker(app.id, 'mgr', manager);
    for (const ctx of [as(member), as(outsider), {}, { appId: app.id }, as(manager, { sessionId: w.sessionId }), as(manager, { impersonation: {} as never }),
      as(manager, { clientId: 'run:x' })]) {
      await expectConcealed(run(SET_LIST, { a: app.id, e: ENTRIES }, ctx));
    }
  });

  it('refuses an empty, oversize or unparseable list with its own code and keeps the old one', async () => {
    await setList();
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ kind: 'PATH', pattern: `d/${i}` }));
    for (const [e, code] of [[[], 'PII_ACCESS_LIST_EMPTY'], [many(201), 'PII_ACCESS_LIST_TOO_LARGE'],
      [Array.from({ length: 40 }, (_, i) => ({ kind: 'PATH', pattern: `${i}${'x'.repeat(1000)}` })), 'PII_ACCESS_LIST_TOO_LARGE'],
      [[{ kind: 'PATH', pattern: '{a,b}' }], 'PII_ACCESS_PATTERN_INVALID'], [[{ kind: 'PATH', pattern: 'x'.repeat(1025) }], 'PII_ACCESS_PATTERN_INVALID'],
      [[{ kind: 'TOOL', pattern: 'x'.repeat(129) }], 'PII_ACCESS_PATTERN_INVALID']] as const) {
      expect((await run(SET_LIST, { a: app.id, e }, as(manager))).code).toBe(code);
    }
    expect((await run(SET_LIST, { a: otherApp.id, e: many(200) }, as(manager))).code).toBeUndefined();
    expect((await run(GET_LIST, { a: app.id }, as(manager))).data.appPiiAccessList.revision).toBe(1);
  });

  it('is read by managers, reviewers, participants and worker sessions of the App, and nobody else', async () => {
    await setList();
    const own = await makeWorker(app.id, 'hosted', null);
    for (const ctx of [as(manager), as(member), as(member, { sessionId }), { appId: app.id, sessionId: own.sessionId }]) {
      expect((await run(GET_LIST, { a: app.id }, ctx)).data?.appPiiAccessList?.revision).toBe(1);
    }
    for (const ctx of [as(outsider), {}, { appId: app.id }, { appId: otherApp.id, sessionId: own.sessionId }, as(member, { impersonation: {} as never }),
      as(member, { clientId: 'run:x' })]) {
      await expectConcealed(run(GET_LIST, { a: app.id }, ctx));
    }
  });
});

describe('reviewers and the log', () => {
  it('a manager names members of the App\'s organization, whole set, each change recorded', async () => {
    expect((await run(SET_REVIEWERS, { a: app.id, u: [member, 'hrn:user:max'] }, as(manager))).data.setAppSecurityReviewers).toEqual([{ userId: member, name: 'max' }]);
    expect((await run(GET_REVIEWERS, { a: app.id }, as(manager))).data.appSecurityReviewers).toEqual([{ userId: member, name: 'max' }]);
    expect((await run(SET_REVIEWERS, { a: app.id, u: [] }, as(manager))).data.setAppSecurityReviewers).toEqual([]);
    expect((await rows()).map((r) => [r.kind, r.actorUserId, r.settings])).toEqual([['REVIEWERS_CHANGE', manager, [member]], ['REVIEWERS_CHANGE', manager, []]]);
  });

  it('refuses an outsider, a former member and an unknown person alike, and changes nothing', async () => {
    const former = await user('fay', 'READER');
    await db.orgMember.updateMany({ where: { userId: former }, data: { deletedAt: new Date() } });
    const answers = [];
    for (const u of [outsider, former, generateId(), 'hrn:user:nobody-here']) answers.push(await run(SET_REVIEWERS, { a: app.id, u: [member, u] }, as(manager)));
    expect(new Set(answers.map((a) => `${a.code}|${a.message}`)).size).toBe(1);
    expect(answers[0].code).toBe('SECURITY_REVIEWER_NOT_ELIGIBLE');
    expect((await run(SET_REVIEWERS, { a: app.id, u: Array.from({ length: 21 }, () => generateId()) }, as(manager))).code).toBe('BAD_USER_INPUT');
    expect(await db.appSecurityReviewer.count()).toBe(0);
    expect(await rows()).toEqual([]);
  });

  it('a person-owned App takes its owner as reviewer, and no one from outside the App', async () => {
    const mine = await makeApp('mine', { ownerUserId: outsider });
    expect((await run(SET_REVIEWERS, { a: mine.id, u: [member] }, as(outsider))).code).toBe('SECURITY_REVIEWER_NOT_ELIGIBLE');
    expect((await run(SET_REVIEWERS, { a: mine.id, u: [outsider] }, as(outsider))).code).toBeUndefined();
  });

  it('only a manager, as a person, names or lists reviewers', async () => {
    await run(SET_REVIEWERS, { a: app.id, u: [member] }, as(manager));
    for (const ctx of [as(member), as(outsider), {}, { appId: app.id }, as(manager, { sessionId: (await makeWorker(app.id, `m${generateId()}`, manager)).sessionId })]) {
      await expectConcealed(run(SET_REVIEWERS, { a: app.id, u: [] }, ctx));
      await expectConcealed(run(GET_REVIEWERS, { a: app.id }, ctx));
    }
  });

  it('the log is read by a manager and a named reviewer only: a recorded person is refused', async () => {
    await setList();
    await run(RECORD, { a: app.id, e: ACCESS }, as(member));
    await expectConcealed(run(LOG, { a: app.id }, as(member)));
    for (const ctx of [as(outsider), {}, { appId: app.id }, as(manager, { impersonation: {} as never })]) await expectConcealed(run(LOG, { a: app.id }, ctx));
    const { items } = (await run(LOG, { a: app.id }, as(manager))).data.piiAccessRecords;
    expect(items.map((i: any) => i.kind)).toEqual(['ACCESS', 'LIST_CHANGE']);
    expect(items[0]).toMatchObject({ actor: { kind: 'PERSON', id: member, name: 'max', erased: false }, path: 'data/users.csv', entries: null, reviewerUserIds: null });
    expect(items[1]).toMatchObject({ entries: ENTRIES, listRevision: 1 });
    await run(SET_REVIEWERS, { a: app.id, u: [member] }, as(manager));
    expect((await run(LOG, { a: app.id }, as(member))).data.piiAccessRecords.items[0]).toMatchObject({ kind: 'REVIEWERS_CHANGE', reviewerUserIds: [member] });
    await expectConcealed(run(LOG, { a: app.id }, as(member, { sessionId }))); // the reviewer's worker is not the reviewer
    await expectConcealed(run(LOG, { a: otherApp.id }, as(member)));
  });

  it('a reviewer who left the organization, though still an App member, reads nothing', async () => {
    await run(SET_REVIEWERS, { a: app.id, u: [member] }, as(manager));
    expect((await run(LOG, { a: app.id }, as(member))).code).toBeUndefined();
    await db.orgMember.updateMany({ where: { userId: member }, data: { deletedAt: new Date() } });
    await expectConcealed(run(LOG, { a: app.id }, as(member)));
  });

  it('an account merge carries the reviewer to the surviving account and leaves the record as it was', async () => {
    await setList();
    await run(RECORD, { a: app.id, e: ACCESS }, as(member));
    const survivor = await user('sue');
    await run(SET_REVIEWERS, { a: app.id, u: [member] }, as(manager));
    const admin = await db.user.create({ data: { id: generateId(), handle: 'root', roles: ['ADMIN'] } });
    await mergeUsers(db, { sourceUserId: member, targetUserId: survivor, actorUserId: admin.id });
    expect(await db.appSecurityReviewer.findMany({ select: { userId: true } })).toEqual([{ userId: survivor }]);
    expect((await run(LOG, { a: app.id }, as(survivor))).code).toBeUndefined();
    expect((await rows()).find((r) => r.kind === 'ACCESS')!.actorUserId).toBe(member);
  });

  it('shows a worker by name and an erased account without its details', async () => {
    await setList();
    await run(RECORD, { a: app.id, e: { ...ACCESS, sessionId } }, as(member));
    await run(RECORD, { a: app.id, e: ACCESS }, as(member));
    await db.user.update({ where: { id: member }, data: { deletedAt: new Date() } });
    const { items } = (await run(LOG, { a: app.id }, as(manager))).data.piiAccessRecords;
    expect(items[0].actor).toEqual({ kind: 'PERSON', id: member, name: null, erased: true });
    expect(items[1].actor).toEqual({ kind: 'WORKER', id: workerId, name: 'wendy', erased: false });
  });

  it('pages newest first without dropping or repeating a row', async () => {
    for (let i = 0; i < 5; i++) await setList();
    const seen: number[] = [];
    let after: string | null = null;
    for (let page = 0; page < 3; page++) {
      const p: any = (await run(LOG, { a: app.id, limit: 2, after }, as(manager))).data.piiAccessRecords;
      seen.push(...p.items.map((i: any) => i.listRevision));
      expect(p.hasMore).toBe(page < 2);
      after = p.endCursor;
      await run(RECORD, { a: app.id, e: ACCESS }, as(member)); // a row landing between pages moves nothing
    }
    expect(seen).toEqual([5, 4, 3, 2, 1]);
    expect((await run(LOG, { a: app.id, after: 'nonsense' }, as(manager))).code).toBe('BAD_USER_INPUT');
  });
});

describe('the append rate', () => {
  it('refuses the append past 600 in a minute for one caller, and another caller is not affected', async () => {
    await setList();
    const { admitPiiAccessAppendRate, PII_ACCESS_APPENDS_PER_WINDOW } = await import('../../../../auth/lib/rateLimit/index.js');
    expect(PII_ACCESS_APPENDS_PER_WINDOW).toBe(600);
    // Fill both the current and the next minute, so a boundary crossing cannot empty the count.
    await admitPiiAccessAppendRate(db, `USER:${member}`);
    const buckets = await db.rateLimitBucket.findMany({ where: { fieldClass: 'PII_ACCESS_APPEND' } });
    expect(buckets.length).toBeGreaterThan(0);
    for (const b of buckets) {
      await db.rateLimitBucket.update({ where: { id: b.id }, data: { used: 600n } });
      await db.rateLimitBucket.create({ data: { ...b, id: generateId(), used: 600n, windowStart: new Date(b.windowStart.getTime() + 60_000) } });
    }
    const before = (await rows()).length;
    expect((await run(RECORD, { a: app.id, e: ACCESS }, as(member))).code).toBe('RATE_LIMITED');
    expect((await rows()).length).toBe(before);
    expect((await run(RECORD, { a: app.id, e: ACCESS }, as(manager))).code).toBeUndefined();
  });

  it('refuses the append past 20000 in a day for one caller, and another caller is not affected', async () => {
    await setList();
    expect((await run(RECORD, { a: app.id, e: ACCESS }, as(member))).code).toBeUndefined();
    const days = await db.rateLimitBucket.findMany({ where: { fieldClass: 'PII_ACCESS_APPEND_DAY' } });
    expect(days.length).toBeGreaterThan(0);
    for (const b of days) {
      await db.rateLimitBucket.update({ where: { id: b.id }, data: { used: 19_999n } });
      await db.rateLimitBucket.create({ data: { ...b, id: generateId(), used: 19_999n, windowStart: new Date(b.windowStart.getTime() + 86_400_000) } });
    }
    expect((await run(RECORD, { a: app.id, e: ACCESS }, as(member))).code).toBeUndefined();
    await db.rateLimitBucket.updateMany({ where: { fieldClass: 'PII_ACCESS_APPEND_DAY' }, data: { used: 20_000n } });
    const before = (await rows()).length;
    expect((await run(RECORD, { a: app.id, e: ACCESS }, as(member))).code).toBe('RATE_LIMITED');
    expect((await rows()).length).toBe(before);
    expect((await run(RECORD, { a: app.id, e: ACCESS }, as(manager))).code).toBeUndefined();
  });
});

it('the log of one App never holds a row of another, on any page', async () => {
  await setList();
  await run(SET_LIST, { a: otherApp.id, e: ENTRIES }, as(manager));
  for (const a of [app, otherApp, app, otherApp]) expect((await run(RECORD, { a: a.id, e: { ...ACCESS, path: `data/${a.id}` } }, as(member))).code).toBeUndefined();
  for (const a of [app, otherApp]) {
    const own = (await db.piiAccessRecord.findMany({ where: { appId: a.id }, orderBy: { seq: 'desc' } })).map((r) => r.id);
    expect(own).toHaveLength(3);
    const first = (await run(LOG, { a: a.id, limit: 1 }, as(manager))).data.piiAccessRecords;
    const rest = (await run(LOG, { a: a.id, limit: 50, after: first.endCursor }, as(manager))).data.piiAccessRecords;
    expect([...first.items, ...rest.items].map((r: { id: string }) => r.id)).toEqual(own);
  }
});

it('a replace of the reviewers waits for one still open, so the set is the last one and never a union', async () => {
  let second: ReturnType<typeof run> | undefined;
  await db.$transaction(async (tx) => {
    await lockPiiSettings(tx, app.id);
    await replaceReviewers(tx, app.id, [member], manager);
    let settled = false;
    second = run(SET_REVIEWERS, { a: app.id, u: [manager] }, as(manager)).finally(() => { settled = true; });
    // Long enough for a replace that does not wait to finish beside this one.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect(settled).toBe(false);
  }, { timeout: 20_000 });
  expect((await second!).code).toBeUndefined();
  expect((await db.appSecurityReviewer.findMany({ where: { appId: app.id } })).map((r) => r.userId)).toEqual([manager]);
});

describe('a caller who loses their standing while the write waits for the App\'s lock', () => {
  /** Holds the App's authority alone, starts `write`, lets it pass its first gate and wait, then revokes and commits. */
  async function revokedWhileWaiting(write: () => ReturnType<typeof run>, revoke: (tx: any) => Promise<unknown>) {
    let waiting: ReturnType<typeof run> | undefined;
    const before = (await rows()).length;
    await db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'app', id: app.id }], 'exclusive');
      let settled = false;
      waiting = write().finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      expect(settled).toBe(false);
      await revoke(tx);
    }, { timeout: 20_000 });
    expect((await waiting!).code).toBe('APP_NOT_FOUND');
    expect((await rows()).length).toBe(before);
  }
  const demote = (tx: any) => tx.orgMember.updateMany({ where: { userId: manager }, data: { role: 'READER' } });

  it('appends nothing once they no longer take part', async () => {
    await setList();
    await revokedWhileWaiting(() => run(RECORD, { a: app.id, e: ACCESS }, as(member)), async (tx) => {
      await tx.appMember.deleteMany({ where: { userId: member } });
      await tx.orgMember.updateMany({ where: { userId: member }, data: { deletedAt: new Date() } });
    });
  });
  it('replaces no list once they no longer manage the App', async () => {
    await revokedWhileWaiting(setList, demote);
    expect(await db.appPiiAccessList.count()).toBe(0);
  });
  it('names no reviewer once they no longer manage the App', async () => {
    await revokedWhileWaiting(() => run(SET_REVIEWERS, { a: app.id, u: [member] }, as(manager)), demote);
    expect(await db.appSecurityReviewer.count()).toBe(0);
  });
});
