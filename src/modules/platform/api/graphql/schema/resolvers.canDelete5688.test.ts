import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildSchema, type GraphQLObjectType } from 'graphql';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { requireMemoryDeleteAccess } from '../../../../core/api/graphql/schema/resolvers.memoryDeleteAccess.js';
import { requireOwnerOrOrgRole } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { previewAppDeleteAuthority } from './appDeleteAccess.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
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
    users[role] = await db.user.create({ data: { id: generateId(), name: role, roles: role === 'platform' ? ['ADMIN'] : [] } });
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
  await db.agent.update({ where: { id: agent.id }, data: { systemMemoryId: system.id } });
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
  it('revoked or expired grants do not authorize a readable memory', async () => {
    await db.principalGrant.create({ data: { id: generateId(), principalType: 'USER', principalId: users.reader.id, organizationId: org.id, actions: ['memory.delete'], expiresAt: new Date(0) } });
    await db.principalGrant.create({ data: { id: generateId(), principalType: 'USER', principalId: users.reader.id, organizationId: org.id, actions: ['memory.delete'], deletedAt: new Date() } });
    expect(await mem(shared, 'reader')).toBe(false);
  });
  it('personal and private memories are owner-only', async () => {
    for (const row of [personal, privateMemory]) {
      expect(await mem(row, 'reader')).toBe(true);
      for (const role of ['admin', 'owner']) expect(await mem(row, role)).toBeNull();
      expect(await mem(row, 'platform', { roles: ['ADMIN'] })).toBeNull();
    }
  });
  it('user-owned memory is owner-only', async () => {
    expect(await mem(owned, 'reader')).toBe(true);
    expect(await mem(owned, 'admin')).toBeNull();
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
    expect(await appCan(userApp, 'admin')).toBeNull();
    await createDbAppMember(db, userApp.id, users.holder.id, 'owner');
    expect(await appCan(userApp, 'holder')).toBe(false); // readable owner-role member, not the App owner
    await createDbAppMember(db, userApp.id, users.contributor.id, 'member');
    expect(await appCan(userApp, 'contributor')).toBeNull(); // plain-member projection withholds unlisted fields
  });
  it('a soft-deleted App is not deletable', async () => {
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await appCan(app, 'admin')).toBe(false);
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: app.id}, context(users.admin.id))).rejects.toMatchObject({extensions: {code: 'APP_DELETED'}});
  });
  it('returns unknown when preview capacity remains busy, without starting late work', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const busy = { db: { $transaction: () => held }, userId: 'other' } as unknown as Context;
    const blockers = [previewAppDeleteAuthority(busy, app), previewAppDeleteAuthority({ ...busy }, app)];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await appCan(app, 'admin')).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      release();
      await Promise.allSettled(blockers);
      warn.mockRestore();
    }
  }, 15_000);
  it('does not expose a deleted own App through the App-principal preview', async () => {
    await db.app.update({ where: { id: app.id }, data: { deletedAt: new Date() } });
    expect(await appField({ id: app.id }, {}, context(undefined, { appId: app.id }))).toBeNull();
  });
  it('read-only impersonation and app-key principals cannot delete', async () => {
    expect(await mem(personal, 'reader', { impersonation: { orgId: org.id } })).toBeNull();
    expect(await appCan(userApp, 'reader', { impersonation: { orgId: org.id } })).toBeNull();
    expect(await memoryField({ id: shared.id }, {}, context(undefined, { appId: app.id }))).toBeNull();
    expect(await appField({ id: app.id }, {}, context(undefined, { appId: app.id }))).toBe(false);
    expect(await appField({ id: userApp.id }, {}, context(undefined, { appId: app.id }))).toBeNull();
    expect(await mem(shared, 'admin', { impersonation: { orgId: org.id } })).toBe(false);
    expect(await appCan(app, 'admin', { impersonation: { orgId: org.id } })).toBe(false);
    expect(await mem(shared, 'reader', { appId: app.id, clientId: 'run:5688' })).toBe(false);
    expect(await appCan(app, 'reader', { appId: app.id, clientId: 'run:5688' })).toBe(false);
  });
  it('the shared memory gate keeps the owner-only refusals for unreadable rows', async () => {
    for (const row of [personal, privateMemory, owned]) {
      await expect(requireMemoryDeleteAccess(context(users.reader.id), row)).resolves.toBeUndefined();
      await expect(requireMemoryDeleteAccess(context(users.admin.id), row)).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
    }
    await expect(requireOwnerOrOrgRole(context(users.reader.id), userApp, 'ADMIN')).resolves.toBeUndefined();
    await expect(requireOwnerOrOrgRole(context(users.admin.id), userApp, 'ADMIN')).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
  it('resolves both fields through GraphQL for a readable row', async () => {
    const server = new ApolloServer<Context>({ typeDefs, resolvers });
    const response = await server.executeOperation({
      query: 'query($m: ID!, $a: ID!) { memory(ref: $m) { canDelete } app(ref: $a) { canDelete } }',
      variables: { m: shared.id, a: app.id },
    }, { contextValue: context(users.admin.id) });
    if (response.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(response.body.singleResult.errors).toBeUndefined();
    expect(response.body.singleResult.data).toEqual({ memory: { canDelete: true }, app: { canDelete: true } });
  });
  it('a live channel still prevents deletion after canDelete admits the gate', async () => {
    const mutation = resolvers.Mutation as any;
    await mutation.createChannel({}, { input: { memoryRef: shared.id, loc: 'team', name: 'Team' } }, context(users.admin.id));
    await expect(mutation.deleteMemory({}, { ref: shared.id }, context(users.admin.id))).rejects.toMatchObject({ extensions: { code: 'MEMORY_HOSTS_CHANNEL' } });
    expect(await mem(shared, 'admin')).toBe(true);
  });
  it('a question log still prevents deletion after canDelete admits the gate', async () => {
    const mutation = resolvers.Mutation as any;
    await mutation.createQuestionLog({}, { memoryRef: shared.id, loc: 'questions', defaultDeciders: [users.admin.id] }, context(users.admin.id));
    await expect(mutation.deleteMemory({}, { ref: shared.id }, context(users.admin.id))).rejects.toMatchObject({ extensions: { code: 'QUESTION_CONTAINED' } });
    expect(await mem(shared, 'admin')).toBe(true);
  });
  it('the declared org answers agree with the actual mutations', async () => {
    const mutation = resolvers.Mutation as any;
    for (const role of ['reader', 'contributor']) {
      expect(await mem(shared, role)).toBe(false);
      await expect(mutation.deleteMemory({}, { ref: shared.id }, context(users[role].id))).rejects.toThrow();
      expect(await appCan(app, role)).toBe(false);
      await expect(mutation.deleteApp({}, { ref: app.id }, context(users[role].id))).rejects.toThrow();
    }
    expect(await mem(shared, 'admin')).toBe(true);
    await expect(mutation.deleteMemory({}, { ref: shared.id }, context(users.admin.id))).resolves.toBe(true);
    expect(await appCan(app, 'admin')).toBe(true);
    await expect(mutation.deleteApp({}, { ref: app.id }, context(users.admin.id))).resolves.toBe(true);
  });
  it('a database failure is null without contaminating another row', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = { ...db, memory: { ...db.memory, findUnique: vi.fn().mockRejectedValue(new Error('database unavailable')) } };
    try {
      expect(await memoryField({ id: shared.id }, {}, { ...context(users.admin.id), db: broken } as any)).toBeNull();
      expect(await mem(shared, 'admin')).toBe(true);
      const brokenApp = { ...db, app: { ...db.app, findUnique: vi.fn().mockRejectedValue(new Error('database unavailable')) } };
      expect(await appField({ id: app.id }, {}, { ...context(users.admin.id), db: brokenApp } as any)).toBeNull();
      expect(await appCan(app, 'admin')).toBe(true);
      expect(warn).toHaveBeenCalled();
    } finally { warn.mockRestore(); }
  });
  it('unexpected evaluation failure is unknown for only that row', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await memoryField({ id: 'missing' }, {}, context(users.admin.id))).toBeNull();
      expect(await appField({ id: 'missing' }, {}, context(users.admin.id))).toBeNull();
      expect(await mem(shared, 'admin')).toBe(true);
    } finally { warn.mockRestore(); }
  });
  it('deleted organization anchor denies even a live platform admin', async () => {
    await db.user.update({where: {id: users.platform.id}, data: {roles: ['ADMIN']}});
    const control = (await createDbAppWithKey(db, 'control', org.id)).app;
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: control.id}, context(users.platform.id, {roles: ['ADMIN']}))).resolves.toBe(true);
    await db.organization.update({where: {id: org.id}, data: {deletedAt: new Date()}});
    expect(await appCan(app, 'platform', {roles: ['ADMIN']})).toBe(false);
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: app.id}, context(users.platform.id, {roles: ['ADMIN']}))).rejects.toMatchObject({extensions: {code: 'FORBIDDEN'}});
  });
  it('unexpected faults in the memory permission gate are null', async () => {
    const spy = vi.spyOn(db.principalGrant, 'findMany').mockRejectedValue(new Error('grant database unavailable'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try { expect(await mem(shared, 'reader')).toBeNull(); expect(spy).toHaveBeenCalled(); }
    finally { spy.mockRestore(); warn.mockRestore(); }
  });
  it('unexpected faults in the App permission gate are null', async () => {
    const original = db.orgMember.findFirst.bind(db.orgMember);
    let calls = 0;
    const spy = vi.spyOn(db.orgMember, 'findFirst').mockImplementation(((args: any) => { calls++; return calls === 1 ? original(args) : Promise.reject(new Error('permission database unavailable')); }) as any);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try { expect(await appCan(app, 'reader')).toBeNull(); expect(calls).toBeGreaterThan(1); }
    finally { spy.mockRestore(); warn.mockRestore(); }
  });
  it('a privileged run context follows the actual mutation gates', async () => {
    const mutation = resolvers.Mutation as any;
    const extra = { appId: app.id, clientId: 'run:5688' };
    expect(await mem(shared, 'admin', extra)).toBe(true);
    await expect(mutation.deleteMemory({}, {ref: shared.id}, context(users.admin.id, extra))).resolves.toBe(true);
    expect(await appCan(app, 'admin', extra)).toBe(true);
    await expect(mutation.deleteApp({}, {ref: app.id}, context(users.admin.id, extra))).resolves.toBe(true);
  });

  it.each(['key', 'sign-in'] as const)('checks a live and revoked %s credential without locks in the preview', async (kind) => {
    const userId = users.admin.id;
    const key = await db.userApiKey.create({data: {userId, keyHash: generateId(), keyPreview: '5688', oauthScopes: []}});
    const signIn = await db.signIn.create({data: {userId, method: 'email', expiresAt: new Date(Date.now() + 60_000)}});
    const extra = kind === 'key' ? {apiKeyId: key.id} : {signInId: signIn.id};
    expect(await appCan(app, 'admin', extra)).toBe(true);
    if (kind === 'key') await db.userApiKey.update({where: {id: key.id}, data: {revokedAt: new Date()}});
    else await db.signIn.update({where: {id: signIn.id}, data: {endedAt: new Date(), endReason: 'revoked'}});
    expect(await appCan(app, 'admin', extra)).toBe(false);
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: app.id}, context(userId, extra))).rejects.toMatchObject({extensions: {code: 'FORBIDDEN'}});
  });
  it('re-reads platform roles like the authorized mutation', async () => {
    await db.user.update({where: {id: users.platform.id}, data: {roles: []}});
    expect(await appCan(app, 'platform', {roles: ['ADMIN']})).toBe(false);
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: app.id}, context(users.platform.id, {roles: ['ADMIN']}))).rejects.toMatchObject({extensions: {code: 'FORBIDDEN'}});
  });

  it('uninstalled App answers for delete by ID, even when its URN is refused', async () => {
    await db.app.update({where: {id: app.id}, data: {uninstalledAt: new Date()}});
    expect(await appCan(app, 'admin')).toBe(true);
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: app.urn}, context(users.admin.id))).rejects.toThrow();
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: app.id}, context(users.admin.id))).resolves.toBe(true);
  });

  it.each(['app-key', 'run'] as const)('a userless %s sees false on its own myApp and the mutation refuses', async (kind) => {
    const ctx = context(undefined, {appId: app.id, clientId: kind === 'run' ? 'run:5688' : `app:${app.id}`});
    const server = new ApolloServer<Context>({typeDefs, resolvers});
    const response = await server.executeOperation({query: '{ myApp { id canDelete } }'}, {contextValue: ctx});
    if (response.body.kind !== 'single') throw new Error('unexpected incremental response');
    expect(response.body.singleResult.errors).toBeUndefined();
    expect(response.body.singleResult.data).toEqual({myApp: {id: app.id, canDelete: false}});
    await expect((resolvers.Mutation as any).deleteApp({}, {ref: app.id}, ctx)).rejects.toMatchObject({extensions: {code: 'FORBIDDEN'}});
  });

});
