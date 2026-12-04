/**
 * #5506 (owner limits; Holger's answer A on cor:acl:150:02): the bytes of a user's files in their personal memory made under an Agent
 * (`memories.user_memory_of_agent_id` set, `user_id` set) count toward THAT USER's `assetBytes`, not toward the Agent's organization (or the
 * person who owns the Agent). The count and every door that judges it read the ONE counts-for owner (`countsFor.ts`, #5434); the stored owner
 * (`organization_id` / `owner_user_id`) is unchanged.
 *
 * RED on main: the count and every door judge these bytes against the stored owner.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { reloadOwnerDefaultLimitsForTests } from '../../../auth/lib/ownerLimits/defaults.js';
import { OWNER_LIMIT_KEYS } from '../../../auth/lib/ownerLimits/keys.js';
import { countsForOwnerOf, type CountsForRow } from '../../../auth/lib/ownerLimits/countsFor.js';
import { checkAssetBytesHeadroom, lockMemoryOwner } from '../../lib/asset/ownerBytes.js';
import { isOrgAdminFor as isAdminFor } from '../../api/graphql/schema/resolvers.helpers.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import type { OwnerRef } from '../../../auth/lib/owner.js';
import { beginAssetUploadV2 } from './beginAssetUpload.js';
import { completeAssetUpload } from './completeAssetUpload.js';
import { restoreAsset } from './restoreAsset.js';

const headObjectMock = vi.hoisted(() => vi.fn());
vi.mock('../../integrations/objectstore/index.js', () => ({
  mintPutUrl: vi.fn().mockResolvedValue('https://r2.example/presigned-put'),
  headObject: headObjectMock,
  deleteObject: vi.fn().mockResolvedValue(undefined),
  copyObject: vi.fn().mockResolvedValue(undefined),
  readObjectPrefix: vi.fn().mockResolvedValue(Buffer.from('%PDF-1.7\n')),
  mintGetUrl: vi.fn().mockResolvedValue('https://bucket/presigned-get'),
  getObjectStoreBucket: vi.fn().mockReturnValue('test-bucket'),
}));
vi.mock('../../lib/scanClient.js', () => ({ isScanConfigured: vi.fn().mockReturnValue(false), scanUrl: vi.fn() }));
vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** The transfer mutation's own input type, so a fixture that names a field the mutation does not take fails `tsc`. */
type TransferArgs = Parameters<typeof resolvers.Mutation.transferMemoryOwnership>[1];
const KB = 1024;
const limits = (value: unknown) => reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: JSON.stringify(value) });
const settle = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as { extensions?: Record<string, unknown>; message: string });
const used = (owner: OwnerRef) => OWNER_LIMIT_KEYS.assetBytes.count(db, owner);
const limitWhere = (owner: OwnerRef) => ('userId' in owner ? { ownerUserId: owner.userId } : { organizationId: owner.organizationId });
/** Put an owner exactly at its `assetBytes` limit (room for `room` more bytes). */
async function cap(owner: OwnerRef, room = 0n) {
  await db.ownerLimit.create({ data: { id: generateId(), ...limitWhere(owner), key: 'assetBytes', limitValue: (await used(owner)) + room, sourceType: 'manual', sourceId: generateId(), note: 't' } });
}
const asset = (memoryId: string, sizeBytes: number, over: Partial<Prisma.AssetUncheckedCreateInput> = {}) =>
  db.asset.create({
    data: {
      id: generateId(), memoryId, filename: 'f.pdf', mimeType: 'application/pdf', sizeBytes,
      storageKey: `k/${generateId()}.pdf`, scanStatus: 'CLEAN', uploadedBy: u, ...over,
    },
  });
const mem = (data: Omit<Prisma.MemoryUncheckedCreateInput, 'id' | 'vectorIndexEnabled'>) => db.memory.create({ data: { id: generateId(), vectorIndexEnabled: false, ...data } }).then((m) => m.id);
const begin = (memoryId: string, size: number, userId = u) =>
  beginAssetUploadV2(db, { userId }, { memoryId, filename: 'a.pdf', mimeType: 'application/pdf', sizeBytes: size, uploadIntent: 'USER' });
