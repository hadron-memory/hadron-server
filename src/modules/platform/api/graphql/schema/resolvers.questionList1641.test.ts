/**
 * #4428 (Questions S4, #1641): the read side. An App's questions across its memories and logs, the
 * effective assignee, the filters and sorts, the asker's pull, and the log finder. Every filter is
 * applied to the evaluated view; `Node.properties` never decides an answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { createDbWorkerAttribution } from '../../../test/workerAttribution.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { approvedMergeProof } from '../../../../auth/test/mergeConsent.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import * as questionsModule from './resolvers.questions.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let admin: { id: string };
let writer: { id: string };
let holger: { id: string };
let reader: { id: string };
let outsider: { id: string };
let kay: { id: string };
let platformAdmin: { id: string };
let orgId: string;
let org2Id: string;
let app: { id: string; urn: string };
let memA: { id: string };
let memB: { id: string };
let logA: { row: { id: string } };
let logB: { row: { id: string } };

const as = (userId = admin.id, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const D = (resolvers as unknown as { Question: Record<string, (v: any, a: unknown, ctx: Context) => any> }).Question;
const L = (resolvers as unknown as { QuestionLog: Record<string, (v: any, a: unknown, ctx: Context) => any> }).QuestionLog;

const codeOf = async (p: Promise<unknown>) => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    return e instanceof GraphQLError ? String(e.extensions.code) : (e as Error).message;
  }
};

const simple = (extra: Record<string, unknown> = {}) => ({
  title: 'Ship the codec?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra,
});
const ask = (logRef: string, input: Record<string, unknown> = simple(), userId = writer.id, extra: Partial<Context> = {}) =>
  M.askQuestion(null, { logRef, input }, as(userId, extra));
const asWorker = <T>(workerId: string, fn: () => Promise<T>) => runAsActor({ workerId, agentId: null }, fn);
const ids = (page: { items: Array<{ row: { id: string } }> }) => page.items.map((v) => v.row.id);
const idSet = (page: { items: Array<{ row: { id: string } }> }) => ids(page).sort();
const rowOf = (id: string) => db.node.findUniqueOrThrow({ where: { id } });

/**
 * Answer and take back through the REAL doors (#4427). The doors stamp `at` from the clock, so each call runs with `Date`
 * (only Date: timers stay real, the database is awaited) set to the instant the test names.
 */
async function atTime<T>(at: string, fn: () => Promise<T>): Promise<T> {
  // Not reentrant on purpose: a nested or concurrent call, or a caller's own fake clock, would be clobbered by the restore.
  if (vi.isFakeTimers()) throw new Error('atTime does not nest: a fake clock is already installed');
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(at) });
  try { return await fn(); } finally { vi.useRealTimers(); }
}
/** The door must have written: the revision moved and the newest answer entry carries the instant the pin named. */
async function viaDoor(id: string, at: string, kind: 'answer' | 'retraction', call: (revision: number) => Promise<unknown>): Promise<void> {
  const before = (await rowOf(id)).revSeq;
  await atTime(at, () => call(before));
  const row = await rowOf(id);
  expect(row.revSeq).toBeGreaterThan(before);
  const entries = (row.data as { answers: Array<{ kind: string; at: string }> }).answers;
  expect(entries[entries.length - 1]).toMatchObject({ kind, at: new Date(at).toISOString() });
}
const answerAt = (id: string, by: string, at: string) => viaDoor(id, at, 'answer', (revision) =>
  M.answerQuestion(null, { ref: id, input: { optionKey: 'yes' }, expectedRevision: revision }, as(by)));
