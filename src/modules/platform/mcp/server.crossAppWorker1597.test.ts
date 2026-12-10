/** #1597: no-App name discovery is bounded by existing bind authority, never a fallback for ID/URN. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../lib/workerSignature.js';
import { composeWorkerUrn } from '../../../shared/lib/entityRef/workerUrn.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
const M = resolvers.Mutation as any;
let user: { id: string; githubId: number | null; githubUsername: string | null };
let other: { id: string };
let appA: { id: string; urn: string; name: string };
let appB: typeof appA;
let hiddenApp: typeof appA;
let agentId: string;
const ctx = (appId?: string): Context => ({ db, userId: user.id, appId, roles: ['READER'] });
const start = (workerRef: string, c: Context = ctx(), extra = {}) =>
  M.startSession({}, { input: { id: generateId(), tool: 'vitest', workerRef, ...extra } }, c);
async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try { await p; } catch (e) { expect(e).toBeInstanceOf(GraphQLError); return e as GraphQLError; }
  throw new Error('expected refusal');
}
async function worker(app: typeof appA, name = 'Iris', extra = {}) {
  const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId, name,
    slug: `w-${generateId().slice(-8)}`, role: 'server-engineer', ...extra } });
  return { ...w, urn: composeWorkerUrn(app.urn, w.slug) };
}
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(async () => {
  await cleanDb(db);
  const suffix = generateId();
  user = await db.user.create({ data: { githubId: 1597001, githubUsername: `driver-${suffix}`, roles: ['READER'] } });
  other = await db.user.create({ data: { githubId: 1597002, githubUsername: `holder-${suffix}`, handle: `holder-${suffix}`, roles: ['READER'] } });
  const org = await db.organization.create({ data: { name: 'Allowed', urn: `allowed-${suffix}.example` } });
  const foreign = await db.organization.create({ data: { name: 'Hidden', urn: `hidden-${suffix}.example` } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'CONTRIBUTOR' } });
  agentId = (await db.agent.create({ data: { organizationId: org.id, name: 'Builder', urn: `${org.urn}:builder`,
    personaRole: 'server-engineer', visibility: 'ORGANIZATION' } })).id;
  await serveAgentBootPrompt(db, agentId, 'Work as {{worker.name}}.');
  // #1148: personal-App bind controls need a qualified owner and a live subscription.
  await db.orgMember.create({ data: { organizationId: org.id, userId: other.id, role: 'READER' } });
  await db.agentSubscription.create({ data: { userId: other.id, agentId, activatedAt: new Date('2020-01-01') } });
  appA = await db.app.create({ data: { organizationId: org.id, name: 'Alpha', urn: `${org.urn}:alpha` } });
  appB = await db.app.create({ data: { organizationId: org.id, name: 'Beta', urn: `${org.urn}:beta` } });
  hiddenApp = await db.app.create({ data: { organizationId: foreign.id, name: 'Hidden app', urn: `${foreign.urn}:hidden` } });
  await db.appAgent.createMany({ data: [appA, appB, hiddenApp].map(a => ({ appId: a.id, agentId })) });
});
describe('cross-App bare-name bind (#1597)', () => {
  it('binds the unique authorized match using DB case comparison', async () => {
    const w = await worker(appA, 'Iris_%');
    await worker(appB, 'IrisXY');
    const session = await start('  iRiS_%  ');
    expect(session).toMatchObject({ workerId: w.id, appId: appA.id, agentId, userId: user.id });
    expect((await db.worker.findUniqueOrThrow({ where: { id: w.id } })).heldByUserId).toBe(user.id);
  });
  it('refuses ambiguity with both authorized identities and no session or hold writes', async () => {
    const a = await worker(appA, 'Iris'); const b = await worker(appB, 'IRIS', { heldByUserId: other.id, heldAt: new Date() });
    const before = await db.session.count();
    const e = await refusal(start('iris'));
    expect(e.extensions.code).toBe('SESSION_WORKER_NAME_AMBIGUOUS');
    expect(e.extensions.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a.id, name: a.name, urn: a.urn, role: 'server-engineer', app: expect.objectContaining({ id: appA.id, urn: `hrn:app:${appA.urn}` }), holder: null }),
      expect.objectContaining({ id: b.id, name: b.name, app: expect.objectContaining({ id: appB.id }), holder: expect.objectContaining({ id: other.id }) }),
    ]));
    expect(e.extensions.candidates).toHaveLength(2);
    expect(await db.session.count()).toBe(before);
    expect((await db.worker.findUniqueOrThrow({ where: { id: a.id } })).heldByUserId).toBeNull();
  });
  it('hidden same-name workers neither create ambiguity nor appear in refusal', async () => {
    const hidden = await worker(hiddenApp); const a = await worker(appA);
    expect((await start('Iris')).workerId).toBe(a.id);
    await worker(appB);
    const e = await refusal(start('Iris'));
    expect(e.extensions.candidates).toHaveLength(2);
    expect(JSON.stringify(e.extensions)).not.toContain(hidden.id);
    expect(e.message).not.toContain(hiddenApp.urn);
  });
  it('hidden-only and absent names have identical refusal envelopes', async () => {
    const w = await worker(hiddenApp);
    const first = await refusal(start('Iris'));
    await db.worker.delete({ where: { id: w.id } });
    const second = await refusal(start('Iris'));
    expect({ message: first.message, extensions: first.extensions }).toEqual({ message: second.message, extensions: second.extensions });
    expect(first.extensions.code).toBe('WORKER_NOT_FOUND');
  });
  it('excludes retired workers and dead Apps before choosing the match', async () => {
    await worker(appB, 'Iris', { retiredAt: new Date() }); const a = await worker(appA);
    expect((await start('Iris')).workerId).toBe(a.id);
    await db.worker.updateMany({ where: { appId: appB.id }, data: { retiredAt: null } });
    await db.app.update({ where: { id: appB.id }, data: { uninstalledAt: new Date() } });
    expect((await start('Iris', ctx(), { force: true })).workerId).toBe(a.id);
    await db.app.update({ where: { id: appB.id }, data: { uninstalledAt: null, deletedAt: new Date() } });
    expect((await start('Iris', ctx(), { force: true })).workerId).toBe(a.id);
  });
  it('keeps selected-App name lookup authoritative without cross-App fallback', async () => {
    const b = await worker(appB);
    expect((await refusal(start('Iris', ctx(appA.id)))).extensions.code).toBe('WORKER_NOT_FOUND');
    expect((await start('Iris', ctx(appB.id))).workerId).toBe(b.id);
  });
  it('preserves shape dispatch and the unique-match hold refusal', async () => {
    await worker(appA, 'hrn:worker:malformed');
    expect((await refusal(start('hrn:worker:malformed'))).extensions.code).toBe('WORKER_NOT_FOUND');
    await worker(appA, 'Iris', { heldByUserId: other.id, heldAt: new Date() });
    expect((await refusal(start('Iris'))).extensions.code).toBe('WORKER_HELD');
  });
  it('does not discover workers for a caller without a user or App credential', async () => {
    await worker(appA);
    expect((await refusal(start('Iris', { db, roles: ['READER'] } as Context))).extensions.code).toBe('WORKER_NOT_FOUND');
  });
  it('does not choose an unheld user-owned worker for an ordinary App member', async () => {
    const own = await db.app.create({ data: { ownerUserId: other.id, name: 'Solo', urn: `solo-${generateId()}:team` } });
    await db.appMember.create({ data: { appId: own.id, userId: user.id, role: 'member' } });
    await worker(own); const a = await worker(appA);
    expect((await start('Iris')).workerId).toBe(a.id);
  });
  it('includes an already-held user-owned worker after its holder is demoted to ordinary membership', async () => {
    const own = await db.app.create({ data: { ownerUserId: other.id, name: 'Solo', urn: `solo-${generateId()}:team` } });
    await db.appAgent.create({ data: { appId: own.id, agentId } });
    await db.appMember.create({ data: { appId: own.id, userId: user.id, role: 'owner' } });
    const held = await worker(own, 'Iris', { heldByUserId: user.id, heldAt: new Date() });
    await db.appMember.update({ where: { appId_userId: { appId: own.id, userId: user.id } }, data: { role: 'member' } });
    expect((await start('Iris')).workerId).toBe(held.id);
    expect((await db.worker.findUniqueOrThrow({ where: { id: held.id } })).heldByUserId).toBe(user.id);
  });
  it('direct and actual MCP ambiguity include an already-held user-owned match without claiming its namesake', async () => {
    const own = await db.app.create({ data: { ownerUserId: other.id, name: 'Solo', urn: `solo-${generateId()}:team` } });
    await db.appAgent.create({ data: { appId: own.id, agentId } });
    await db.appMember.create({ data: { appId: own.id, userId: user.id, role: 'owner' } });
    const held = await worker(own, 'Iris', { heldByUserId: user.id, heldAt: new Date() });
    await db.appMember.update({ where: { appId_userId: { appId: own.id, userId: user.id } }, data: { role: 'member' } });
    const a = await worker(appA);
    // Both explicit memberships keep MCP authentication in its multi-App
    // state; otherwise the existing auth resolver selects the sole member App.
    await db.appMember.create({ data: { appId: appA.id, userId: user.id, role: 'member' } });
    const e = await refusal(start('Iris'));
    expect(e.extensions.code).toBe('SESSION_WORKER_NAME_AMBIGUOUS');
    expect(e.extensions.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: held.id }), expect.objectContaining({ id: a.id }),
    ]));
    // #3082: the MCP half (the transport answering this ambiguity) is gone: MCP refuses every worker bind, pinned in
    // server.mcpTeamCut3082.test.ts. The held identity is still not claimed by the refused direct start:
    expect(await db.session.count()).toBe(0);
    expect((await db.worker.findUniqueOrThrow({ where: { id: held.id } })).heldByUserId).toBe(user.id);
    expect((await db.worker.findUniqueOrThrow({ where: { id: a.id } })).heldByUserId).toBeNull();
  });
  it('App-membership alone admits org Apps but org READER alone does not', async () => {
    await db.orgMember.updateMany({ where: { userId: user.id }, data: { role: 'READER' } });
    await db.appMember.create({ data: { appId: appA.id, userId: user.id, role: 'reader' } });
    const a = await worker(appA); await worker(appB);
    expect((await start('Iris')).workerId).toBe(a.id);
  });
  it('includes a user-owned App for its owner and owner-role manager', async () => {
    const own = await db.app.create({ data: { ownerUserId: other.id, name: 'Solo', urn: `solo-${generateId()}:team` } });
    await db.appAgent.create({ data: { appId: own.id, agentId } });
    await db.appMember.create({ data: { appId: own.id, userId: user.id, role: 'owner' } });
    const w = await worker(own);
    expect((await start('Iris')).workerId).toBe(w.id);
  });
  it('platform administrators retain the existing org-App bind audience', async () => {
    const w = await worker(hiddenApp);
    expect((await start('Iris', { ...ctx(), roles: ['ADMIN'] })).workerId).toBe(w.id);
  });
  it('does not enumerate through impersonation or a headless run', async () => {
    const w = await worker(appA);
    for (const extra of [{ impersonation: { orgId: (await db.app.findUniqueOrThrow({ where: { id: appA.id } })).organizationId! } }, { clientId: 'run:synthetic' }]) {
      const e = await refusal(start('Iris', { ...ctx(), ...extra } as Context));
      expect(e.extensions.code).toBe('WORKER_NOT_FOUND');
      expect(JSON.stringify(e.extensions)).not.toContain(w.id);
    }
  });
  it('propagates candidate-query failures instead of reporting no match', async () => {
    vi.spyOn(db.app, 'findMany').mockRejectedValueOnce(new Error('candidate db unavailable'));
    await expect(start('Iris')).rejects.toThrow('candidate db unavailable');
  });
  // #3082: 'actual MCP transport binds a unique name' and 'actual MCP ambiguity lists both candidates' were deleted: MCP no longer
  // binds a worker (server.mcpTeamCut3082.test.ts pins the refusal); the same name rules are pinned above through GraphQL startSession.
});
