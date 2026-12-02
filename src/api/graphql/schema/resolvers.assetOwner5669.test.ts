import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { resolvers, type Context } from './resolvers.js';
import { typeResolvers } from './resolvers.types.js';
import { runAuthContext } from '../../../lib/auth/runPrincipal.js';

vi.mock('../../../integrations/objectstore/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../integrations/objectstore/index.js')>()),
  mintGetUrl: vi.fn().mockResolvedValue('https://example.test/get'),
  mintPutUrl: vi.fn().mockResolvedValue('https://example.test/put'),
  getObjectStoreBucket: vi.fn().mockReturnValue('test-bucket'),
}));
vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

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