const retractAt = (id: string, by: string, at: string) => viaDoor(id, at, 'retraction', (revision) =>
  M.retractQuestionAnswer(null, { ref: id, expectedRevision: revision }, as(by)));

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'List Org', urn: 'list.example' } });
  const org2 = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'other-list.example' } });
  orgId = org.id;
  org2Id = org2.id;
  admin = await db.user.create({ data: { githubId: 442801, githubUsername: 'ql-admin', handle: 'ql-admin', roles: [] } });
  writer = await db.user.create({ data: { githubId: 442802, githubUsername: 'ql-writer', handle: 'ql-writer', roles: [] } });
  holger = await db.user.create({ data: { githubId: 442803, githubUsername: 'ql-holger', handle: 'ql-holger', roles: [] } });
  reader = await db.user.create({ data: { githubId: 442804, githubUsername: 'ql-reader', roles: [] } });
  outsider = await db.user.create({ data: { githubId: 442805, githubUsername: 'ql-outsider', roles: [] } });
  platformAdmin = await db.user.create({ data: { githubId: 442807, githubUsername: 'ql-platform', roles: ['ADMIN'] } });
  kay = await db.user.create({ data: { githubId: 442806, githubUsername: 'ql-kay', handle: 'ql-kay', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: holger.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: reader.id, role: 'READER' },
    { organizationId: org.id, userId: kay.id, role: 'CONTRIBUTOR' },
    { organizationId: org2.id, userId: admin.id, role: 'ADMIN' },
  ] });
  // One App, two memories: A in this org (its members read it), B in another org (only its members read it).
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'list.example:team' } });
  memA = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-a' }, as());
  memB = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-b' }, as());
  logA = await M.createQuestionLog(null, { memoryRef: memA.id, loc: 'questions', defaultDeciders: [holger.id, admin.id] }, as());
  logB = await M.createQuestionLog(null, { memoryRef: memB.id, loc: 'questions', defaultDeciders: [admin.id] }, as());
  // Attach the memories to the App after the logs exist, so decider eligibility is judged on the plain org memories.
  // A is the App's team space (every member reads it); B is an app-class memory owned by one user (strict ownership: only admin reads it).
  await db.memory.update({ where: { id: memA.id }, data: { appId: app.id, class: 'app', visibility: null } });
  await db.memory.update({ where: { id: memB.id }, data: { appId: app.id, class: 'app', visibility: null, organizationId: null, ownerUserId: admin.id } });
  await db.appMember.createMany({ data: [admin, writer, holger, kay, reader].map((u, i) => ({ appId: app.id, userId: u.id, role: i === 0 ? 'owner' : 'member' })) });
});