const complete = (uploadId: string, size: number, userId = u) => {
  headObjectMock.mockResolvedValue({ exists: true, contentLength: size, contentType: 'application/pdf' });
  return completeAssetUpload(db, { userId }, { uploadId });
};

let u: string, v: string, x: string, orgId: string, orgUrn: string;
let agentId: string, userAgentId: string, appId: string, userAppId: string;
let pm: string; // u's personal memory under the org's Agent (stored owner: the organization)
let pmUserAgent: string; // u's personal memory under an Agent that person x owns (stored owner: x)
let mU: string; // u's own free-standing personal memory
let mO: string; // an organization knowledge memory
let mV: string; // v's per-Agent memory (another user)
let mApp: string; // an organization App's team space (class app)
let mUserApp: string; // a user-owned App's team space (owner x)
let mSession: string; // an App session memory: user_memory_of_agent_id set but no user_id (counts for its stored owner)

beforeEach(async () => {
  await cleanDb(db);
  limits({});
  vi.clearAllMocks();
  const person = async (n: string) => (await db.user.create({ data: { id: generateId(), handle: `ab5506-${n}`, email: `ab5506-${n}@example.test`, roles: ['READER'] } })).id;
  [u, v, x] = [await person('u'), await person('v'), await person('x')];
  orgUrn = 'ab5506-org';
  orgId = (await db.organization.create({ data: { id: generateId(), name: 'ab5506', urn: orgUrn } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: u, role: 'OWNER' } });
  await db.orgMember.create({ data: { organizationId: orgId, userId: v, role: 'READER' } });
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'A1', urn: `${orgUrn}:a1`, organizationId: orgId } })).id;
  userAgentId = (await db.agent.create({ data: { id: generateId(), name: 'UA', urn: 'ab5506-x:ua', ownerUserId: x } })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'App', urn: `${orgUrn}::app` } })).id;
  userAppId = (await db.app.create({ data: { id: generateId(), ownerUserId: x, name: 'UApp', urn: 'ab5506-x::uapp' } })).id;
  pm = await mem({ name: 'pm', urn: `${orgUrn}:pm`, class: 'personal', userId: u, organizationId: orgId, userMemoryOfAgentId: agentId });
  pmUserAgent = await mem({ name: 'pmua', urn: 'ab5506-x:pmua', class: 'personal', userId: u, ownerUserId: x, userMemoryOfAgentId: userAgentId });
  mU = await mem({ name: 'mu', urn: 'ab5506-u:mu', class: 'personal', userId: u, ownerUserId: u });
  mO = await mem({ name: 'mo', urn: `${orgUrn}:mo`, class: 'knowledge', organizationId: orgId, visibility: 'ORGANIZATION' });
  mV = await mem({ name: 'mv', urn: `${orgUrn}:mv`, class: 'personal', userId: v, organizationId: orgId, userMemoryOfAgentId: agentId });
  mApp = await mem({ name: 'mapp', urn: `${orgUrn}:mapp`, class: 'app', appId, organizationId: orgId, visibility: null });
  mUserApp = await mem({ name: 'muapp', urn: 'ab5506-x:muapp', class: 'app', appId: userAppId, ownerUserId: x, visibility: null });
  mSession = await mem({ name: 'msess', urn: `${orgUrn}:msess`, class: 'app', appId, organizationId: orgId, userMemoryOfAgentId: agentId, visibility: null });
});
afterEach(() => { reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: '' }); });

