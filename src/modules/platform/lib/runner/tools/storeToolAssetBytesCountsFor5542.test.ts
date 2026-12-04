/**
 * #5542 item 4 (blind F3 remainder of #5506 / PR #5518): `hadron_store_file` is the one door pinned only through its helpers
 * (`checkAssetBytesHeadroom`, `lockMemoryOwner`) and the static inventory in `assetBytesDoors5506.test.ts`. This runs the TOOL: a store
 * into a user's per-Agent memory (stored owner: the organization, counts for the user, #5506) is judged against the USER's `assetBytes`
 * limit, in the user's form, and the organization's limit never refuses it. An organization knowledge memory is the control: there the
 * organization's limit refuses, in the organization's form.
 *
 * Both checks are covered: the early one (no byte written) and the final one under the owner-limit lock (a file lands while the bytes are
 * written). Red on main by absence: no test ran the tool for these two owners.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../core/integrations/objectstore/index.js', () => ({
  putObject: vi.fn().mockResolvedValue(undefined),
  deleteObject: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

import { db } from '../../../../../shared/integrations/db/client.js';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { putObject, deleteObject } from '../../../../core/integrations/objectstore/index.js';
import { runContext } from '../../../jobs/appRunDeps.js';
import { reloadOwnerDefaultLimitsForTests } from '../../../../auth/lib/ownerLimits/defaults.js';
import { OWNER_LIMIT_KEYS } from '../../../../auth/lib/ownerLimits/keys.js';
import type { OwnerRef } from '../../../../auth/lib/owner.js';
import { hadronStoreFile } from '../../../../../composition/lib/runner/tools/index.js';
import type { AppRun } from '../../../../../generated/prisma/index.js';
import type { RunToolContext } from './types.js';
import { testRunAgentId } from '../../../test/runAgent.js';

const ORG_URN = 'store5542-org';
const KB = 1024;

let orgId: string;
let appId: string;
let userId: string;
let pmId: string; // the user's personal memory under the organization's Agent (stored owner: the organization; counts for the user)
let moId: string; // an organization knowledge memory

const used = (owner: OwnerRef) => OWNER_LIMIT_KEYS.assetBytes.count(db, owner);
const limitWhere = (owner: OwnerRef) => ('userId' in owner ? { ownerUserId: owner.userId } : { organizationId: owner.organizationId });
/** Put an owner exactly at its `assetBytes` limit, with room for `room` more bytes. */
async function cap(owner: OwnerRef, room = 0n) {
  await db.ownerLimit.create({ data: { id: generateId(), ...limitWhere(owner), key: 'assetBytes', limitValue: (await used(owner)) + room, sourceType: 'manual', sourceId: generateId(), note: 't' } });
}
const seedFile = (memoryId: string, bytes: number) =>
  db.asset.create({ data: { id: generateId(), memoryId, filename: 's.txt', mimeType: 'text/plain', sizeBytes: bytes, storageKey: `k/${generateId()}.txt`, scanStatus: 'CLEAN' } });

