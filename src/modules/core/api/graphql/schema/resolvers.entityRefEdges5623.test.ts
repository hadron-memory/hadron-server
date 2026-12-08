/**
 * #5623 (pins for the #5605 / #5280 refusal and edge paths; Refs #5280, #5605). Test-only: no production change.
 * Specs: hrn:node:hadronmemory.com:specs:cor:api:140:01 and :03.
 *
 * Guard mutants (each turns the named pin red; all pins pass on main):
 * - questions: foldFilterMiss's `ambiguousNamesNothing: true` flipped to false: pin 1.
 * - aiConfigRef.resolveAiConfigByUrn: the name-resolution miss rethrown (the catch always throws): pin 2.
 * - loadAiConfigByRef: the URN arm reading through resolveAiConfigByUrn (no read gate) instead of readAiServiceConfigByUrn: pin 4.
 * Pins 3 and 5 are behaviour pins with no named mutant: dropping edgeRestriction's `includeDeleted` is EQUIVALENT (the recovery SQL
 * lists live edges only, so a deleted edge is absent either way), and pin 5 holds the existing rename-alias path.
 *
 * Item 1 is pinned on the App filter, the one filter whose ref can be an ambiguous LEGACY URN. The assignee filter resolves a
 * user by id or `hrn:user:<handle>`, and a handle is unique, so no fixture can make that ref ambiguous; the worker filter has
 * its own WORKER_NOT_FOUND fold (not foldFilterMiss). Both stay static-only, as the issue allows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { emitEdgeUrnV2 } from '../../../../../shared/lib/urnEmit.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { encryptToken } from '../../../../../shared/lib/tokenCrypto.js';
import { composeAiConfigUrn } from '../../../../platform/lib/entityRef/aiConfigRef.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const as = (userId: string): Context => ({ db, userId, roles: [] });
const out = async (p: Promise<unknown>): Promise<string> => {
  try { return 'OK ' + JSON.stringify(await p); } catch (e) {
    if (e instanceof GraphQLError) return String(e.extensions.code);
    return String((e as { code?: string }).code ?? (e as Error).constructor.name);
  }
};

let org: { id: string; urn: string }, admin: string, reader: string, logId: string;
let app: { id: string; urn: string };
beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'E', urn: 'edges5623.example' } });
  admin = (await db.user.create({ data: { handle: 'e5623-admin' } })).id;
  reader = (await db.user.create({ data: { handle: 'e5623-reader' } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin, role: 'ADMIN' },
    { organizationId: org.id, userId: reader, role: 'READER' },
  ] });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Team', urn: 'edges5623.example:team' } });
  const memoryId = (await M.createMemory(null, { orgRef: org.id, name: 'qs' }, as(admin))).id;
  logId = (await M.createQuestionLog(null, { memoryRef: memoryId, loc: 'questions', defaultDeciders: [admin] }, as(admin))).row.id;
});


const empty = JSON.stringify({ items: [], total: 0 });
const list = (args: Record<string, unknown>, userId = admin) => Q.questions(null, { logRef: logId, ...args }, as(userId));

describe('1: an ambiguous legacy App URN on askedByAppRef answers as a ref that names nothing', () => {
  it('is byte-identical to a missing ref, while a unique legacy URN still matches', async () => {
    const legacy = `${org.id}:legacy-shared`;
    const x = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'X', urn: 'edges5623.example:x1', legacyUrn: legacy } });
    const y = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Y', urn: 'edges5623.example:y1', legacyUrn: legacy } });
    const ambiguous = JSON.stringify(await list({ askedByAppRef: legacy }));
    const missing = JSON.stringify(await list({ askedByAppRef: 'hrn:app:edges5623.example:nothing' }));
    expect(missing).toBe(empty);
    expect(ambiguous).toBe(missing);
    // A legacy URN held by ONE App resolves (so the fold above is the ambiguity, not a blanket miss).
    await db.app.update({ where: { id: y.id }, data: { legacyUrn: null } });
    const asked = (await M.askQuestion(null, { logRef: logId, input: { title: 'Ship it?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } } },
      { ...as(admin), appId: x.id })).row.id;
    expect((await list({ askedByAppRef: legacy })).items.map((v: { row: { id: string } }) => v.row.id)).toEqual([asked]);
  });
});

describe('2: setAppChatbotAiConfig(configRef:) with a URN that names nothing answers the one not-found', () => {
  it('unknown name, unknown owner, malformed and ambiguous-owner URNs are all AiServiceConfigNotFoundError', async () => {
    await db.aiServiceConfig.create({ data: { id: generateId(), name: 'chat', provider: 'openai', model: 'm', apiKeyEncrypted: encryptToken('k'), appId: app.id } });
    await db.appMember.create({ data: { appId: app.id, userId: admin, role: 'owner' } });
    const legacy = `${org.id}:legacy-shared`;
    await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'X', urn: 'edges5623.example:x1', legacyUrn: legacy } });
    await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Y', urn: 'edges5623.example:y1', legacyUrn: legacy } });
    const refs = [
      'hrn:aiconf:edges5623.example:app:team:nosuchname', // the owner exists, the name does not
      'hrn:aiconf:edges5623.example:app:nosuchapp:chat', // the owner names nothing
      'hrn:aiconf:edges5623.example:org:nosuchorg-5623:chat', // an owner that names nothing, another kind
      'hrn:aiconf:garbage', // not an aiconf URN shape
      `hrn:aiconf:${org.id}:app:legacy-shared:chat`, // an ambiguous legacy owner
    ];
    for (const configRef of refs) {
      expect({ configRef, code: await out(M.setAppChatbotAiConfig(null, { appRef: app.id, configRef }, as(admin))) })
        .toEqual({ configRef, code: 'AiServiceConfigNotFoundError' });
    }
    expect((await db.app.findUniqueOrThrow({ where: { id: app.id } })).chatbotAiConfigId).toBeNull();
  });
});

describe('3: recoveryEdges(edgeRefs:) names a soft-deleted edge by URN as it does by id', () => {
  // The recovery list holds live edges only (`e.deleted_at IS NULL`), so a deleted edge is absent whether or not the URN
  // resolves with includeDeleted: dropping that option is an EQUIVALENT mutant here and no pin can turn red on it. What is
  // pinned is the answer: a deleted edge named by URN, by id, and an unknown URN all answer the same empty page.
  it('answers the same empty page as an unknown URN', async () => {
    const memoryId = (await db.memory.findFirstOrThrow({ where: { organizationId: org.id } })).id;
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    const a = await db.node.create({ data: { memoryId, loc: 'a', name: 'a' } });
    const b = await db.node.create({ data: { memoryId, loc: 'b', name: 'b' } });
    const live = await db.edge.create({ data: { memoryId, sourceId: a.id, targetId: b.id, loc: 'a:to:b' } });
    const gone = await db.edge.create({ data: { memoryId, sourceId: b.id, targetId: a.id, loc: 'b:to:a', deletedAt: new Date() } });
    const ctx = as(admin);
    const none = { total: 0, items: [] };
    expect(await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [gone.id] }, ctx)).toEqual(none);
    expect(await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [emitEdgeUrnV2(memory.urn, gone.loc)] }, ctx)).toEqual(none);
    expect(await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [emitEdgeUrnV2(memory.urn, 'no:such:edge')] }, ctx)).toEqual(none);
    // Named beside a live edge, the deleted one adds nothing and does not refuse the call.
    const both = await Q.recoveryEdges({}, { memoryRef: memoryId, edgeRefs: [emitEdgeUrnV2(memory.urn, gone.loc), live.id] }, ctx);
    expect(both.items.map((i: { id: string }) => i.id)).toEqual([live.id]);
  });
});

describe('4: a caller who can READ but not MANAGE a config', () => {
  it('by id is FORBIDDEN, by URN (padded or not) is the not-found a missing config gets', async () => {
    const cfg = await db.aiServiceConfig.create({ data: { id: generateId(), name: 'fast', provider: 'openai', model: 'm', apiKeyEncrypted: encryptToken('k'), organizationId: org.id } });
    const urn = composeAiConfigUrn({ kind: 'org', urn: org.urn }, 'fast')!;
    const missing = 'hrn:aiconf:edges5623.example:org:nothing';
    for (const [name, call] of [
      ['update', (ref: string) => M.updateAiServiceConfig(null, { ref, model: 'z' }, as(reader))],
      ['delete', (ref: string) => M.deleteAiServiceConfig(null, { ref }, as(reader))],
    ] as const) {
      expect({ name, byId: await out(call(cfg.id)) }).toEqual({ name, byId: 'FORBIDDEN' });
      for (const ref of [urn, ` ${urn} `, missing]) {
        expect({ name, ref, code: await out(call(ref)) }).toEqual({ name, ref, code: 'AiServiceConfigNotFoundError' });
      }
    }
    expect((await db.aiServiceConfig.findUniqueOrThrow({ where: { id: cfg.id } })).model).toBe('m');
  });

  it('a whitespace-padded URN resolves as the bare one for a manager', async () => {
    const cfg = await db.aiServiceConfig.create({ data: { id: generateId(), name: 'fast', provider: 'openai', model: 'm', apiKeyEncrypted: encryptToken('k'), organizationId: org.id } });
    const urn = composeAiConfigUrn({ kind: 'org', urn: org.urn }, 'fast')!;
    expect(await M.updateAiServiceConfig(null, { ref: ` ${urn} `, model: 'm2' }, as(admin))).toMatchObject({ id: cfg.id, model: 'm2' });
  });
});

describe('5: a renamed App\'s old URN still names it on askedByAppRef', () => {
  it('the old URN matches the questions the App asked', async () => {
    const asked = (await M.askQuestion(null, { logRef: logId, input: { title: 'Ship it?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } } },
      { ...as(admin), appId: app.id })).row.id;
    const old = 'edges5623.example:team-before';
    await db.urnAlias.create({ data: { reason: 'RENAME', entityType: 'APP', entityId: app.id, urn: old } });
    for (const ref of [`hrn:app:${old}`, `hrn:app:${app.urn}`]) {
      expect({ ref, ids: (await list({ askedByAppRef: ref })).items.map((v: { row: { id: string } }) => v.row.id) }).toEqual({ ref, ids: [asked] });
    }
  });
});
