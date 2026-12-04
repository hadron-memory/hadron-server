import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeResolvers } from '../../../../../composition/api/graphql/schema/resolvers.types.js';
import { runAuthContext } from '../../../../platform/lib/auth/runPrincipal.js';

vi.mock('../../../integrations/objectstore/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../integrations/objectstore/index.js')>()),
  mintGetUrl: vi.fn().mockResolvedValue('https://example.test/get'),
  mintPutUrl: vi.fn().mockResolvedValue('https://example.test/put'),
  headObject: vi.fn().mockResolvedValue({ exists: true }),
  getObjectStoreBucket: vi.fn().mockReturnValue('test-bucket'),
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let ownerId: string, appId: string, memoryId: string, memoryUrn: string, assetId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'asset owner org', urn: 'asset-owner-5669' } });
  const owner = await db.user.create({ data: { handle: 'assetowner5669' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:agent`, name: 'agent' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:app`, name: 'app', appAgents: { create: { agentId: agent.id } } } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:personal`, name: 'personal', class: 'personal', userId: owner.id, appId: app.id, userMemoryOfAgentId: agent.id, acceptsUploads: true } });
  await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  const asset = await db.asset.create({ data: { id: generateId(), memoryId: memory.id, filename: 'proof.pdf', mimeType: 'application/pdf', sizeBytes: 123, storageKey: 'proof.pdf', scanStatus: 'CLEAN', uploadedBy: owner.id } });
  ownerId = owner.id; appId = app.id; memoryId = memory.id; memoryUrn = memory.urn; assetId = asset.id;
});

const context = (extra: Partial<Context> = {}): Context => ({ db, userId: ownerId, appId, roles: ['READER'], apiKeyId: generateId(), ...extra });
describe('#5669 asset gates preserve caller authority', () => {
  it('lets the direct owner list and download after subscription revocation', async () => {
    const ctx = context();
    const page = await resolvers.Query.memoryAssets({}, { memoryRef: memoryId }, ctx);
    expect(page.assets.map((a: { id: string }) => a.id)).toContain(assetId);
    expect((await resolvers.Query.assetDownloadUrl({}, { assetId }, ctx)).url).toBe('https://example.test/get');
    expect((await typeResolvers.Node.asset({ memoryId: 'other-memory', data: { asset: { id: assetId } } }, {}, ctx))?.id).toBe(assetId);
    const ticket = await resolvers.Mutation.beginAssetUploadV2({}, { input: { memoryRef: memoryId, filename: 'new.pdf', mimeType: 'application/pdf', sizeBytes: 123, uploadIntent: 'USER' } }, ctx);
    expect(ticket.putUrl).toBe('https://example.test/put');
  });
  it.each(['session', 'run'] as const)('preserves %s access with an active subscription', async (kind) => {
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    await db.agentSubscription.update({ where: { userId_agentId: { userId: ownerId, agentId: memory.userMemoryOfAgentId! } }, data: { revokedAt: null } });
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, appId, userId: ownerId, agentId: memory.userMemoryOfAgentId, memoryId } });
    const ctx = kind === 'session' ? context({ sessionId }) : { db, ...runAuthContext({ id: generateId(), appId, userId: ownerId, organizationId: memory.organizationId }) } as Context;
    const page = await resolvers.Query.memoryAssets({}, { memoryRef: memoryId }, ctx);
    expect(page.assets.map((a: { id: string }) => a.id)).toContain(assetId);
    expect((await resolvers.Query.assetDownloadUrl({}, { assetId }, ctx)).url).toBe('https://example.test/get');
    const ticket = await resolvers.Mutation.beginAssetUploadV2({}, { input: { memoryRef: memoryId, filename: 'allowed.pdf', mimeType: 'application/pdf', sizeBytes: 123, uploadIntent: 'USER' } }, ctx);
    expect(ticket.putUrl).toBe('https://example.test/put');
    const ref = await resolvers.Mutation.createAssetReferenceNode({}, { input: { assetRef: assetId, nodeUrn: `hrn:node:${memoryUrn}:allowed`, name: 'allowed' } }, ctx);
    expect(ref.loc).toBe('allowed');
  });
  it.each(['session', 'refused', 'request-session', 'request-refused', 'run'] as const)('refuses %s on each asset door after revocation', async (kind) => {
    const extra = kind === 'session' ? { sessionId: generateId() } : kind === 'refused' ? { sessionBindingRefused: true } : kind === 'request-session' ? { requestSession: { sessionId: generateId(), refused: false } } : kind === 'request-refused' ? { requestSession: { refused: true } } : { clientId: `run:${generateId()}` };
    const ctx = context(extra);
    await expect(resolvers.Query.memoryAssets({}, { memoryRef: memoryId }, ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(resolvers.Query.assetDownloadUrl({}, { assetId }, ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await typeResolvers.Node.asset({ memoryId: 'other-memory', data: { asset: { id: assetId } } }, {}, ctx)).toBeNull();
    // #5849: a caller unable to read the memory gets the same refusal as a missing memory.
    await expect(resolvers.Mutation.beginAssetUploadV2({}, { input: { memoryRef: memoryId, filename: 'new.pdf', mimeType: 'application/pdf', sizeBytes: 123, uploadIntent: 'USER' } }, ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(resolvers.Mutation.createAssetReferenceNode({}, { input: { assetRef: assetId, nodeUrn: `hrn:node:${memoryUrn}:ref`, name: 'ref' } }, ctx)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// #5885 (rows 1-8): the cross-memory `Node.asset` read. The parent node sits in a separately readable memory, so the
// asset's own memory is re-gated through `canReadMemory(projectAuthContext(ctx))`. Only the principal and the owner-Agent
// subscription change between rows; the App, memories, owner, installation and asset are constant.
describe('#5885 Node.asset cross-memory: subscription state per principal', () => {
  type State = 'live' | 'revoked' | 'expired' | 'not activated';
  const states: State[] = ['live', 'revoked', 'expired', 'not activated'];
  const setState = async (state: State) => {
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    const data = state === 'live' ? { activatedAt: new Date(), revokedAt: null, expiresAt: null }
      : state === 'revoked' ? { activatedAt: new Date(), revokedAt: new Date(), expiresAt: null }
      : state === 'expired' ? { activatedAt: new Date(Date.now() - 60_000), revokedAt: null, expiresAt: new Date(Date.now() - 1000) }
      : { activatedAt: null, revokedAt: null, expiresAt: null };
    await db.agentSubscription.update({ where: { userId_agentId: { userId: ownerId, agentId: memory.userMemoryOfAgentId! } }, data });
  };
  const parentNode = async (assetRef = assetId) => {
    const parent = await db.memory.create({ data: { id: generateId(), organizationId: (await db.memory.findUniqueOrThrow({ where: { id: memoryId } })).organizationId, urn: `asset-owner-5669:parent-${generateId().slice(-6).toLowerCase()}`, name: 'parent', class: 'knowledge' } });
    expect(parent.id).not.toBe(memoryId); // cross-memory: the same-memory branch skips the second gate
    return { memoryId: parent.id, data: { asset: { id: assetRef } } };
  };
  const principal = async (kind: 'session' | 'run'): Promise<Context> => {
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    if (kind === 'run') return { db, ...runAuthContext({ id: generateId(), appId, userId: ownerId, organizationId: memory.organizationId }) } as Context;
    const sessionId = generateId();
    await db.session.create({ data: { id: sessionId, appId, userId: ownerId, agentId: memory.userMemoryOfAgentId, memoryId } });
    return context({ sessionId });
  };

  it.each(states)('direct owner (verified user key, no binding), subscription %s: asset returned', async (state) => {
    await setState(state);
    expect((await typeResolvers.Node.asset(await parentNode(), {}, context()))?.id).toBe(assetId);
  });

  for (const kind of ['session', 'run'] as const) {
    it.each(states)(`${kind} principal for the owner, matching App, subscription %s`, async (state) => {
      // the live counterpart on the same fixture first: the refusal below is the subscription's, not a missing App/memory/asset
      await setState('live');
      const node = await parentNode();
      const ctx = await principal(kind);
      expect((await typeResolvers.Node.asset(node, {}, ctx))?.id).toBe(assetId);
      await setState(state);
      const got = await typeResolvers.Node.asset(node, {}, ctx);
      if (state === 'live') expect(got?.id).toBe(assetId);
      else expect(got).toBeNull();
    });
  }

  it('controls: another user\'s unreadable asset, a deleted asset and a missing asset all give null', async () => {
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    const other = await db.user.create({ data: { handle: 'assetother5885' } });
    const theirs = await db.memory.create({ data: { id: generateId(), organizationId: memory.organizationId, urn: `asset-owner-5669:theirs`, name: 'theirs', class: 'personal', userId: other.id, appId, userMemoryOfAgentId: memory.userMemoryOfAgentId } });
    const theirAsset = await db.asset.create({ data: { id: generateId(), memoryId: theirs.id, filename: 't.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: 't.pdf', scanStatus: 'CLEAN', uploadedBy: other.id } });
    const gone = await db.asset.create({ data: { id: generateId(), memoryId, filename: 'g.pdf', mimeType: 'application/pdf', sizeBytes: 1, storageKey: 'g.pdf', scanStatus: 'CLEAN', uploadedBy: ownerId, deletedAt: new Date() } });
    expect((await typeResolvers.Node.asset(await parentNode(), {}, context()))?.id).toBe(assetId); // reachable control
    expect(await typeResolvers.Node.asset(await parentNode(theirAsset.id), {}, context())).toBeNull();
    expect(await typeResolvers.Node.asset(await parentNode(gone.id), {}, context())).toBeNull();
    expect(await typeResolvers.Node.asset(await parentNode(generateId()), {}, context())).toBeNull();
  });
});

// #5807 item 3: the three write doors that judge the caller's write or manage authority keep the session binding.
// A subscription-revoked owner is admitted only as the direct owner; a bound or refused session is not that caller.
type BoundKind = 'session' | 'refused' | 'request-session' | 'request-refused';
// The link door re-reads the presented user key in its transaction, so a real key keeps the control and the bound callers
// past that check: the refusals below are the session-binding decision and nothing earlier.
let keyId: string;
const keyedContext = (extra: Partial<Context> = {}): Context => context({ apiKeyId: keyId, ...extra });
const boundContext = (kind: BoundKind): Context => keyedContext(
  kind === 'session' ? { sessionId: generateId() }
    : kind === 'refused' ? { sessionBindingRefused: true }
      : kind === 'request-session' ? { requestSession: { sessionId: generateId(), refused: false } }
        : { requestSession: { refused: true } });
const BOUND_KINDS: BoundKind[] = ['session', 'refused', 'request-session', 'request-refused'];
const assetRow = () => db.asset.findUniqueOrThrow({ where: { id: assetId }, select: { deletedAt: true, publicLinkEnabled: true } });

describe('#5807 asset write doors keep the session binding after subscription revocation', () => {
  beforeEach(async () => {
    keyId = (await db.userApiKey.create({ data: { userId: ownerId, keyHash: generateId(), keyPreview: 'k5807', oauthScopes: [] } })).id;
  });
  describe('softDeleteAsset', () => {
    it('direct owner control: deletes the asset', async () => {
      await resolvers.Mutation.softDeleteAsset({}, { assetId }, keyedContext());
      expect((await assetRow()).deletedAt).not.toBeNull();
    });
    it.each(BOUND_KINDS)('refuses a %s caller and leaves the asset live', async (kind) => {
      await expect(resolvers.Mutation.softDeleteAsset({}, { assetId }, boundContext(kind))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect((await assetRow()).deletedAt).toBeNull();
    });
  });
  describe('restoreAsset', () => {
    const deletedAt = new Date(Date.now() - 60_000);
    it('direct owner control: restores the asset', async () => {
      await db.asset.update({ where: { id: assetId }, data: { deletedAt } });
      await resolvers.Mutation.restoreAsset({}, { assetId }, keyedContext());
      expect((await assetRow()).deletedAt).toBeNull();
    });
    it.each(BOUND_KINDS)('refuses a %s caller and leaves the asset deleted', async (kind) => {
      await db.asset.update({ where: { id: assetId }, data: { deletedAt } });
      await expect(resolvers.Mutation.restoreAsset({}, { assetId }, boundContext(kind))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect((await assetRow()).deletedAt).not.toBeNull();
    });
  });
  describe('setAssetPublicLink (GraphQL)', () => {
    it('direct owner control: switches the link on', async () => {
      await resolvers.Mutation.setAssetPublicLink({}, { assetRef: assetId, enabled: true }, keyedContext());
      expect((await assetRow()).publicLinkEnabled).toBe(true);
    });
    it.each(BOUND_KINDS)('refuses a %s caller and leaves the link off', async (kind) => {
      await expect(resolvers.Mutation.setAssetPublicLink({}, { assetRef: assetId, enabled: true }, boundContext(kind))).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect((await assetRow()).publicLinkEnabled).toBe(false);
    });
  });
});


// #5807 item 4 (#5849, cor:api:140:03): beginAssetUploadV2 judges its read AFTER the write refusal and must keep the caller's
// full principal there. A bound or refused-session owner whose subscription is revoked cannot write and cannot read, so the
// answer is the missing-memory one; a caller who can read but not write keeps PERMISSION_DENIED, which is the proof the
// post-refusal read is reached (an earlier refusal would answer the same thing to both).
describe('#5807 beginAssetUploadV2 post-write-refusal read keeps the caller principal', () => {
  const begin = (ctx: Context, memoryRef = memoryId) => resolvers.Mutation.beginAssetUploadV2({}, { input: { memoryRef, filename: 'x.pdf', mimeType: 'application/pdf', sizeBytes: 123, uploadIntent: 'USER' } }, ctx);
  it.each(BOUND_KINDS)('a %s caller denied write answers NOT_FOUND, as an outsider does', async (kind) => {
    await expect(begin(boundContext(kind))).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'memory not found' });
  });
  it('an outsider answers NOT_FOUND', async () => {
    const outsider = await db.user.create({ data: { handle: 'outsider5807' } });
    await expect(begin({ db, userId: outsider.id, roles: ['READER'], apiKeyId: generateId() })).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'memory not found' });
  });
  it('control: a caller who can read but not write keeps PERMISSION_DENIED', async () => {
    const reader = await db.user.create({ data: { handle: 'reader5807' } });
    const memory = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
    const shared = await db.memory.create({ data: { id: generateId(), organizationId: memory.organizationId, urn: 'asset-owner-5669:shared', name: 'shared', class: 'knowledge', acceptsUploads: true } });
    await db.orgMember.create({ data: { organizationId: memory.organizationId!, userId: reader.id, role: 'READER' } });
    await expect(begin({ db, userId: reader.id, roles: ['READER'], apiKeyId: generateId() }, shared.id)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