describe('#4428 acceptance 1: the effective assignee', () => {
  it('is the explicit assignee, else the asking worker\'s current holder (read at the time), else null', async () => {
    await createDbWorkerAttribution(db, writer.id, 'worker-ada');
    await db.worker.update({ where: { id: 'worker-ada' }, data: { heldByUserId: holger.id } });
    const explicit = await ask(logA.row.id, simple({ assignee: holger.id }));
    const byWorker = await asWorker('worker-ada', () => ask(logA.row.id));
    const plain = await ask(logA.row.id);
    const read = async (id: string) => Q.question(null, { ref: id }, as(reader.id));

    expect(D.effectiveAssigneeId(await read(explicit.row.id), {}, as())).toBe(holger.id);
    expect(D.effectiveAssigneeId(await read(byWorker.row.id), {}, as())).toBe(holger.id);
    expect(D.assigneeId(await read(byWorker.row.id), {}, as())).toBeNull();
    expect(D.effectiveAssigneeId(await read(plain.row.id), {}, as())).toBeNull();

    // (c) the holder changes: the same question now reads the new holder, with no write to the node.
    const before = await rowOf(byWorker.row.id);
    await db.worker.update({ where: { id: 'worker-ada' }, data: { heldByUserId: kay.id } });
    expect(D.effectiveAssigneeId(await read(byWorker.row.id), {}, as())).toBe(kay.id);
    const after = await rowOf(byWorker.row.id);
    expect({ rev: after.revSeq, data: after.data }).toEqual({ rev: before.revSeq, data: before.data });

    // (d) a worker with no holder: nobody.
    await db.worker.update({ where: { id: 'worker-ada' }, data: { heldByUserId: null, heldAt: null } });
    expect(D.effectiveAssigneeId(await read(byWorker.row.id), {}, as())).toBeNull();
  });

  it('follows an account merge for the asking worker\'s holder too, so display and filter agree', async () => {
    await createDbWorkerAttribution(db, writer.id, 'worker-merge');
    await db.worker.update({ where: { id: 'worker-merge' }, data: { heldByUserId: holger.id } });
    const q = await asWorker('worker-merge', () => ask(logA.row.id));
    await M.mergeUsers(null, { input: { source: holger.id, target: kay.id, consentProof: await approvedMergeProof(db, holger.id, kay.id, platformAdmin.id) } },
      as(platformAdmin.id, { roles: ['ADMIN'] }));
    const view = await Q.question(null, { ref: q.row.id }, as(reader.id));
    expect(D.effectiveAssigneeId(view, {}, as())).toBe(kay.id);
    expect(ids(await Q.questions(null, { appRef: app.id, assigneeRef: kay.id }, as(reader.id)))).toEqual([q.row.id]);
  });

  it('maps a STALE holder row through the merge too (a holder the merge did not reach)', async () => {
    // #4572: mergeUsers re-points workers.held_by_user_id to the survivor (mergeUsers.ts:679)
    // before any read, so the pin above always finds the survivor as the holder and survivorOf is
    // the identity on it — it cannot reach this arm. The defensive arm is a holder row the merge
    // did not reach: put the merged-away id back as the holder by hand, and the read must still
    // map it to the survivor, so display and the assigneeRef filter agree (#4428).
    await createDbWorkerAttribution(db, writer.id, 'worker-stale');
    await db.worker.update({ where: { id: 'worker-stale' }, data: { heldByUserId: holger.id } });
    const q = await asWorker('worker-stale', () => ask(logA.row.id));
    await M.mergeUsers(null, { input: { source: holger.id, target: kay.id, consentProof: await approvedMergeProof(db, holger.id, kay.id, platformAdmin.id) } },
      as(platformAdmin.id, { roles: ['ADMIN'] }));
    await db.$executeRaw`UPDATE workers SET held_by_user_id = ${holger.id} WHERE id = 'worker-stale'`;
    const view = await Q.question(null, { ref: q.row.id }, as(reader.id));
    expect(D.effectiveAssigneeId(view, {}, as())).toBe(kay.id);
    expect(ids(await Q.questions(null, { appRef: app.id, assigneeRef: kay.id }, as(reader.id)))).toEqual([q.row.id]);
  });

  it('shows the assignee by name and handle, and follows an account merge for the explicit assignee', async () => {
    const q = await ask(logA.row.id, simple({ assignee: holger.id }));
    const view = await Q.question(null, { ref: q.row.id }, as(reader.id));
    expect(await D.assignee(view, {}, as(reader.id))).toMatchObject({ id: holger.id });
    expect(await D.effectiveAssignee(view, {}, as(reader.id))).toMatchObject({ id: holger.id });
    // The explicit assignee's account is merged into kay's: the question now routes to the survivor, and the survivor's filter finds it.
    await M.mergeUsers(null, { input: { source: holger.id, target: kay.id, consentProof: await approvedMergeProof(db, holger.id, kay.id, platformAdmin.id) } },
      as(platformAdmin.id, { roles: ['ADMIN'] }));
    expect(D.effectiveAssigneeId(await Q.question(null, { ref: q.row.id }, as(reader.id)), {}, as())).toBe(kay.id);
    expect(ids(await Q.questions(null, { appRef: app.id, assigneeRef: kay.id }, as(reader.id)))).toEqual([q.row.id]);
  });
});

