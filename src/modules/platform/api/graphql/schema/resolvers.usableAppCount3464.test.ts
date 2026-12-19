/**
 * #3464 Q2 (Holger's ruling B): `Agent.appCount` counts usable installs only: installed, licensed and live. The App list
 * keeps the others (Q1). Red on main, which counted every live install.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { activeAppInstallLicenseIdsForAgent, countUsableAppInstallations } from '../../../lib/appAgent.js';

const A = resolvers.Agent as any;
const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

type AgentRow = { id: string; organizationId: string | null; ownerUserId: string | null };
let agent: AgentRow;
let other: AgentRow;
let member: string;
let outsider: string;
const appIds: Record<string, string> = {};

beforeEach(async () => {
  await cleanDb(db);
  const tag = generateId().slice(-8);
  const mkOrg = (name: string, data: object = {}) =>
    db.organization.create({ data: { id: generateId(), name, urn: `${name}-${tag}`, ...data } });
  const home = await mkOrg('home');
  const licensed = await mkOrg('licensed');
  const lapsed = await mkOrg('lapsed');
  const nogrant = await mkOrg('nogrant');
  const importerOnly = await mkOrg('importer-only');
  const gone = await mkOrg('gone', { deletedAt: new Date() });
  member = (await db.user.create({ data: { id: generateId(), githubUsername: `m-${tag}` } })).id;
  outsider = (await db.user.create({ data: { id: generateId(), githubUsername: `o-${tag}` } })).id;
  await db.orgMember.create({ data: { id: generateId(), organizationId: home.id, userId: member, role: 'READER' } });
  const mkAgent = (name: string) => db.agent.create({
    data: { id: generateId(), organizationId: home.id, urn: `${home.urn}:${name}`, name, visibility: 'PUBLIC' },
  });
  agent = await mkAgent('counted');
  other = await mkAgent('importer');
  const mkApp = async (key: string, orgId: string, agentId: string, data: object = {}) => {
    const app = await db.app.create({
      data: { id: generateId(), name: key, urn: `${key}-${tag}:app`, organizationId: orgId, ...data },
    });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
    appIds[key] = app.id;
  };
  // cor:dmo:050:07 is silent on an install already there: the owning org's own ROW stays usable with its grant revoked.
  await db.agentOrgGrant.create({ data: { orgId: home.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  // Usable: a same-org ROW, and a DERIVED install under the App holder's own active grant.
  await mkApp('usableRow', home.id, agent.id);
  await db.agentOrgGrant.create({ data: { orgId: licensed.id, agentId: agent.id, activatedAt: new Date() } });
  await db.agentOrgGrant.create({ data: { orgId: licensed.id, agentId: other.id, activatedAt: new Date() } });
  await mkApp('usableDerived', licensed.id, other.id);
  // Not usable.
  await db.agentOrgGrant.create({ data: { orgId: lapsed.id, agentId: agent.id, activatedAt: new Date(), revokedAt: new Date() } });
  await mkApp('revokedRow', lapsed.id, agent.id);
  await mkApp('unlicensedRow', nogrant.id, agent.id);
  await db.agentOrgGrant.create({ data: { orgId: importerOnly.id, agentId: other.id, activatedAt: new Date() } }); // the importer's, not the Agent's
  await mkApp('unlicensedDerived', importerOnly.id, other.id);
  await mkApp('uninstalled', home.id, agent.id, { uninstalledAt: new Date() });
  await mkApp('deletedOrg', gone.id, agent.id);
  await db.agentImport.create({
    data: {
      parentAgentId: other.id, importedAgentId: agent.id, position: 1,
      agentOrgGrantOrgId: licensed.id, agentOrgGrantAgentId: agent.id,
    },
  });
});

describe('Agent.appCount counts usable installs only (#3464 Q2)', () => {
  it('counts the usable ROW and DERIVED installs and nothing else', async () => {
    expect(await A.appCount(agent, {}, ctx(member))).toBe(2);
    const usable = await activeAppInstallLicenseIdsForAgent(db, agent.id, Object.values(appIds));
    expect(usable).toEqual(new Set([appIds.usableRow, appIds.usableDerived]));
  });

  it('the many-Agent read judges each Agent by its own licence, and agrees with each single read', async () => {
    // `other` is usable in the two Apps it was put in under its own grant, one of which `agent` is not usable in, and in a
    // third of the owning org, where `agent` is only DERIVED and its grant is revoked.
    const third = await db.app.create({
      data: { id: generateId(), name: 'third', urn: `third-${generateId().slice(-8)}:app`, organizationId: agent.organizationId! },
    });
    await db.appAgent.create({ data: { appId: third.id, agentId: other.id } });
    const many = await countUsableAppInstallations(db, [agent.id, other.id]);
    expect(many).toEqual(new Map([[agent.id, 2], [other.id, 3]]));
    expect([await A.appCount(agent, {}, ctx(member)), await A.appCount(other, {}, ctx(member))]).toEqual([2, 3]);
  });

  it('in the many-Agent read, one Agent\'s grant or subscription licenses no other Agent', async () => {
    const tag = generateId().slice(-8);
    const before = await countUsableAppInstallations(db, [agent.id, other.id]);
    // A foreign org App and a personal App hold `other` as a ROW; only `agent` is granted and subscribed there.
    const foreign = await db.organization.create({ data: { id: generateId(), name: 'foreign', urn: `foreign-${tag}` } });
    const orgApp = await db.app.create({ data: { id: generateId(), name: 'f', urn: `f-${tag}:app`, organizationId: foreign.id } });
    const mine = await db.app.create({ data: { id: generateId(), name: 'p', urn: `p-${tag}:app`, ownerUserId: outsider } });
    for (const appId of [orgApp.id, mine.id]) await db.appAgent.create({ data: { appId, agentId: other.id } });
    await db.agentOrgGrant.create({ data: { orgId: foreign.id, agentId: agent.id, activatedAt: new Date() } });
    await db.agentSubscription.create({ data: { userId: outsider, agentId: agent.id, activatedAt: new Date() } });
    // The pairs must be asked for in the same read, so `agent` needs a candidate App of its own in each.
    for (const appId of [orgApp.id, mine.id]) await db.appAgent.create({ data: { appId, agentId: agent.id } });
    const many = await countUsableAppInstallations(db, [agent.id, other.id]);
    expect(many.get(agent.id)).toBe(before.get(agent.id)! + 2);
    expect(many.get(other.id)).toBe(before.get(other.id));
  });

  it.each([
    ['an active grant', { activatedAt: new Date() }, true],
    ['an expired grant', { activatedAt: new Date(), expiresAt: new Date('2000-01-01T00:00:00Z') }, false],
    ['a grant not yet activated', { activatedAt: null }, false],
    ['a revoked grant', { activatedAt: new Date(), revokedAt: new Date() }, false],
  ])('a foreign org App under %s', async (_name, grant, usable) => {
    await db.agentOrgGrant.update({
      where: { orgId_agentId: { orgId: (await db.app.findUniqueOrThrow({ where: { id: appIds.revokedRow } })).organizationId!, agentId: agent.id } },
      data: { revokedAt: null, ...grant },
    });
    expect(await A.appCount(agent, {}, ctx(member))).toBe(usable ? 3 : 2);
  });

  it.each([
    ['an active subscription', { activatedAt: new Date() }, true],
    ['an expired subscription', { activatedAt: new Date(), expiresAt: new Date('2000-01-01T00:00:00Z') }, false],
    ['a subscription not yet activated', { activatedAt: null }, false],
    ['a revoked subscription', { activatedAt: new Date(), revokedAt: new Date() }, false],
  ])('a personal App under %s', async (_name, subscription, usable) => {
    const app = await db.app.create({
      data: { id: generateId(), name: 'mine', urn: `mine-${generateId().slice(-8)}:app`, ownerUserId: outsider },
    });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await db.agentSubscription.create({ data: { userId: outsider, agentId: agent.id, ...subscription } });
    expect(await A.appCount(agent, {}, ctx(member))).toBe(usable ? 3 : 2);
  });

  it('a DERIVED install in the owning org is not usable under a revoked grant, unlike its own ROW', async () => {
    const app = await db.app.create({
      data: { id: generateId(), name: 'ownderived', urn: `ownderived-${generateId().slice(-8)}:app`, organizationId: agent.organizationId! },
    });
    await db.appAgent.create({ data: { appId: app.id, agentId: other.id } });
    expect(await A.appCount(agent, {}, ctx(member))).toBe(2);
  });

  it('a deleted App and a deleted Agent count nothing', async () => {
    await db.app.update({ where: { id: appIds.usableRow }, data: { deletedAt: new Date() } });
    expect(await A.appCount(agent, {}, ctx(member))).toBe(1);
    await db.agent.update({ where: { id: agent.id }, data: { deletedAt: new Date() } });
    expect(await A.appCount(agent, {}, ctx(member))).toBe(0);
  });

  it('is still 0 outside the owning tenant', async () => {
    expect(await A.appCount(agent, {}, ctx(outsider))).toBe(0);
  });

  it('the App side still lists an unlicensed ROW install', async () => {
    const rows = await (resolvers.App as any).appAgents(
      { id: appIds.unlicensedRow, organizationId: null }, {}, { db, userId: null, roles: ['ADMIN'] } as unknown as Context);
    expect(rows.map((r: { agentId: string }) => r.agentId)).toEqual([agent.id]);
  });
});