describe('#5506 the count', () => {
  // One file per memory, each a distinct power of two, so every sum names exactly which memories it counted.
  const SIZES = () => ({ pm: 1, pmUserAgent: 2, mU: 4, mO: 8, mV: 16, mApp: 32, mUserApp: 64, mSession: 128 });
  beforeEach(async () => {
    const ids = { pm, pmUserAgent, mU, mO, mV, mApp, mUserApp, mSession };
    for (const [k, size] of Object.entries(SIZES())) await asset(ids[k as keyof typeof ids], size * KB);
  });

  it('a user\'s per-Agent memory counts for the user, whoever owns the Agent; the organization counts its own memories only', async () => {
    expect(await used({ userId: u })).toBe(BigInt((1 + 2 + 4) * KB)); // pm, pmUserAgent, mU
    expect(await used({ userId: v })).toBe(BigInt(16 * KB)); // mV
    expect(await used({ organizationId: orgId })).toBe(BigInt((8 + 32 + 128) * KB)); // mO, mApp, mSession (no user_id: stored owner)
    expect(await used({ userId: x })).toBe(BigInt(64 * KB)); // mUserApp only: the Agent's owner does not pay for u's files
  });

  it('the SQL count and the row-level owner agree on every memory shape (one table, both forms)', async () => {
    const owners: OwnerRef[] = [{ organizationId: orgId }, { userId: u }, { userId: v }, { userId: x }];
    const rows = await db.memory.findMany({ select: { id: true, organizationId: true, ownerUserId: true, userId: true, userMemoryOfAgentId: true } });
    const sizeOf = Object.fromEntries((await db.asset.findMany({ select: { memoryId: true, sizeBytes: true } })).map((a) => [a.memoryId, BigInt(a.sizeBytes)]));
    const key = (o: OwnerRef | null) => (o === null ? 'none' : 'userId' in o ? `u:${o.userId}` : `o:${o.organizationId}`);
    for (const owner of owners) {
      const expected = rows.filter((r) => key(countsForOwnerOf(r)) === key(owner)).reduce((s, r) => s + (sizeOf[r.id] ?? 0n), 0n);
      expect(await used(owner), key(owner)).toBe(expected);
    }
    expect(rows).toHaveLength(8); // CONTROL: every shape is in the table
  });

  it('the stored owner is unchanged: a per-Agent memory still names the Agent\'s organization (or the Agent\'s owner)', async () => {
    expect(await db.memory.findUniqueOrThrow({ where: { id: pm }, select: { organizationId: true, ownerUserId: true } })).toEqual({ organizationId: orgId, ownerUserId: null });
    expect(await db.memory.findUniqueOrThrow({ where: { id: pmUserAgent }, select: { organizationId: true, ownerUserId: true } })).toEqual({ organizationId: null, ownerUserId: x });
  });
});

describe('#5506 the row-level owner fails closed on an unselected column', () => {
  it('a row read without user_id or user_memory_of_agent_id is refused, never read as "not a per-Agent memory"', () => {
    const stored = { organizationId: orgId, ownerUserId: null };
    expect(() => countsForOwnerOf(stored as unknown as CountsForRow)).toThrow(/counts-for/);
    expect(() => countsForOwnerOf({ ...stored, userId: u } as unknown as CountsForRow)).toThrow(/counts-for/);
    expect(() => countsForOwnerOf({ ...stored, userMemoryOfAgentId: agentId } as unknown as CountsForRow)).toThrow(/counts-for/);
    // CONTROL: explicit nulls are a selected answer.
    expect(countsForOwnerOf({ ...stored, userId: null, userMemoryOfAgentId: null })).toEqual({ organizationId: orgId });
  });

  it('lockMemoryOwner reads the counts-for owner under its lock', async () => {
    const read = (id: string) => db.$transaction((tx) => lockMemoryOwner(tx, id));
    expect(await read(pm)).toEqual({ found: true, owner: { userId: u } });
    expect(await read(pmUserAgent)).toEqual({ found: true, owner: { userId: u } });
    expect(await read(mSession)).toEqual({ found: true, owner: { organizationId: orgId } });
    expect(await read(mO)).toEqual({ found: true, owner: { organizationId: orgId } });
  });
});