describe('#4428 acceptances 2-4: assignee filters', () => {
  async function fixture() {
    await createDbWorkerAttribution(db, writer.id, 'worker-ada');
    await db.worker.update({ where: { id: 'worker-ada' }, data: { heldByUserId: holger.id } });
    const explicit = await ask(logA.row.id, simple({ assignee: holger.id }));
    const viaWorker = await asWorker('worker-ada', () => ask(logA.row.id));
    const nobody = await ask(logA.row.id);
    const other = await ask(logA.row.id, simple({ deciders: [holger.id, admin.id], assignee: admin.id }));
    return { explicit, viaWorker, nobody, other };
  }

  it('2: assigneeRef filters on the EFFECTIVE value (a question with no stored assignee is found)', async () => {
    const f = await fixture();
    const page = await Q.questions(null, { appRef: app.id, assigneeRef: holger.id }, as(reader.id));
    expect(idSet(page)).toEqual([f.explicit, f.viaWorker].map((v) => v.row.id).sort());
    expect(page.total).toBe(2);
  });

  it('3: unassigned returns the unrouted ones; with assigneeRef, either match is kept; false alone is the routed ones', async () => {
    const f = await fixture();
    expect(idSet(await Q.questions(null, { appRef: app.id, unassigned: true }, as(reader.id)))).toEqual([f.nobody.row.id]);
    expect(idSet(await Q.questions(null, { appRef: app.id, assigneeRef: holger.id, unassigned: true }, as(reader.id))))
      .toEqual([f.explicit, f.viaWorker, f.nobody].map((v) => v.row.id).sort());
    expect(idSet(await Q.questions(null, { appRef: app.id, unassigned: false }, as(reader.id))))
      .toEqual([f.explicit, f.viaWorker, f.other].map((v) => v.row.id).sort());
  });

  it("4: a member who can read the memory lists another member's questions; a stranger gets the empty page", async () => {
    const f = await fixture();
    const asAdminsView = await Q.questions(null, { appRef: app.id, assigneeRef: admin.id }, as(reader.id));
    expect(idSet(asAdminsView)).toEqual([f.other.row.id]);
    const stranger = await Q.questions(null, { appRef: app.id, assigneeRef: admin.id }, as(outsider.id));
    expect(stranger).toEqual({ items: [], total: 0 });
  });
});

describe('#4428 acceptance 5: the App scope', () => {
  it('lists both logs\' questions; a caller who reads one memory sees only that memory, and the total counts only those', async () => {
    const a = await ask(logA.row.id);
    const b = await M.askQuestion(null, { logRef: logB.row.id, input: simple() }, as(admin.id));
    const both = await Q.questions(null, { appRef: app.id }, as(admin.id));
    expect(idSet(both)).toEqual([a, b].map((v) => v.row.id).sort());
    const onlyA = await Q.questions(null, { appRef: app.id }, as(reader.id));
    expect(ids(onlyA)).toEqual([a.row.id]);
    expect(onlyA.total).toBe(1);
  });

  it('an unknown App is the empty page; both scopes or none is BAD_USER_INPUT', async () => {
    expect(await Q.questions(null, { appRef: generateId() }, as(reader.id))).toEqual({ items: [], total: 0 });
    expect(await Q.questions(null, { appRef: 'hrn:app:nowhere.example:none' }, as(reader.id))).toEqual({ items: [], total: 0 });
    expect(await codeOf(Q.questions(null, { appRef: app.id, logRef: logA.row.id }, as(reader.id)))).toBe('BAD_USER_INPUT');
    expect(await codeOf(Q.questions(null, {}, as(reader.id)))).toBe('BAD_USER_INPUT');
  });
});

