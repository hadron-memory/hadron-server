/**
 * #5978 — `managesApp` / `managesAppBatch` must not admit an `owner`-role AppMember of an ORGANIZATION-owned App
 * whose organization is soft-deleted. The org-admin arm already requires a live organization (`LIVE_ORG_MEMBERSHIP`);
 * the member arm read only `role === 'owner'`, so after the organization's deletion its own admins lost management of
 * the App while an owner-role member outside the organization kept it. The fix makes the two arms of one definition
 * (hrn:node:hadronmemory.com:specs:cor:dmo:050:12) agree; neighbours: cor:api:290:01, cor:dmo:010:04.
 *
 * Pins per door class (Xenophon's CHECKED gate, 2026-12-03): each door admits the member before the soft delete and,
 * after it, answers the member exactly as it answers a stranger. A platform admin still manages; the member may still
 * leave a live App by the self-only arm (a deleted organization's App refuses every removal at its org anchor, before
 * and after this fix); a user-owned App is unaffected. Soft delete is reversible: restoring the organization restores
 * management (pinned too). Holger's ruling QCI (rec A = this fix) is open; only the member-arm pins change if he rules
 * otherwise.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { requestActorStorage, emptyActor } from '../../../../shared/lib/requestActor.js';
import { managesApp, managesAppBatch } from './appManagement.js';
import { installMemoryAudience } from './installMemory.js';
import { resolvers, type Context } from '../../../../composition/api/graphql/schema/resolvers.js';
import { loadViewerManages } from '../../api/graphql/schema/resolvers.appViewerManages.js';
import { resolveGrantManager } from '../../api/graphql/schema/resolvers.grantManage.js';

vi.mock('../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

const M = resolvers.Mutation as any;
const A = (resolvers as any).App;

let orgId: string, appId: string, appUrn: string, otherOrgAppId: string, userAppId: string, agentId: string;
let member: string, stranger: string, platformAdmin: string, userOwner: string, userAppMember: string;

const ctx = (userId: string, roles: string[] = ['READER']): Context => ({ db, userId, roles } as Context);
const appRow = (id: string) => db.app.findUniqueOrThrow({ where: { id }, select: { id: true, organizationId: true, ownerUserId: true } });
const deleteOrg = (id = orgId) => db.organization.update({ where: { id }, data: { deletedAt: new Date() } });
const restoreOrg = (id = orgId) => db.organization.update({ where: { id }, data: { deletedAt: null } });

/** The outcome a door gives: its value, or its error code. */
async function outcome<T>(f: () => Promise<T>): Promise<{ ok: T } | { code: unknown }> {
  try {
    return { ok: await f() };
  } catch (e) {
    return { code: (e as { extensions?: { code?: unknown } }).extensions?.code ?? String(e) };
  }
}

beforeEach(async () => {
  await cleanDb(db);
  const user = async (roles: Array<'READER' | 'ADMIN'> = ['READER']) =>
    (await db.user.create({ data: { handle: `m5978-${generateId().slice(-10)}`, roles } })).id;
  [member, stranger, platformAdmin, userOwner, userAppMember] = await Promise.all([user(), user(), user(['ADMIN']), user(), user()]);
  const org = await db.organization.create({ data: { name: 'Gone', urn: `gone-${generateId()}.example` } });
  orgId = org.id;
  appUrn = `${org.urn}:team`;
  appId = (await db.app.create({ data: { name: 'Team', urn: appUrn, organizationId: orgId } })).id;
  const other = await db.organization.create({ data: { name: 'Live', urn: `live-${generateId()}.example` } });
  otherOrgAppId = (await db.app.create({ data: { name: 'Other', urn: `${other.urn}:team`, organizationId: other.id } })).id;
  userAppId = (await db.app.create({ data: { name: 'Mine', urn: `mine-${generateId()}:mine`, ownerUserId: userOwner } })).id;
  // The member is in neither organization: only the owner-role AppMember row can admit them.
  await db.appMember.create({ data: { appId, userId: member, role: 'owner' } });
  await db.appMember.create({ data: { appId: otherOrgAppId, userId: member, role: 'owner' } });
  await db.appMember.create({ data: { appId: userAppId, userId: userAppMember, role: 'owner' } });
  agentId = (await db.agent.create({ data: { name: 'Agent', urn: `${org.urn}:agent`, organizationId: orgId } })).id;
});

describe('#5978 managesApp and managesAppBatch directly', () => {
  it('an owner-role member manages the App while its organization is live, and not after the soft delete (like a stranger)', async () => {
    const app = await appRow(appId);
    expect(await managesApp(ctx(member), app)).toBe(true);
    expect((await managesAppBatch(ctx(member), [app])).get(appId)).toBe(true);
    await deleteOrg();
    expect(await managesApp(ctx(member), app)).toBe(false);
    expect(await managesApp(ctx(member), app)).toBe(await managesApp(ctx(stranger), app));
    expect((await managesAppBatch(ctx(member), [app])).get(appId)).toBe(false);
  });

  it('the batch judges each App on its own organization: the live org\'s App stays managed in the same call', async () => {
    await deleteOrg();
    const apps = [await appRow(appId), await appRow(otherOrgAppId)];
    const facts = await managesAppBatch(ctx(member), apps);
    expect(facts.get(appId)).toBe(false);
    expect(facts.get(otherOrgAppId)).toBe(true);
    expect(await managesApp(ctx(member), apps[1]!)).toBe(true);
  });

  it('restoring the organization restores the member\'s management (the refusal destroys nothing)', async () => {
    const app = await appRow(appId);
    await deleteOrg();
    expect(await managesApp(ctx(member), app)).toBe(false);
    await restoreOrg();
    expect(await managesApp(ctx(member), app)).toBe(true);
    expect((await managesAppBatch(ctx(member), [app])).get(appId)).toBe(true);
  });

  it('a platform admin still manages the deleted organization\'s App', async () => {
    await deleteOrg();
    const app = await appRow(appId);
    expect(await managesApp(ctx(platformAdmin, ['ADMIN']), app)).toBe(true);
    expect((await managesAppBatch(ctx(platformAdmin, ['ADMIN']), [app])).get(appId)).toBe(true);
  });

  it('control: an owner-role member of a USER-owned App is unaffected (it has no organization to delete)', async () => {
    const app = await appRow(userAppId);
    expect(await managesApp(ctx(userAppMember), app)).toBe(true);
    expect((await managesAppBatch(ctx(userAppMember), [app])).get(userAppId)).toBe(true);
    expect(await managesApp(ctx(stranger), app)).toBe(false);
  });
});