describe('#5506 the doors refuse the user at the user\'s limit, and never the organization for the user\'s files', () => {
  it('begin: a user at their assetBytes limit is refused an upload into their per-Agent memory, with the user\'s form', async () => {
    await asset(pm, 100 * KB);
    await cap({ userId: u });
    const refused = await settle(begin(pm, 10 * KB));
    expect(refused).toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes', ownerType: 'user' } });
  });

  it('begin: an organization at its limit does not refuse the user\'s upload into the user\'s per-Agent memory', async () => {
    await asset(mO, 100 * KB);
    await cap({ organizationId: orgId });
    await expect(begin(pm, 10 * KB)).resolves.toMatchObject({ uploadId: expect.any(String) });
    // CONTROL: the organization's own memory is refused.
    expect(await settle(begin(mO, 10 * KB))).toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', ownerType: 'organization' } });
  });

  it('complete: the final check under the lock judges the user, not the organization', async () => {
    const ticket = await begin(pm, 10 * KB);
    await cap({ organizationId: orgId });
    await expect(complete(ticket.uploadId, 10 * KB)).resolves.toMatchObject({ id: expect.any(String) });
    const second = await begin(pm, 10 * KB);
    await cap({ userId: u });
    expect(await settle(complete(second.uploadId, 10 * KB))).toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', ownerType: 'user' } });
  });

  it('restore: an un-delete in the per-Agent memory judges the user', async () => {
    headObjectMock.mockResolvedValue({ exists: true, contentLength: 10 * KB, contentType: 'application/pdf' });
    const gone = await asset(pm, 10 * KB, { deletedAt: new Date() });
    await cap({ organizationId: orgId });
    await expect(restoreAsset(db, { userId: u }, { assetId: gone.id }, isAdminFor)).resolves.toMatchObject({ id: gone.id, deletedAt: null });
    const gone2 = await asset(pm, 10 * KB, { deletedAt: new Date() });
    await cap({ userId: u });
    expect(await settle(restoreAsset(db, { userId: u }, { assetId: gone2.id }, isAdminFor)))
      .toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', ownerType: 'user' } });
  });

  it('the rule is memory-shaped: an organization owner\'s upload into u\'s per-Agent memory counts for u, not for the uploader', async () => {
    await asset(pm, 10 * KB, { uploadedBy: v });
    expect(await used({ userId: u })).toBe(BigInt(10 * KB));
    expect(await used({ userId: v })).toBe(0n);
    expect(await used({ organizationId: orgId })).toBe(0n);
  });

  it('the early check (begin and hadron_store_file) judges the user', async () => {
    await cap({ organizationId: orgId });
    await expect(checkAssetBytesHeadroom(db, pm, 10 * KB, { userId: u })).resolves.toBeUndefined();
    await cap({ userId: u });
    expect(await settle(checkAssetBytesHeadroom(db, pm, 10 * KB, { userId: u }))).toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', ownerType: 'user' } });
  });
});