describe('#4428 acceptance 6: answered', () => {
  it('true keeps answered states, false keeps OPEN, and a withdrawn question is in neither', async () => {
    const open = await ask(logA.row.id);
    const decided = await ask(logA.row.id, simple({ tier: 'ANSWERED' }));
    const unconfirmed = await ask(logA.row.id, simple({ tier: 'SIGNED' }));
    const retracted = await ask(logA.row.id, simple({ tier: 'ANSWERED' }));
    const withdrawn = await ask(logA.row.id);
    await answerAt(decided.row.id, holger.id, '2026-10-06T21:00:00.000Z');
    await answerAt(unconfirmed.row.id, holger.id, '2026-10-06T21:00:00.000Z');
    await answerAt(retracted.row.id, holger.id, '2026-10-06T21:00:00.000Z');
    await retractAt(retracted.row.id, holger.id, '2026-10-07T21:00:00.000Z');
    await M.withdrawQuestion(null, { ref: withdrawn.row.id, reason: 'moot', expectedRevision: 1 }, as(writer.id));
    // A question answered and THEN withdrawn keeps its answer entry but is WITHDRAWN: in neither list.
    const answeredThenWithdrawn = await ask(logA.row.id, simple({ tier: 'ANSWERED' }));
    await answerAt(answeredThenWithdrawn.row.id, holger.id, '2026-10-06T21:00:00.000Z');
    await M.withdrawQuestion(null, { ref: answeredThenWithdrawn.row.id, reason: 'moot', expectedRevision: (await rowOf(answeredThenWithdrawn.row.id)).revSeq }, as(holger.id)); // the real answer moved the revision

    const yes = await Q.questions(null, { appRef: app.id, answered: true }, as(reader.id));
    expect(idSet(yes)).toEqual([decided, unconfirmed].map((v) => v.row.id).sort());
    const no = await Q.questions(null, { appRef: app.id, answered: false }, as(reader.id));
    expect(idSet(no)).toEqual([open, retracted].map((v) => v.row.id).sort());
    // Applied to the evaluated state, not a hint: a forged `answered` property changes nothing.
    await db.$executeRaw`UPDATE nodes SET properties = jsonb_set(properties, '{answered}', 'true') WHERE id = ${open.row.id}`;
    expect(idSet(await Q.questions(null, { appRef: app.id, answered: false }, as(reader.id)))).toEqual(idSet(no));
  });
});

describe('#4428 acceptances 7-8: the asker pull', () => {
  it('7: askedByMe lists the session\'s own questions; answeredSince excludes earlier and retracted answers', async () => {
    await createDbWorkerAttribution(db, writer.id, 'worker-ada');
    const mine1 = await asWorker('worker-ada', () => ask(logA.row.id, simple({ tier: 'ANSWERED' })));
    const mine2 = await asWorker('worker-ada', () => ask(logA.row.id, simple({ tier: 'ANSWERED' })));
    const mine3 = await asWorker('worker-ada', () => ask(logA.row.id, simple({ tier: 'ANSWERED' })));
    // Asked by another person: the same user would also count as the asker (the existing rule).
    const notMine = await ask(logA.row.id, simple(), holger.id);
    await answerAt(mine1.row.id, holger.id, '2026-10-01T00:00:00.000Z');
    await answerAt(mine2.row.id, holger.id, '2026-10-10T00:00:00.000Z');
    await answerAt(mine3.row.id, holger.id, '2026-10-12T00:00:00.000Z');
    await retractAt(mine3.row.id, holger.id, '2026-10-13T00:00:00.000Z');

    const own = await asWorker('worker-ada', () => Q.questions(null, { appRef: app.id, askedByMe: true }, as(writer.id)));
    expect(idSet(own)).toEqual([mine1, mine2, mine3].map((v) => v.row.id).sort());
    expect(ids(own)).not.toContain(notMine.row.id);

    const since = await asWorker('worker-ada', () => Q.questions(null,
      { appRef: app.id, askedByMe: true, answeredSince: '2026-10-10T00:00:00.000Z' }, as(writer.id)));
    expect(ids(since)).toEqual([mine2.row.id]);
    const exactlyAt = await asWorker('worker-ada', () => Q.questions(null,
      { appRef: app.id, answeredSince: '2026-10-11T00:00:00.000Z' }, as(writer.id)));
    expect(exactlyAt.total).toBe(0);
  });

  it('7: a bare App key bound to the asking worker\'s session is not the asker (no person behind the request)', async () => {
    await createDbWorkerAttribution(db, writer.id, 'worker-ada');
    await asWorker('worker-ada', () => ask(logA.row.id));
    const key = { db, appId: app.id, roles: ['ADMIN'] } as Context;
    const page = await asWorker('worker-ada', () => Q.questions(null, { logRef: logA.row.id, askedByMe: true }, key));
    expect(page.total).toBe(0);
  });

  it('askedByWorkerRef and askedByAppRef filter on who asked', async () => {
    // #5280: the fixture's worker id is not id-shaped, so the filter names it by URN, and the reader must take part in its App.
    await createDbWorkerAttribution(db, writer.id, 'worker-ada');
    const ada = await db.worker.findUniqueOrThrow({ where: { id: 'worker-ada' }, select: { slug: true, appId: true, app: { select: { urn: true } } } });
    await db.appMember.create({ data: { appId: ada.appId, userId: reader.id, role: 'member' } });
    const adaUrn = `hrn:worker:${ada.app.urn}:${ada.slug}`;
    const w = await asWorker('worker-ada', () => ask(logA.row.id));
    await ask(logA.row.id);
    expect(ids(await Q.questions(null, { appRef: app.id, askedByWorkerRef: adaUrn }, as(reader.id)))).toEqual([w.row.id]);
    expect((await Q.questions(null, { appRef: app.id, askedByWorkerRef: `hrn:worker:${ada.app.urn}:nobody` }, as(reader.id))).total).toBe(0);
    expect((await Q.questions(null, { appRef: app.id, askedByAppRef: generateId() }, as(reader.id))).total).toBe(0);
  });

  it('8: an hdr_app_ key principal asks in a memory of its App, reads the question, and finds it by askedByMe', async () => {
    await db.memory.update({ where: { id: memA.id }, data: { class: 'app' } });
    const key = { db, appId: app.id, appKeyId: generateId(), roles: ['ADMIN'] } as Context;
    const asked = await M.askQuestion(null, { logRef: logA.row.id, input: simple() }, key);
    const read = await Q.question(null, { ref: asked.row.id }, key);
    expect(read?.row.id).toBe(asked.row.id);
    const mine = await Q.questions(null, { appRef: app.id, askedByMe: true }, key);
    expect(ids(mine)).toEqual([asked.row.id]);
  });
});

