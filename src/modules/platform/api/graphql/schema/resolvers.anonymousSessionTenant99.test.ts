/**
 * hadron-internal#99: `startAgentSession`'s anonymous branch provisions its scratch app-class memory under the App's tenant, not
 * the Agent's. Otherwise an organization App running another organization's Agent leaves a row the tenant bound refuses every
 * write to.
 *
 * Organization arm: an organization App with a same-organization Agent (control) and with another organization's Agent, each
 * writing through the bound session, and the promoted row's URN root.
 *
 * A user-owned App has no anonymous visitors (cor:acl:010:01): an anonymous start there is refused before any write, and an
 * identified end user there is unaffected.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent } from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let org: { id: string; urn: string };
let other: { id: string; urn: string };

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'as98', urn: `as98-${generateId().slice(-6)}` } });
  other = await db.organization.create({ data: { id: generateId(), name: 'as98x', urn: `as98x-${generateId().slice(-6)}` } });
});

async function agentOf(o: { id: string; urn: string }, name: string) {
  return db.agent.create({ data: { id: generateId(), name, urn: `${o.urn}:${name}`, organizationId: o.id, visibility: 'PUBLIC' } as never });
}

async function sessionOn(app: { id: string }, appKeyId: string, agentId: string) {
  const key: Context = { db, appId: app.id, appKeyId, roles: [] };
  const session = await resolvers.Mutation.startAgentSession(null, { agentRef: agentId }, key);
  const bound: Context = { ...key, sessionId: session.id };
  const memory = await db.memory.findUniqueOrThrow({ where: { id: session.memoryId! } });
  const write = () =>
    resolvers.Mutation.createNode(null, { input: { memoryRef: memory.id, loc: 'note', name: 'Note', content: 'written by the bound session' } }, bound);
  return { memory, write };
}

describe('hadron-internal#99 the anonymous session memory carries the App\'s tenant', () => {
  it('control: an organization App with a same-organization Agent: the row is the App\'s organization and writes', async () => {
    const { app, appKey } = await createDbAppWithKey(db, 'ctl', org.id);
    const agent = await agentOf(org, 'same');
    await createDbAppAgent(db, app.id, agent.id);
    const { memory, write } = await sessionOn(app, appKey.id, agent.id);
    expect({ org: memory.organizationId, owner: memory.ownerUserId, app: memory.appId }).toEqual({ org: org.id, owner: null, app: app.id });
    // The URN root is the App's organization (resolveMemoryRoot), flat `<org>:<opaque id>`.
    expect(memory.urn.startsWith(`${org.urn}:`)).toBe(true);
    await expect(write()).resolves.toMatchObject({ loc: 'note' });
  }, 30_000);

  it('an organization App running another organization\'s Agent: the row is the APP\'s organization, and writes', async () => {
    const { app, appKey } = await createDbAppWithKey(db, 'org-app', org.id);
    const agent = await agentOf(other, 'foreign');
    await createDbAppAgent(db, app.id, agent.id);
    const { memory, write } = await sessionOn(app, appKey.id, agent.id);
    expect(memory.organizationId).toBe(org.id);
    expect(memory.organizationId).not.toBe(other.id);
    // The URN root moved with the tenant: the App's organization, never the Agent's.
    expect(memory.urn.startsWith(`${org.urn}:`)).toBe(true);
    expect(memory.urn.startsWith(`${other.urn}:`)).toBe(false);
    await expect(write()).resolves.toMatchObject({ loc: 'note' });
  }, 30_000);

  it('promotion (linkMemoryToUser) of the anonymous row keeps the row\'s organization as its URN root, on both organization arms', async () => {
    for (const [name, agentOrg] of [['ctl', org], ['foreign', other]] as const) {
      const { app, appKey } = await createDbAppWithKey(db, `link-${name}`, org.id);
      const agent = await agentOf(agentOrg, `link-agent-${name}`);
      await createDbAppAgent(db, app.id, agent.id);
      const { memory } = await sessionOn(app, appKey.id, agent.id);
      const key: Context = { db, appId: app.id, appKeyId: appKey.id, roles: [] };
      await resolvers.Mutation.linkMemoryToUser(null, { memoryRef: memory.id, externalUserId: `ext-${name}` }, key);
      const after = await db.memory.findUniqueOrThrow({ where: { id: memory.id } });
      expect({ name, org: after.organizationId }).toEqual({ name, org: org.id });
      // The promoted URN is rooted in the App's organization, never the foreign Agent's.
      expect({ name, rooted: after.urn.startsWith(`${org.urn}:`) }).toEqual({ name, rooted: true });
      expect(after.urn.startsWith(`${other.urn}:`)).toBe(false);
    }
  }, 30_000);

  async function userOwnedApp() {
    const owner = await db.user.create({ data: { id: generateId(), githubId: 98_001, githubUsername: 'as98o', handle: `own-${generateId().slice(-6)}` } });
    const app = await db.app.create({ data: { id: generateId(), name: 'solo', urn: `${owner.handle}:solo`, ownerUserId: owner.id, createUserPermission: 'IMPLICIT' } as never });
    const rawKey = `hdr_app_${generateId()}`;
    const appKey = await db.appKey.create({
      data: { id: generateId(), appId: app.id, keyHash: createHash('sha256').update(rawKey).digest('hex'), keyPreview: rawKey.slice(-4) } as never,
    });
    const agent = await agentOf(other, 'public-org-agent');
    await createDbAppAgent(db, app.id, agent.id);
    const key: Context = { db, appId: app.id, appKeyId: appKey.id, roles: [] };
    return { app, agent, key };
  }
  const counts = async () => ({
    memories: await db.memory.count(), sessions: await db.session.count(), users: await db.user.count(),
  });

  it('a user-owned App refuses an anonymous session with BAD_USER_INPUT and writes nothing', async () => {
    const { agent, key } = await userOwnedApp();
    const before = await counts();
    for (const externalUserId of [undefined, '']) {
      await expect(resolvers.Mutation.startAgentSession(null, { agentRef: agent.id, externalUserId }, key)).rejects.toMatchObject({
        message: 'Anonymous sessions are not available in a user-owned App; pass externalUserId.',
        extensions: { code: 'BAD_USER_INPUT' },
      });
    }
    expect(await counts()).toEqual(before);
  }, 30_000);

  it('control: an identified end user in a user-owned App still gets a session', async () => {
    const { app, agent, key } = await userOwnedApp();
    const session = await resolvers.Mutation.startAgentSession(null, { agentRef: agent.id, externalUserId: 'end-user-1' }, key);
    const memory = await db.memory.findUniqueOrThrow({ where: { id: session.memoryId! } });
    expect({ class: memory.class, app: memory.appId, org: memory.organizationId }).toEqual({ class: 'personal', app: app.id, org: other.id });
  }, 30_000);
});