async function mintRun(): Promise<AppRun> {
  return db.appRun.create({
    data: {
      id: generateId(), organizationId: orgId, appId, agentId: await testRunAgentId(db, orgId, appId), userId,
      triggerKind: 'MANUAL', entryNodeUrn: `${ORG_URN}::filestore::flow:entry`, status: 'RUNNING',
    },
  });
}
const toolCtx = (run: AppRun): RunToolContext => ({ log: vi.fn(), db, run, principal: runContext(db, run) });
const store = async (memoryUrn: string, loc: string, bytes: number) =>
  hadronStoreFile.execute(toolCtx(await mintRun()), { urn: `${memoryUrn}:files:${loc}`, filename: `${loc}.txt`, content: 'x'.repeat(bytes) }) as Promise<Record<string, any>>;

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(putObject).mockReset().mockResolvedValue(undefined); // a queued mockImplementationOnce never leaks into the next test
  await cleanDb(db);
  reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: '' });
  orgId = (await db.organization.create({ data: { id: generateId(), name: ORG_URN, urn: ORG_URN } })).id;
  appId = (await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'store-app', urn: `${ORG_URN}::store-app` } })).id;
  userId = (await db.user.create({ data: { handle: `store5542-${generateId().toLowerCase()}` } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'OWNER' } });
  await db.appMember.create({ data: { appId, userId, role: 'member' } });
  const agentId = (await db.agent.create({ data: { id: generateId(), organizationId: orgId, name: 'store-agent', urn: `${ORG_URN}:store-agent` } })).id;
  await db.appAgent.create({ data: { appId, agentId } });
  await db.agentSubscription.create({ data: { userId, agentId, activatedAt: new Date() } }); // the per-Agent memory's write gate
  const mem = (data: Omit<Prisma.MemoryUncheckedCreateInput, 'id' | 'vectorIndexEnabled'>) => db.memory.create({ data: { id: generateId(), vectorIndexEnabled: false, ...data } }).then((m) => m.id);
  pmId = await mem({ name: 'filestore', urn: `${ORG_URN}:filestore`, class: 'personal', userId, organizationId: orgId, userMemoryOfAgentId: agentId, appId });
  moId = await mem({ name: 'orgstore', urn: `${ORG_URN}:orgstore`, class: 'knowledge', organizationId: orgId, visibility: 'ORGANIZATION' });
  await db.agentMemoryItem.create({ data: { agentId, memoryId: moId, role: 'read-write' } }); // the organization memory's write gate
});
afterEach(() => { reloadOwnerDefaultLimitsForTests({ OWNER_DEFAULT_LIMITS: '' }); });

describe('#5542 hadron_store_file judges the counts-for owner of the memory it stores into', () => {
  it('a user at their assetBytes limit is refused a store into their per-Agent memory, in the user\'s form, and nothing is written', async () => {
    await seedFile(pmId, 100 * KB);
    await cap({ userId });
    const out = await store(`${ORG_URN}:filestore`, 'over', 10 * KB);
    expect(out).toMatchObject({ stored: false, error: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes', ownerType: 'user' } });
    expect(putObject).not.toHaveBeenCalled();
    expect(await db.asset.count({ where: { memoryId: pmId } })).toBe(1); // only the seeded file
    expect(await db.node.count({ where: { memoryId: pmId, loc: 'files:over' } })).toBe(0);
  });

  it('an organization at its limit does not refuse the user\'s store into the user\'s per-Agent memory; its own memory is refused (control)', async () => {
    await seedFile(moId, 100 * KB);
    await cap({ organizationId: orgId });
    await expect(store(`${ORG_URN}:filestore`, 'fits', 10 * KB)).resolves.toMatchObject({ stored: true });
    expect(await db.asset.count({ where: { memoryId: pmId, filename: 'fits.txt' } })).toBe(1);
    // CONTROL: the organization's own memory is refused, in the organization's form.
    const refused = await store(`${ORG_URN}:orgstore`, 'over', 10 * KB);
    expect(refused).toMatchObject({ stored: false, error: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes', ownerType: 'organization' } });
  });

  it('the final check under the lock judges the user too: a file landing while the bytes are written refuses the store and removes its object', async () => {
    await cap({ userId }, BigInt(50 * KB)); // room for 50 KB; the early check passes for a 40 KB store
    vi.mocked(putObject).mockImplementationOnce(async () => { await seedFile(pmId, 30 * KB); }); // the other file lands after the early check
    const out = await store(`${ORG_URN}:filestore`, 'parked', 40 * KB);
    expect(out).toMatchObject({ stored: false, error: { code: 'OWNER_LIMIT_REACHED', limitKey: 'assetBytes', ownerType: 'user' } });
    expect(putObject).toHaveBeenCalledOnce();
    expect(deleteObject).toHaveBeenCalledOnce();
    expect(await db.asset.count({ where: { memoryId: pmId, filename: 'parked.txt' } })).toBe(0);
  });
});