describe('#5506 transfer: the receiving owner\'s figure is the counts-for figure, on either kind of receiver', () => {
  const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });
  const transfer = (args: TransferArgs, userId = u) => resolvers.Mutation.transferMemoryOwnership(null, args, ctx(userId));

  it('an organization receiving a memory is not charged for a user\'s per-Agent files it only stores', async () => {
    await asset(pm, 600 * KB); // stored under the organization, counts for u
    await asset(mU, 400 * KB); // the memory u moves into the organization
    // The organization's own files are 0 bytes; its limit is 500 KB. Counting u's per-Agent 600 KB against it would refuse the move.
    await db.ownerLimit.create({ data: { id: generateId(), organizationId: orgId, key: 'assetBytes', limitValue: BigInt(500 * KB), sourceType: 'manual', sourceId: generateId(), note: 't' } });
    const r = await transfer({ memoryRef: mU, orgRef: orgId, targetClass: 'knowledge' });
    expect(r).toMatchObject({ applied: true });
    expect(await used({ organizationId: orgId })).toBe(BigInt(400 * KB));
    expect(await used({ userId: u })).toBe(BigInt(600 * KB)); // the source's figure dropped by the moved bytes
  });

  it('a user receiving a memory is judged with their per-Agent files counted', async () => {
    const src = await mem({ name: 'src', urn: `${orgUrn}:src`, class: 'knowledge', organizationId: orgId, visibility: 'ORGANIZATION' });
    await asset(src, 400 * KB);
    await asset(pm, 600 * KB); // counts for u
    await db.ownerLimit.create({ data: { id: generateId(), ownerUserId: u, key: 'assetBytes', limitValue: BigInt(800 * KB), sourceType: 'manual', sourceId: generateId(), note: 't' } });
    const refused = await settle(transfer({ memoryRef: src, userRef: u, targetClass: 'private' }));
    expect(refused).toMatchObject({ extensions: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes', ownerType: 'user' } });
    expect((await db.memory.findUniqueOrThrow({ where: { id: src } })).organizationId).toBe(orgId);
  });

  it('dryRun: a user receiving a memory sees the limit blocker with their per-Agent files counted', async () => {
    const src = await mem({ name: 'src', urn: `${orgUrn}:src`, class: 'knowledge', organizationId: orgId, visibility: 'ORGANIZATION' });
    await asset(src, 400 * KB);
    await asset(pm, 600 * KB); // counts for u
    await db.ownerLimit.create({ data: { id: generateId(), ownerUserId: u, key: 'assetBytes', limitValue: BigInt(800 * KB), sourceType: 'manual', sourceId: generateId(), note: 't' } });
    const plan = await transfer({ memoryRef: src, userRef: u, targetClass: 'private', dryRun: true }) as { blockers: Array<{ code: string }> };
    expect(plan.blockers).toEqual([expect.objectContaining({ code: 'OWNER_LIMIT_REACHED' })]);
    expect((await db.memory.findUniqueOrThrow({ where: { id: src } })).organizationId).toBe(orgId);
  });

  it('dryRun: an organization destination with a personal targetClass is judged as the organization, never as a user named by its id', async () => {
    await asset(mO, 10 * KB); // #5542 item 2: an organization knowledge memory, which reaches the limit line with no Agent-scope blocker
    const org2 = (await db.organization.create({ data: { id: generateId(), name: 'ab5506-2', urn: 'ab5506-org2' } })).id;
    await db.orgMember.create({ data: { organizationId: org2, userId: u, role: 'ADMIN' } });
    await cap({ organizationId: org2 });
    const plan = await transfer({ memoryRef: mO, orgRef: org2, targetClass: 'personal', dryRun: true }) as { blockers: Array<{ code: string }> };
    expect(plan.blockers.map((b) => b.code)).toContain('MEMORY_TRANSFER_CLASS_REQUIRED'); // CONTROL: the shape is refused on apply
    expect(plan.blockers.map((b) => b.code)).toContain('OWNER_LIMIT_REACHED'); // the organization's limit, not a user's that does not exist
  });

  it('a per-Agent memory itself cannot be transferred (the preview refuses it before any limit is read)', async () => {
    await asset(pm, 10 * KB);
    const org2 = (await db.organization.create({ data: { id: generateId(), name: 'ab5506-2', urn: 'ab5506-org2' } })).id;
    await db.orgMember.create({ data: { organizationId: org2, userId: u, role: 'ADMIN' } });
    const refused = await settle(transfer({ memoryRef: pm, orgRef: org2, targetClass: 'knowledge' }));
    expect(refused).toMatchObject({ extensions: { code: 'MEMORY_TRANSFER_DEPENDENTS' } });
    expect(refused?.message).toMatch(/Agent scope/);
    expect((await db.memory.findUniqueOrThrow({ where: { id: pm } })).organizationId).toBe(orgId);
  });
});