describe('#5978 per door: allowed before the soft delete, refused like a stranger after it', () => {
  it('App.properties / App.propertiesRevision (mayReadProperties)', async () => {
    await db.app.update({ where: { id: appId }, data: { properties: { k: 1 }, propertiesRevision: 1 } });
    const read = async (userId: string) => {
      const row = await db.app.findUniqueOrThrow({ where: { id: appId } });
      const c = ctx(userId);
      return { properties: await A.properties(row, {}, c), revision: await A.propertiesRevision(row, {}, c) };
    };
    expect(await read(member)).toEqual({ properties: { k: 1 }, revision: 1 });
    await deleteOrg();
    expect(await read(member)).toEqual({ properties: null, revision: null });
    expect(await read(member)).toEqual(await read(stranger));
  });

  // Green on main as well: the door resolves the App through the participation predicate (isAppParticipant), which
  // already refuses a deleted organization's App before `actorManagesApp` runs. Kept so the outcome cannot drift.
  it('setAppProperties', async () => {
    const set = (userId: string, v: number) => outcome(() => M.setAppProperties({}, { appRef: appId, properties: { v } }, ctx(userId)));
    expect(await set(member, 1)).toMatchObject({ ok: { id: appId } });
    await deleteOrg();
    const after = await set(member, 2);
    expect(after).not.toHaveProperty('ok');
    expect(after).toEqual(await set(stranger, 3));
    expect((await db.app.findUniqueOrThrow({ where: { id: appId } })).properties).toEqual({ v: 1 });
  });

  it('App.viewerManages', async () => {
    const fact = (userId: string) => requestActorStorage.run(emptyActor(), () => loadViewerManages(ctx(userId), appId));
    expect(await fact(member)).toBe(true);
    await deleteOrg();
    expect(await fact(member)).toBe(false);
    expect(await fact(member)).toBe(await fact(stranger));
  });

  // Green on main as well, for the same reason as setAppProperties (resolveParticipatedApp first).
  it('a ticker door: setAppTickerSettings', async () => {
    const set = (userId: string, liveCap: number) =>
      outcome(() => M.setAppTickerSettings({}, { appRef: appId, input: { liveCap } }, ctx(userId)));
    expect(await set(member, 5)).toHaveProperty('ok');
    await deleteOrg();
    const after = await set(member, 6);
    expect(after).not.toHaveProperty('ok');
    expect(after).toEqual(await set(stranger, 7));
  });

  it('a grant door: the manager arm of appGrants / grant create (resolveGrantManager)', async () => {
    const mgr = (userId: string) => resolveGrantManager(ctx(userId), appId);
    expect(await mgr(member)).toMatchObject({ userId: member, app: { id: appId } });
    await deleteOrg();
    expect(await mgr(member)).toBeNull();
    expect(await mgr(stranger)).toBeNull();
  });

  it('installMemoryAudience: record and delete refused like a stranger; a platform admin keeps both', async () => {
    const memory = {
      id: generateId(), class: 'system', appId, installOfAgentId: agentId, isInstallMemory: true, organizationId: orgId, ownerUserId: null,
    };
    const audience = (userId: string, roles: string[] = ['READER']) => installMemoryAudience(db, { userId, roles }, memory);
    expect(await audience(member)).toMatchObject({ record: true, delete: true });
    await deleteOrg();
    expect(await audience(member)).toMatchObject({ record: false, delete: false });
    expect(await audience(member)).toEqual(await audience(stranger));
    expect(await audience(platformAdmin, ['ADMIN'])).toMatchObject({ record: true, delete: true });
  });

  it('leaving is untouched by this fix: the self-only arm still works on a live App, and on a deleted organization\'s App the org anchor refuses the removal for everyone (pre-existing, authorizedTx.ts)', async () => {
    const guide = (await db.user.create({ data: { handle: `g5978-${generateId().slice(-10)}`, roles: ['READER'] } })).id;
    await db.appMember.create({ data: { appId: otherOrgAppId, userId: guide, role: 'guide' } });
    expect(await M.removeAppMember({}, { appRef: otherOrgAppId, userRef: guide }, ctx(guide))).toBe(true);
    await deleteOrg();
    const leave = await outcome(() => M.removeAppMember({}, { appRef: appId, userRef: member }, ctx(member)));
    const byAdmin = await outcome(() => M.removeAppMember({}, { appRef: appId, userRef: member }, ctx(platformAdmin, ['ADMIN'])));
    expect(leave).not.toHaveProperty('ok');
    expect(leave).toEqual(byAdmin);
    expect(await db.appMember.findUnique({ where: { appId_userId: { appId, userId: member } } })).not.toBeNull();
  });
});
