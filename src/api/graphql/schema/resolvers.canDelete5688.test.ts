import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, type GraphQLObjectType } from 'graphql';
import { db } from '../../../integrations/db/client.js';
import { cleanDb, createDbAppWithKey, createDbAppAgent, createDbAppMember } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { resolvers, type Context } from './resolvers.js';
import { typeDefs } from './typeDefs.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
const memoryField = (resolvers.Memory as any).canDelete;
const appField = (resolvers.App as any).canDelete;
const context = (userId?: string, extra: object = {}) => ({ db, userId, roles: [], ...extra }) as Context;
let org: any, app: any, agent: any, shared: any, personal: any, privateMemory: any, owned: any, system: any, install: any, userApp: any;
let users: Record<string, any>;
beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'd5688', urn: 'd5688' } });
  users = {};
  for (const role of ['owner', 'admin', 'contributor', 'reader', 'platform', 'holder']) {
    users[role] = await db.user.create({ data: { id: generateId(), name: role } });
    if (role !== 'platform') await db.orgMember.create({ data: { organizationId: org.id, userId: users[role].id, role: ({owner:'OWNER', admin:'ADMIN', contributor:'CONTRIBUTOR', reader:'READER', holder:'READER'} as any)[role] } });
  }
  agent = await db.agent.create({ data: { id: generateId(), name: 'agent', urn: 'd5688:agent', organizationId: org.id } });
  app = (await createDbAppWithKey(db, 'd5688-app', org.id)).app;
  await createDbAppAgent(db, app.id, agent.id);
  await createDbAppMember(db, app.id, users.holder.id, 'owner');
  const mem = (name: string, extra: object) => db.memory.create({ data: { id: generateId(), name, urn: `d5688:${name}`, organizationId: org.id, ...extra } as any });
  shared = await mem('shared', { class: 'knowledge' });
  personal = await mem('personal', { class: 'personal', userId: users.reader.id });
  privateMemory = await mem('private', { class: 'private', userId: users.reader.id });
  owned = await db.memory.create({ data: { id: generateId(), name: 'owned', urn: 'd5688:owned', class: 'knowledge', ownerUserId: users.reader.id } });
  system = await mem('system', { class: 'system' });
  install = await mem('install', { class: 'system', appId: app.id, installOfAgentId: agent.id, isInstallMemory: true });
  userApp = await db.app.create({ data: { id: generateId(), name: 'user-app', urn: 'd5688:user-app', ownerUserId: users.reader.id } });
});
const mem = (row: any, who: string, extra: object = {}) => memoryField({ id: row.id }, {}, context(users[who]?.id, extra));
const appCan = (row: any, who: string, extra: object = {}) => appField({ id: row.id }, {}, context(users[who]?.id, extra));
describe('#5688 per-caller deletion capability', () => {
  it('exposes nullable Boolean on both types', () => {
    const schema = buildSchema(typeDefs);
    for (const type of ['Memory', 'App']) expect(String((schema.getType(type) as GraphQLObjectType).getFields().canDelete?.type)).toBe('Boolean');
  });
  it('org memory: admins and a live grant holder may delete; lower roles may not', async () => {
    await db.principalGrant.create({ data: { id: generateId(), principalType: 'USER', principalId: users.holder.id, organizationId: org.id, actions: ['memory.delete'] } });
    for (const role of ['owner', 'admin', 'holder']) expect(await mem(shared, role)).toBe(true);
    for (const role of ['contributor', 'reader']) expect(await mem(shared, role)).toBe(false);
    expect(await mem(shared, 'platform', { roles: ['ADMIN'] })).toBe(true);
  });
  it('personal and private memories are owner-only', async () => {
    for (const row of [personal, privateMemory]) {
      expect(await mem(row, 'reader')).toBe(true);
      for (const role of ['admin', 'owner']) expect(await mem(row, role)).toBe(false);
      expect(await mem(row, 'platform', { roles: ['ADMIN'] })).toBe(false);
    }
  });
  it('user-owned memory is owner-only', async () => {
    expect(await mem(owned, 'reader')).toBe(true);
    expect(await mem(owned, 'admin')).toBe(false);
  });
  it('install memory follows its App manager even after App deletion', async () => {
    expect(await mem(install, 'holder')).toBe(true);
    expect(await mem(install, 'contributor')).toBe(false);
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await mem(install, 'holder')).toBe(true);
  });
  it('an agent system memory is never directly deletable', async () => {
    expect(await mem(system, 'admin')).toBe(false);
    expect(await mem(system, 'platform', { roles: ['ADMIN'] })).toBe(false);
  });
  it('org App: org admins and platform admins may delete', async () => {
    for (const role of ['owner', 'admin']) expect(await appCan(app, role)).toBe(true);
    for (const role of ['contributor', 'reader']) expect(await appCan(app, role)).toBe(false);
    expect(await appCan(app, 'platform', { roles: ['ADMIN'] })).toBe(true);
  });
  it('user-owned App is owner-only', async () => {
    expect(await appCan(userApp, 'reader')).toBe(true);
    expect(await appCan(userApp, 'admin')).toBe(false);
  });
  it('a soft-deleted App is not deletable', async () => {
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await appCan(app, 'admin')).toBe(false);
  });
  it('read-only impersonation and app-key principals cannot delete', async () => {
    expect(await mem(personal, 'reader', { impersonation: { orgId: org.id } })).toBe(false);
    expect(await appCan(userApp, 'reader', { impersonation: { orgId: org.id } })).toBe(false);
    expect(await memoryField({ id: shared.id }, {}, context(undefined, { appId: app.id }))).toBe(false);
    expect(await appField({ id: app.id }, {}, context(undefined, { appId: app.id }))).toBe(false);
  });
  it('unexpected evaluation failure is unknown for only that row', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await memoryField({ id: 'missing' }, {}, context(users.admin.id))).toBeNull();
      expect(await appField({ id: 'missing' }, {}, context(users.admin.id))).toBeNull();
      expect(await mem(shared, 'admin')).toBe(true);
    } finally { warn.mockRestore(); }
  });
});