describe('#4428 acceptance 9: sorts and paging', () => {
  it('PRIORITY_DESC, ASKED_AT_ASC/DESC and ANSWERED_AT_DESC, with stable pages', async () => {
    const low = await ask(logA.row.id, simple({ priority: 'LOW' }));
    const urgent = await ask(logA.row.id, simple({ priority: 'URGENT' }));
    const high1 = await ask(logA.row.id, simple({ priority: 'HIGH' }));
    const high2 = await ask(logA.row.id, simple({ priority: 'HIGH' }));
    const normal = await ask(logA.row.id, simple({ priority: 'NORMAL', tier: 'ANSWERED' }));
    const unanswered = [low, urgent, high1, high2];
    const earlier = await ask(logA.row.id, simple({ priority: 'NORMAL', tier: 'ANSWERED' }));
    await answerAt(normal.row.id, holger.id, '2026-10-20T00:00:00.000Z');
    await answerAt(earlier.row.id, holger.id, '2026-10-15T00:00:00.000Z');
    const withAsked = async (sort: string, extra: Record<string, unknown> = {}) =>
      ids(await Q.questions(null, { appRef: app.id, sort, ...extra }, as(reader.id)));
    // Newest ask first inside a priority: high2 was asked after high1.
    expect(await withAsked('PRIORITY_DESC')).toEqual([urgent, high2, high1, earlier, normal, low].map((v) => v.row.id));
    // Asked-at order follows the stored askedAt; equal instants fall to n.
    const desc = await withAsked('ASKED_AT_DESC');
    const asc = await withAsked('ASKED_AT_ASC');
    expect(desc.slice().reverse()).toEqual(asc);
    expect(new Set(desc)).toEqual(new Set([...unanswered, normal, earlier].map((v) => v.row.id)));
    const answeredOrder = await withAsked('ANSWERED_AT_DESC');
    // Most recently answered first (a reversed comparator would put `earlier` first): normal (Oct 20), earlier (Oct 15), then the unanswered.
    expect(answeredOrder.slice(0, 2)).toEqual([normal.row.id, earlier.row.id]);
    expect(answeredOrder.slice(2).sort()).toEqual(unanswered.map((v) => v.row.id).sort());
    // Two pages of two plus one cover every question exactly once.
    const p1 = await withAsked('PRIORITY_DESC', { limit: 2, offset: 0 });
    const p2 = await withAsked('PRIORITY_DESC', { limit: 2, offset: 2 });
    const p3 = await withAsked('PRIORITY_DESC', { limit: 2, offset: 4 });
    expect([...p1, ...p2, ...p3]).toEqual(await withAsked('PRIORITY_DESC'));
  });
});

