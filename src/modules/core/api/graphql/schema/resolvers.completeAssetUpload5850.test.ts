/**
 * #5850 (the N5 follow-up of #5773): `completeAssetUpload` keeps the caller's principal after the OWNER's Agent subscription
 * is revoked (cor:acl:010:02, cor:acl:020:01). The GraphQL door passes `{ ...projectAuthContext(ctx), userId }` to the
 * controller; the memory write gate inside it (`requireCurrentAssetMemoryWrite`) judges that projection. Each case below stages
 * a VALID upload (a real ticket, the object store answering, a matching PDF) so the call reaches that gate and nothing before
 * it refuses:
 *   - the direct owner (no session, no binding) completes, and the Asset row persists;
 *   - a session-bound caller, a refused-binding caller, a request-session caller and a run-named client are refused
 *     PERMISSION_DENIED and no Asset row, no object promotion survives.
 * Test only: no behaviour changes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { recordUpload } from '../../../lib/asset/uploadRegistry.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const headObjectMock = vi.hoisted(() => vi.fn());
const deleteObjectMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const copyObjectMock = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
const readObjectPrefixMock = vi.hoisted(() => vi.fn().mockResolvedValue(Buffer.from('%PDF-1.7\n')));
vi.mock('../../../integrations/objectstore/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../integrations/objectstore/index.js')>()),
  headObject: headObjectMock,
  deleteObject: deleteObjectMock,
  copyObject: copyObjectMock,
  readObjectPrefix: readObjectPrefixMock,
}));
vi.mock('../../../lib/scanClient.js', () => ({ isScanConfigured: vi.fn().mockReturnValue(false), scanUrl: vi.fn() }));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let ownerId: string, appId: string, memoryId: string;
beforeEach(async () => {
  await cleanDb(db);
  headObjectMock.mockReset().mockResolvedValue({ exists: true, contentLength: 123, contentType: 'application/pdf' });
  deleteObjectMock.mockClear(); copyObjectMock.mockClear(); readObjectPrefixMock.mockClear();
  const org = await db.organization.create({ data: { id: generateId(), name: 'complete upload org', urn: 'complete-upload-5850' } });
  const owner = await db.user.create({ data: { handle: 'completeowner5850' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:agent`, name: 'agent' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:app`, name: 'app', appAgents: { create: { agentId: agent.id } } } });
  const memory = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:personal`, name: 'personal', class: 'personal', userId: owner.id, appId: app.id, userMemoryOfAgentId: agent.id, acceptsUploads: true } });
  // The owner's Agent subscription is REVOKED: the direct owner still writes (the owner rule), a caller carrying a session or a
  // refused binding does not (the subscription is what the binding would have needed).
  await db.agentSubscription.create({ data: { userId: owner.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  ownerId = owner.id; appId = app.id; memoryId = memory.id;
});

/** A real ticket for a valid PDF upload by the owner, so the call reaches the memory gate. */
function stage() {
  const uploadId = generateId();
  const assetId = generateId();
  recordUpload({
    uploadId, assetId, stagingKey: `staging/${uploadId}.pdf`, storageKey: `final/${assetId}.pdf`, filename: 'proof.pdf', mimeType: 'application/pdf',
    expectedSizeBytes: 123, agentId: null, memoryId, appId, userId: ownerId, uploadIntent: 'USER', expiresAt: Date.now() + 5 * 60 * 1000,
  });
  return { uploadId, assetId };
}
const context = (extra: Partial<Context> = {}): Context => ({ db, userId: ownerId, appId, roles: ['READER'], apiKeyId: generateId(), ...extra });
const complete = (uploadId: string, ctx: Context) => resolvers.Mutation.completeAssetUpload({}, { input: { uploadId } }, ctx);

describe('#5850 completeAssetUpload after the owner\'s Agent subscription is revoked', () => {
  it('CONTROL: the direct owner completes, and the Asset row persists', async () => {
    const { uploadId, assetId } = stage();
    const asset = await complete(uploadId, context());
    expect(asset.id).toBe(assetId);
    expect(await db.asset.findUniqueOrThrow({ where: { id: assetId }, select: { memoryId: true, filename: true, uploadedBy: true } })).toEqual({ memoryId, filename: 'proof.pdf', uploadedBy: ownerId });
    expect(copyObjectMock).toHaveBeenCalledTimes(1);
  });

  it.each(['session', 'refused', 'request-session', 'request-refused', 'run'] as const)('refuses a %s caller at the memory gate: no Asset row, the promoted object is removed', async (kind) => {
    const extra = kind === 'session' ? { sessionId: generateId() } : kind === 'refused' ? { sessionBindingRefused: true } : kind === 'request-session' ? { requestSession: { sessionId: generateId(), refused: false } } : kind === 'request-refused' ? { requestSession: { refused: true } } : { clientId: `run:${generateId()}` };
    const { uploadId, assetId } = stage();
    await expect(complete(uploadId, context(extra))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await db.asset.count({ where: { id: assetId } })).toBe(0);
    expect(await db.asset.count()).toBe(0);
    // REACH: the call got past the ticket, the head, the bytes check and the copy, so the refusal above is the memory gate's, not an earlier one.
    expect(copyObjectMock).toHaveBeenCalledTimes(1);
    expect(deleteObjectMock).toHaveBeenCalledWith(`final/${assetId}.pdf`);
  });
});
