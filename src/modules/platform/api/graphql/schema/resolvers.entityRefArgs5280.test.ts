/**
 * #5280 (deferred from #4998, Refs #775): eight Query/Mutation arguments that named a ref-able entity by primary key only
 * now take `<entity>Ref`, resolved PK or URN through the entity's helper (hrn:node:hadronmemory.com:specs:cor:api:140:01).
 * Gate rulings: a HARD rename, no alias. Binding (hrn:node:hadronmemory.com:specs:cor:api:140:03): on the three `questions`
 * filters a ref that names nothing and a ref the caller may not read give byte-identical answers, the worker through the
 * readable resolver; a malformed relative URN keeps URN_NOT_QUALIFIED. The config mutations and `recoveryEdges` keep their
 * own gates.
 *
 * Guard mutants (each turns a pin below red):
 * - the SDL rename reverted: pin 1.
 * - questions: assigneeFilterId's resolve replaced by the raw ref: pin 2 (URN arm).
 * - askerWorkerFilterId: resolveReadableWorkerRef replaced by resolveWorkerRef (no read gate): pin 3b.
 * - askerWorkerFilterId: the shape check removed: pin 4 (worker row).
 * - askerAppFilterId: the canReadApp gate removed: pin 3b. resolveAppRef given includeDeleted (a deleted App matches): pin 3c.
 * - askerAppFilterId: the App key's own-App branch removed, or widened to any App key: pin 3d.
 * - foldFilterMiss: UrnNotQualifiedError folded into NOTHING: pin 4.
 * - recoveryEdges: the URN arm dropped (ids only): pin 5. The edge refs resolved before the memory gate: pin 5 (stranger).
 * - loadAiConfigByRef: the URN arm reads by id only: pin 6; its concealing read replaced by an ungated URN lookup: pin 6b.
 * - setAppChatbotAiConfig: the own-App check dropped for a URN: pin 7.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError, buildASTSchema, parse, type GraphQLObjectType } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { runAsActor } from '../../../../../shared/lib/requestActor.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { emitEdgeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { composeAiConfigUrn } from '../../../lib/entityRef/aiConfigRef.js';
import { composeWorkerUrnV2 } from '../../../../../shared/lib/urn.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../lib/workerSignature.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const as = (userId: string, extra: Partial<Context> = {}): Context => ({ db, userId, roles: [], ...extra });

const codeOf = async (p: Promise<unknown>): Promise<string> => {
  try { await p; return 'NO_ERROR'; } catch (e) {
    if (e instanceof GraphQLError) return String(e.extensions.code);
    return String((e as { code?: string }).code ?? (e as Error).constructor.name);
  }
};

describe('1: the SDL names the eight references <entity>Ref, with no alias', () => {
  const schema = buildASTSchema(parse(typeDefs as string), { assumeValidSDL: true });
  const argsOf = (type: 'Query' | 'Mutation', field: string) =>
    (schema.getType(type) as GraphQLObjectType).getFields()[field]!.args.map((a) => a.name);
  it.each([
    ['Query', 'recoveryEdges', 'edgeRefs', 'edgeIds'],
    ['Query', 'questions', 'assigneeRef', 'assigneeId'],
    ['Query', 'questions', 'askedByWorkerRef', 'askedByWorkerId'],
    ['Query', 'questions', 'askedByAppRef', 'askedByAppId'],
    ['Mutation', 'updateAiServiceConfig', 'ref', 'id'],
    ['Mutation', 'testAiServiceConfig', 'ref', 'id'],
    ['Mutation', 'deleteAiServiceConfig', 'ref', 'id'],
    ['Mutation', 'setAppChatbotAiConfig', 'configRef', 'configId'],
  ] as const)('%s.%s takes %s, not %s', (type, field, now, was) => {
    const args = argsOf(type, field);
    expect(args).toContain(now);
    expect(args).not.toContain(was);
  });
});

// ── The questions filters ────────────────────────────────────────────────────

let org: { id: string; urn: string };
let foreignOrg: { id: string; urn: string };
let admin: string, reader: string, assignee: string, stranger: string;
let app: { id: string; urn: string };
let foreignApp: { id: string; urn: string };
let worker: { id: string; urn: string };
let foreignWorker: { id: string; urn: string };
let memoryId: string;
let logId: string;

async function mkWorker(a: { id: string; urn: string }, ownerOrg: string, slug: string) {
  const agent = await db.agent.create({ data: { organizationId: ownerOrg, name: `Agent ${slug}`, urn: `${a.urn.split(':')[0]}:${slug}-role` } });
  await db.appAgent.create({ data: { appId: a.id, agentId: agent.id } });
  const id = generateId();
  await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, id, appId: a.id, agentId: agent.id, name: slug, slug } });
  const [root, appSlug] = a.urn.split(':') as [string, string];
  return { id, urn: composeWorkerUrnV2(root, appSlug, slug) };
}

async function seed() {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'Refs', urn: 'refs5280.example' } });
  foreignOrg = await db.organization.create({ data: { id: generateId(), name: 'Elsewhere', urn: 'elsewhere5280.example' } });
  admin = (await db.user.create({ data: { handle: 'r5280-admin' } })).id;
  reader = (await db.user.create({ data: { handle: 'r5280-reader' } })).id;
  assignee = (await db.user.create({ data: { handle: 'r5280-assignee' } })).id;
  stranger = (await db.user.create({ data: { handle: 'r5280-stranger' } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin, role: 'ADMIN' },
    { organizationId: org.id, userId: reader, role: 'READER' },
    { organizationId: org.id, userId: assignee, role: 'CONTRIBUTOR' },
    { organizationId: foreignOrg.id, userId: stranger, role: 'ADMIN' },
  ] });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'refs5280.example:team' } });
  // A worker is read by the App's participants: the reader is one of this App's, never of the foreign App's.
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  foreignApp = await db.app.create({ data: { id: generateId(), organizationId: foreignOrg.id, name: 'Other', urn: 'elsewhere5280.example:other' } });
  worker = await mkWorker(app, org.id, 'ada');
  foreignWorker = await mkWorker(foreignApp, foreignOrg.id, 'bea');
  memoryId = (await M.createMemory(null, { orgRef: org.id, name: 'qs' }, as(admin))).id;
  logId = (await M.createQuestionLog(null, { memoryRef: memoryId, loc: 'questions', defaultDeciders: [admin, assignee] }, as(admin))).row.id;
}

const input = (extra: Record<string, unknown> = {}) => ({ title: 'Ship it?', yesno: true, recommendation: { key: 'yes', reason: 'ready' }, ...extra });
const ask = (ctx: Context, extra: Record<string, unknown> = {}) => M.askQuestion(null, { logRef: logId, input: input(extra) }, ctx);
const list = (args: Record<string, unknown>, userId = reader) => Q.questions(null, { logRef: logId, ...args }, as(userId));
const ids = (page: { items: Array<{ row: { id: string } }> }) => page.items.map((v) => v.row.id);

describe('2-4: the questions filters', () => {
  let byWorker: string, byApp: string, byForeignWorker: string, byForeignApp: string, assigned: string;
  beforeEach(async () => {
    await seed();
    byWorker = (await runAsActor({ workerId: worker.id, agentId: null }, () => ask(as(admin)))).row.id;
    byApp = (await ask(as(admin, { appId: app.id }))).row.id;
    // A question the reader CAN read, asked through an App and a worker the reader may NOT read: the filter must still
    // answer as if those refs named nothing.
    byForeignWorker = (await runAsActor({ workerId: foreignWorker.id, agentId: null }, () => ask(as(admin)))).row.id;
    byForeignApp = (await ask(as(admin, { appId: foreignApp.id }))).row.id;
    assigned = (await ask(as(admin), { assignee })).row.id;
  });

  it('2: assigneeRef takes the user id or hrn:user:<handle>, the same answer', async () => {
    const byId = await list({ assigneeRef: assignee });
    expect(ids(byId)).toEqual([assigned]);
    expect(await list({ assigneeRef: 'hrn:user:r5280-assignee' })).toEqual(byId);
  });

  it('3: askedByWorkerRef and askedByAppRef take the id or the URN, the same answer', async () => {
    const w = await list({ askedByWorkerRef: worker.id });
    expect(ids(w)).toEqual([byWorker]);
    expect(await list({ askedByWorkerRef: worker.urn })).toEqual(w);
    const a = await list({ askedByAppRef: app.id });
    expect(ids(a)).toEqual([byApp]);
    expect(await list({ askedByAppRef: `hrn:app:${app.urn}` })).toEqual(a);
  });

  it('3b: a ref naming nothing and a ref the caller may not read give byte-identical answers (worker, App, user)', async () => {
    // The caller reads both foreign-asked questions: the unfiltered list holds them.
    expect(ids(await list({}))).toEqual(expect.arrayContaining([byForeignWorker, byForeignApp]));
    const empty = JSON.stringify({ items: [], total: 0 });
    const cases: Array<[string, string, string]> = [
      ['askedByWorkerRef', foreignWorker.urn, 'hrn:worker:elsewhere5280.example:other:nobody'],
      ['askedByWorkerRef', foreignWorker.id, generateId()],
      ['askedByAppRef', `hrn:app:${foreignApp.urn}`, 'hrn:app:elsewhere5280.example:nothing'],
      ['askedByAppRef', foreignApp.id, generateId()],
      ['assigneeRef', stranger, generateId()],
      ['assigneeRef', 'hrn:user:r5280-stranger', 'hrn:user:r5280-nobody'],
    ];
    for (const [arg, unreadable, missing] of cases) {
      const a = JSON.stringify(await list({ [arg]: unreadable }));
      const b = JSON.stringify(await list({ [arg]: missing }));
      expect({ arg, unreadable: a }).toEqual({ arg, unreadable: empty });
      expect({ arg, missing: b }).toEqual({ arg, missing: empty });
    }
    // Once the reader may read the foreign App and its worker, the same refs match: the emptiness above is the read gate.
    await db.orgMember.create({ data: { organizationId: foreignOrg.id, userId: reader, role: 'READER' } });
    await db.appMember.create({ data: { appId: foreignApp.id, userId: reader, role: 'member' } });
    expect(ids(await list({ askedByWorkerRef: foreignWorker.urn }))).toEqual([byForeignWorker]);
    expect(ids(await list({ askedByAppRef: foreignApp.id }))).toEqual([byForeignApp]);
  });

  it('3d: an App key filters by its own App (the own-App branch: canReadApp needs a user)', async () => {
    // Local P3-2 at 15d1959b. The App key reads the log once its memory is attached to the App.
    await db.memory.update({ where: { id: memoryId }, data: { appId: app.id, class: 'app', visibility: null } });
    const key = { db, appId: app.id, appKeyId: generateId(), roles: [] } as Context; // no platform role: canReadApp alone would refuse
    const all = ids(await Q.questions(null, { logRef: logId }, key));
    expect(all).toContain(byApp);
    expect(ids(await Q.questions(null, { logRef: logId, askedByAppRef: app.id }, key))).toEqual([byApp]);
    expect(ids(await Q.questions(null, { logRef: logId, askedByAppRef: `hrn:app:${app.urn}` }, key))).toEqual([byApp]);
    // SEC10 F1: the arm is the key's OWN App only. The key reads the question a foreign App asked, but naming that App
    // answers exactly as a missing one.
    expect(all).toContain(byForeignApp);
    const empty = JSON.stringify({ items: [], total: 0 });
    expect(JSON.stringify(await Q.questions(null, { logRef: logId, askedByAppRef: foreignApp.id }, key))).toBe(empty);
    expect(JSON.stringify(await Q.questions(null, { logRef: logId, askedByAppRef: generateId() }, key))).toBe(empty);
  });

  it('3c: a retired worker still filters by id and URN; a soft-deleted App names nothing, as an absent one', async () => {
    // Blind F2 at 15d1959b: retirement keeps the worker resolvable (workerRef.ts), so its questions stay filterable.
    await db.worker.update({ where: { id: worker.id }, data: { retiredAt: new Date() } });
    expect(ids(await list({ askedByWorkerRef: worker.id }))).toEqual([byWorker]);
    expect(ids(await list({ askedByWorkerRef: worker.urn }))).toEqual([byWorker]);
    // A soft-deleted App is not-found on every read door (cor:api:140:03), so its id and URN match nothing: the stated change
    // from main's raw id compare (0.79.0 note).
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    const empty = JSON.stringify({ items: [], total: 0 });
    expect(JSON.stringify(await list({ askedByAppRef: app.id }))).toBe(empty);
    expect(JSON.stringify(await list({ askedByAppRef: `hrn:app:${app.urn}` }))).toBe(empty);
  });

  it('4: a malformed ref keeps URN_NOT_QUALIFIED on each filter', async () => {
    for (const arg of ['assigneeRef', 'askedByWorkerRef', 'askedByAppRef']) {
      for (const ref of ['acme:', 'hrn:']) {
        expect({ arg, ref, code: await codeOf(list({ [arg]: ref })) }).toEqual({ arg, ref, code: 'URN_NOT_QUALIFIED' });
      }
    }
    // A worker ref that is no worker URN at all (here a relative App-and-slug pair) is refused by shape, not folded.
    expect(await codeOf(list({ askedByWorkerRef: 'team:ada' }))).toBe('URN_NOT_QUALIFIED');
  });
});

// ── recoveryEdges(edgeRefs:) ─────────────────────────────────────────────────

describe('5: recoveryEdges(edgeRefs:) takes edge ids and edge URNs', () => {
  it('a URN restricts as its id does; a URN naming no edge is absent; a malformed one is URN_NOT_QUALIFIED', async () => {
    await seed();
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    const hub = await db.node.create({ data: { memoryId, loc: 'hub', name: 'hub' } });
    const one = await db.node.create({ data: { memoryId, loc: 'one', name: 'one' } });
    const two = await db.node.create({ data: { memoryId, loc: 'two', name: 'two' } });
    const e1 = await db.edge.create({ data: { memoryId, sourceId: hub.id, targetId: one.id, loc: 'hub:to:one' } });
    await db.edge.create({ data: { memoryId, sourceId: hub.id, targetId: two.id, loc: 'hub:to:two' } });
    const ctx = as(admin);
    const byId = await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [e1.id] }, ctx);
    expect(byId.items.map((i: { id: string }) => i.id)).toEqual([e1.id]);
    const urn = emitEdgeUrnV2(memory.urn, e1.loc);
    expect(await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [urn] }, ctx)).toEqual(byId);
    expect(await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [urn, emitEdgeUrnV2(memory.urn, 'hub:to:nowhere')] }, ctx)).toEqual(byId);
    expect(await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [emitEdgeUrnV2(memory.urn, 'hub:to:nowhere')] }, ctx))
      .toEqual({ total: 0, items: [] });
    expect(await codeOf(Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: ['hub'] }, ctx))).toBe('URN_NOT_QUALIFIED');
    // Local P3-1 at 15d1959b: the edge refs resolve AFTER the memory gate, so a caller who may not recover the memory meets
    // the memory refusal, never the shape refusal of a ref it sent.
    expect(await codeOf(Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: ['hub'] }, as(stranger)))).toBe('MEMORY_NOT_FOUND');
  });
});

// ── The AI config mutations ──────────────────────────────────────────────────

describe('6-7: the config mutations take the id or the hrn:aiconf: URN', () => {
  let configId: string, configUrn: string, foreignUrn: string;
  beforeEach(async () => {
    await seed();
    configId = (await db.aiServiceConfig.create({ data: { id: generateId(), name: 'fast', provider: 'openai', model: 'm', apiKeyEncrypted: encryptToken('k'), organizationId: org.id } })).id;
    configUrn = composeAiConfigUrn({ kind: 'org', urn: org.urn }, 'fast')!;
    await db.aiServiceConfig.create({ data: { id: generateId(), name: 'fast', provider: 'openai', model: 'm', apiKeyEncrypted: encryptToken('k'), organizationId: foreignOrg.id } });
    foreignUrn = composeAiConfigUrn({ kind: 'org', urn: foreignOrg.urn }, 'fast')!;
  });

  it('6: update and delete resolve the URN; an unknown URN is AiServiceConfigNotFoundError', async () => {
    const updated = await M.updateAiServiceConfig(null, { ref: configUrn, model: 'm2' }, as(admin));
    expect(updated).toMatchObject({ id: configId, model: 'm2' });
    expect(await codeOf(M.updateAiServiceConfig(null, { ref: 'hrn:aiconf:refs5280.example:org:nothing', model: 'x' }, as(admin))))
      .toBe('AiServiceConfigNotFoundError');
    expect(await codeOf(M.testAiServiceConfig(null, { ref: 'hrn:aiconf:refs5280.example:org:nothing' }, as(admin))))
      .toBe('AiServiceConfigNotFoundError');
    expect(await M.deleteAiServiceConfig(null, { ref: configUrn }, as(admin))).toBe(true);
    expect(await db.aiServiceConfig.findUnique({ where: { id: configId } })).toBeNull();
  });

  it('6b: another owner\'s config by URN answers exactly as a missing one, on all three', async () => {
    for (const [name, call] of [
      ['update', (ref: string) => M.updateAiServiceConfig(null, { ref, model: 'x' }, as(admin))],
      ['test', (ref: string) => M.testAiServiceConfig(null, { ref }, as(admin))],
      ['delete', (ref: string) => M.deleteAiServiceConfig(null, { ref }, as(admin))],
    ] as const) {
      const foreign = await codeOf(call(foreignUrn));
      const missing = await codeOf(call('hrn:aiconf:elsewhere5280.example:org:nothing'));
      expect({ name, foreign }).toEqual({ name, foreign: 'AiServiceConfigNotFoundError' });
      expect({ name, missing }).toEqual({ name, missing: 'AiServiceConfigNotFoundError' });
    }
    expect(await db.aiServiceConfig.count({ where: { organizationId: foreignOrg.id, model: 'm' } })).toBe(1);
  });

  it('7: setAppChatbotAiConfig(configRef:) takes the App\'s own config by URN; another owner\'s is not-found', async () => {
    const own = await db.aiServiceConfig.create({ data: { id: generateId(), name: 'chat', provider: 'openai', model: 'm', apiKeyEncrypted: encryptToken('k'), appId: app.id } });
    const ownUrn = composeAiConfigUrn({ kind: 'app', urn: app.urn }, 'chat')!;
    await db.appMember.create({ data: { appId: app.id, userId: admin, role: 'owner' } });
    const set = await M.setAppChatbotAiConfig(null, { appRef: app.id, configRef: ownUrn }, as(admin));
    expect(set.chatbotAiConfigId).toBe(own.id);
    expect(await codeOf(M.setAppChatbotAiConfig(null, { appRef: app.id, configRef: configUrn }, as(admin)))).toBe('AiServiceConfigNotFoundError');
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id } })).chatbotAiConfigId).toBe(own.id);
  });
});