describe('#4428 acceptance 10: the evaluation cap', () => {
  it('an appRef list and a logRef list over the cap refuse QUESTION_LOG_TOO_LARGE_FOR_FILTER', async () => {
    await ask(logA.row.id);
    await ask(logA.row.id);
    await ask(logA.row.id);
    const spy = vi.spyOn(questionsModule.questionListBounds, 'cap').mockReturnValue(2);
    try {
      expect(await codeOf(Q.questions(null, { appRef: app.id }, as(reader.id)))).toBe('QUESTION_LOG_TOO_LARGE_FOR_FILTER');
      expect(await codeOf(Q.questions(null, { logRef: logA.row.id }, as(reader.id)))).toBe('QUESTION_LOG_TOO_LARGE_FOR_FILTER');
    } finally {
      spy.mockRestore();
    }
    expect((await Q.questions(null, { appRef: app.id }, as(reader.id))).total).toBe(3);
  });
});

describe('#4428 acceptance 11: questionLogs', () => {
  it('lists the readable logs of an App with their memory; one memory; unreadable and unknown are []', async () => {
    const all = await Q.questionLogs(null, { appRef: app.id }, as(admin.id));
    expect(all.map((v: any) => v.row.id).sort()).toEqual([logA.row.id, logB.row.id].sort());
    expect(all.map((v: any) => L.memoryId(v, {}, as())).sort()).toEqual([memA.id, memB.id].sort());
    const mine = await Q.questionLogs(null, { appRef: app.id }, as(reader.id));
    expect(mine.map((v: any) => v.row.id)).toEqual([logA.row.id]);
    expect(await Q.questionLogs(null, { appRef: generateId() }, as(reader.id))).toEqual([]);
    expect((await Q.questionLogs(null, { memoryRef: memA.id }, as(reader.id))).map((v: any) => v.row.id)).toEqual([logA.row.id]);
    expect(await Q.questionLogs(null, { memoryRef: memB.id }, as(reader.id))).toEqual([]);
    expect(await Q.questionLogs(null, { memoryRef: generateId() }, as(reader.id))).toEqual([]);
    expect(await Q.questionLogs(null, { memoryRef: memA.id }, as(outsider.id))).toEqual([]);
    expect(await codeOf(Q.questionLogs(null, { appRef: app.id, memoryRef: memA.id }, as(reader.id)))).toBe('BAD_USER_INPUT');
    expect(await codeOf(Q.questionLogs(null, {}, as(reader.id)))).toBe('BAD_USER_INPUT');
    void orgId; void org2Id;
  });

  it('refuses past the log cap instead of truncating, and answers at exactly the cap', async () => {
    const spy = vi.spyOn(questionsModule.questionListBounds, 'logCap').mockReturnValue(2);
    try {
      expect((await Q.questionLogs(null, { appRef: app.id }, as(admin.id))).length).toBe(2);
      const memC = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'team-c' }, as());
      await M.createQuestionLog(null, { memoryRef: memC.id, loc: 'questions', defaultDeciders: [admin.id] }, as());
      await db.memory.update({ where: { id: memC.id }, data: { appId: app.id, class: 'app', visibility: null } });
      expect(await codeOf(Q.questionLogs(null, { appRef: app.id }, as(admin.id)))).toBe('QUESTION_LOG_TOO_LARGE_FOR_FILTER');
    } finally { spy.mockRestore(); }
  });
});
