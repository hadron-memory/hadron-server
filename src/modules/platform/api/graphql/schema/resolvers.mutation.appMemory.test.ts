/**
 * createMemoryInApp / attachMemoryToApp — add a memory to an App.
 *
 * Covers the three App-associable classes (app / personal / private), the
 * create + attach paths, and the split auth model (app-class = org OWNER/ADMIN;
 * personal/private = App membership, caller owns).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import {
  cleanDb,
  createDbAppAgent,
  createDbAppMember,
} from '../../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../../test/appWithKey.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { getOrgReadableMemoryIds } from '../../../../core/lib/auth/orgReadableMemory.js';
import { canReadMemory } from '../../../../core/mcp/access-control.js';
import { getAppMemoryAccess, getAppMemoryCandidates } from '../../../lib/auth/appIdFold.js';
import { requireMemoryWriteAccess, getAccessibleMemoryIds } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

// Prevent git writes (createMemoryInApp creates a root node).
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

const createMemoryInApp = resolvers.Mutation.createMemoryInApp as (
  _: unknown,
  args: Record<string, unknown>,
  ctx: Context,
) => Promise<any>;
const attachMemoryToApp = resolvers.Mutation.attachMemoryToApp as (
  _: unknown,
  args: Record<string, unknown>,
  ctx: Context,
) => Promise<any>;

let org: { id: string; urn: string };
let agent: { id: string; urn: string };
let app: { id: string; urn: string };
let adminUser: { id: string }; // org ADMIN + App member
let memberUser: { id: string }; // App member only (NOT org admin)
let outsiderUser: { id: string }; // org ADMIN but NOT an App member

/** Context for a specific user with no platform roles (so requireOrgRole checks real org membership). */
const asUser = (userId: string): Context => ({ db, userId, roles: [] });

beforeEach(async () => {
  await cleanDb(db);
  org = await db.organization.create({ data: { id: generateId(), name: 'org-a', urn: 'org-a' } });
  agent = await db.agent.create({
    data: { id: generateId(), name: 'coach', urn: `${org.urn}:coach`, organizationId: org.id },
  });
  const seeded = await createDbAppWithKey(db, 'coach-app', org.id);
  app = { id: seeded.app.id, urn: seeded.app.urn };
  await createDbAppAgent(db, app.id, agent.id);

  adminUser = await db.user.create({ data: { githubId: 1, githubUsername: 'admin' } });
  memberUser = await db.user.create({ data: { githubId: 2, githubUsername: 'member' } });
  outsiderUser = await db.user.create({ data: { githubId: 3, githubUsername: 'outsider' } });

  await db.orgMember.create({ data: { organizationId: org.id, userId: adminUser.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: outsiderUser.id, role: 'ADMIN' } });
  // adminUser + memberUser are App members; outsiderUser is NOT.
  await createDbAppMember(db, app.id, adminUser.id, 'owner');
  await createDbAppMember(db, app.id, memberUser.id, 'eater');
});

const code = (e: unknown) => (e as { extensions?: { code?: string } })?.extensions?.code;

describe('createMemoryInApp', () => {
  it('creates an app-class memory for an org ADMIN', async () => {
    const mem = await createMemoryInApp(
      null,
      { appRef: app.id, agentRef: agent.id, memoryClass: 'app', name: 'Shared runbook' },
      asUser(adminUser.id),
    );
    expect(mem.class).toBe('app');
    expect(mem.organizationId).toBe(org.id);
    expect(mem.ownerUserId).toBeNull();
    expect(mem.appId).toBe(app.id);
    expect(mem.userId).toBeNull();
    expect(mem.userMemoryOfAgentId).toBeNull();
    expect(mem.visibility).toBeNull();
    // #697 Stage 3: flat single-atom v2 urn `<org>:<slug>` (scope lives in the
    // columns, not the URN path); root is the owning org.
    expect(mem.urn).toBe(`${org.urn}:shared-runbook`);
    // #3952: no root node on create.
    expect(await db.node.count({ where: { memoryId: mem.id } })).toBe(0);
  });

  it('creates a personal memory for a plain App member (not org admin)', async () => {
    const mem = await createMemoryInApp(
      null,
      { appRef: app.id, agentRef: agent.id, memoryClass: 'personal', name: 'My notes' },
      asUser(memberUser.id),
    );
    expect(mem.class).toBe('personal');
    expect(mem.appId).toBe(app.id);
    expect(mem.userId).toBe(memberUser.id);
    expect(mem.userMemoryOfAgentId).toBe(agent.id);
    expect(mem.visibility).toBeNull();
    // #5183: derived name, the member's own tenancy: `<handle>:<app>-<handle>-personal`.
    const owner = await db.user.findUniqueOrThrow({ where: { id: memberUser.id } });
    expect(mem.urn).toBe(`${owner.handle}:${app.urn.split(':').pop()}-${owner.handle}-personal`);
    expect(mem.organizationId).toBeNull();
  });

  it('creates a private memory for an App member', async () => {
    const mem = await createMemoryInApp(
      null,
      { appRef: app.id, agentRef: agent.id, memoryClass: 'private', name: 'Secret' },
      asUser(memberUser.id),
    );
    expect(mem.class).toBe('private');
    expect(mem.appId).toBe(app.id);
    expect(mem.userId).toBe(memberUser.id);
    expect(mem.userMemoryOfAgentId).toBe(agent.id);
  });

  // #653: app-scoped knowledge — shared reference content for the App.
  it('creates an app-scoped knowledge memory for an org ADMIN, linked to the agent', async () => {
    const mem = await createMemoryInApp(
      null,
      { appRef: app.id, agentRef: agent.id, memoryClass: 'knowledge', name: 'App docs' },
      asUser(adminUser.id),
    );
    expect(mem.class).toBe('knowledge');
    expect(mem.organizationId).toBe(org.id);
    expect(mem.ownerUserId).toBeNull();
    expect(mem.appId).toBe(app.id);
    expect(mem.userId).toBeNull();
    expect(mem.userMemoryOfAgentId).toBeNull();
    expect(mem.visibility).toBe('ORGANIZATION');
    // #697 Stage 3: flat single-atom v2 urn `<org>:<slug>`.
    expect(mem.urn).toBe(`${org.urn}:app-docs`);
    // Linked to the App's agent so it is readable via the App surface.
    const link = await db.agentMemoryItem.findUnique({
      where: { agentId_memoryId: { agentId: agent.id, memoryId: mem.id } },
    });
    expect(link?.role).toBe('read');
  });

  it('rejects app-scoped knowledge create by a non-admin App member', async () => {
    await expect(
      createMemoryInApp(
        null,
        { appRef: app.id, agentRef: agent.id, memoryClass: 'knowledge', name: 'docs' },
        asUser(memberUser.id), // App member, but not an org ADMIN
      ),
    ).rejects.toThrow(/Forbidden/);
  });

  it('rejects app-class create by a non-admin org member', async () => {
    // Downgrade adminUser's org role to READER for this check via a fresh reader.
    const reader = await db.user.create({ data: { githubId: 9, githubUsername: 'reader' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: reader.id, role: 'READER' } });
    await createDbAppMember(db, app.id, reader.id, 'eater');
    await expect(
      createMemoryInApp(
        null,
        { appRef: app.id, agentRef: agent.id, memoryClass: 'app', name: 'x' },
        asUser(reader.id),
      ),
    ).rejects.toThrow(/Forbidden/);
  });

  it('rejects personal create by a non-App-member (even an org admin)', async () => {
    await expect(
      createMemoryInApp(
        null,
        { appRef: app.id, agentRef: agent.id, memoryClass: 'personal', name: 'x' },
        asUser(outsiderUser.id),
      ).catch((e) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('FORBIDDEN');
  });

  it('rejects an unsupported class', async () => {
    await expect(
      // 'group' is not yet wired through this path (#653 deferred it pending its
      // App-vs-group-membership semantics); 'system' is never App-scopable.
      createMemoryInApp(
        null,
        { appRef: app.id, agentRef: agent.id, memoryClass: 'group', name: 'x' },
        asUser(adminUser.id),
      ).catch((e) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('UNSUPPORTED_MEMORY_CLASS');
  });

  it('rejects when the agent is not installed in the app', async () => {
    const other = await db.agent.create({
      data: { id: generateId(), name: 'other', urn: `${org.urn}:other`, organizationId: org.id },
    });
    await expect(
      createMemoryInApp(
        null,
        { appRef: app.id, agentRef: other.id, memoryClass: 'app', name: 'x' },
        asUser(adminUser.id),
      ).catch((e) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('AGENT_NOT_INSTALLED');
  });

  it('rejects an uninstalled app', async () => {
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    await expect(
      createMemoryInApp(
        null,
        { appRef: app.id, agentRef: agent.id, memoryClass: 'app', name: 'x' },
        asUser(adminUser.id),
      ).catch((e) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('APP_UNINSTALLED');
  });

  it('deterministically aliases a duplicate app-mem name instead of conflicting (#697 Stage 3)', async () => {
    // Pre-v2, a duplicate app-mem name threw MEMORY_URN_CONFLICT (the URN was
    // namespaced under app+agent). v2 flattens app-mem to `<org>:<slug>`, so a
    // live collision now DETERMINISTICALLY aliases with the agent slug via
    // mintLocalSlug — two same-named app-mems coexist, distinguished by columns.
    const args = { appRef: app.id, agentRef: agent.id, memoryClass: 'app', name: 'Dup' };
    const first = await createMemoryInApp(null, args, asUser(adminUser.id));
    expect(first.urn).toBe(`${org.urn}:dup`);
    const second = await createMemoryInApp(null, { ...args }, asUser(adminUser.id));
    expect(second.urn).toBe(`${org.urn}:dup-coach`);
  });

  it('rejects a personal create with no authenticated user', async () => {
    await expect(
      createMemoryInApp(
        null,
        { appRef: app.id, agentRef: agent.id, memoryClass: 'personal', name: 'x' },
        { db, appId: app.id } as Context,
      ).catch((e) => {
        throw new Error(code(e));
      }),
    ).rejects.toThrow('UNAUTHENTICATED');
  });
});

describe('#1405 — createMemoryInApp inherits a user-owned App tenant', () => {
  let owner: { id: string; handle: string };
  let ownedAgent: { id: string };
  let ownedApp: { id: string };

  beforeEach(async () => {
    owner = await db.user.create({
      data: { githubId: 10, githubUsername: 'personal-owner', handle: 'personal-owner' },
    });
    ownedAgent = await db.agent.create({
      data: { id: generateId(), name: 'Personal agent', urn: `${owner.handle}:agent`, ownerUserId: owner.id },
    });
    ownedApp = await db.app.create({
      data: { id: generateId(), name: 'Personal app', urn: `${owner.handle}:app`, ownerUserId: owner.id },
    });
    await createDbAppAgent(db, ownedApp.id, ownedAgent.id);
    await createDbAppMember(db, ownedApp.id, owner.id, 'owner');
  });

  it.each(['app', 'knowledge'] as const)(
    'creates %s under the App owner and keeps owner-only read/write access',
    async (memoryClass) => {
      const mem = await createMemoryInApp(
        null,
        { appRef: ownedApp.id, agentRef: ownedAgent.id, memoryClass, name: `${memoryClass} notes` },
        asUser(owner.id),
      );
      const stored = await db.memory.findUniqueOrThrow({ where: { id: mem.id } });
      expect(stored).toMatchObject({
        class: memoryClass,
        appId: ownedApp.id,
        organizationId: null,
        ownerUserId: owner.id,
        userId: null,
      });
      expect(stored.urn).toBe(`${owner.handle}:${memoryClass}-notes`);
      expect(await db.node.count({ where: { memoryId: mem.id } })).toBe(0);

      expect(await resolvers.Query.memory(null, { ref: mem.id }, asUser(owner.id))).toMatchObject({ id: mem.id });
      expect(await resolvers.Query.memory(null, { ref: mem.id }, asUser(outsiderUser.id))).toBeNull();
      expect(await resolvers.Query.memory(null, { ref: mem.id }, { ...asUser(outsiderUser.id), roles: ['ADMIN'] })).toBeNull();
      expect(await getAccessibleMemoryIds(asUser(owner.id))).toContain(mem.id);
      expect(await getAccessibleMemoryIds(asUser(outsiderUser.id))).not.toContain(mem.id);
      await expect(requireMemoryWriteAccess(asUser(owner.id), mem.id)).resolves.toBeUndefined();
      await expect(requireMemoryWriteAccess(asUser(outsiderUser.id), mem.id)).rejects.toThrow(/Forbidden/);

      const link = await db.agentMemoryItem.findUnique({
        where: { agentId_memoryId: { agentId: ownedAgent.id, memoryId: mem.id } },
      });
      expect(link?.role ?? null).toBe(memoryClass === 'knowledge' ? 'read' : null);
      expect((await getAppMemoryAccess(db, ownedApp.id, { callerUserId: owner.id })).get(mem.id)).toBe('READ_ONLY');
      expect(await canReadMemory(db, { userId: owner.id, roles: [] }, mem.id)).toBe(true);
      expect(await canReadMemory(db, { userId: outsiderUser.id, roles: ['ADMIN'] }, mem.id)).toBe(false);
      // #5398: a pure key of the App reads the App's own shared app-class memory (the user-owned App's exception to
      // admissibleFoldRows rule 2), and nothing wider: a knowledge memory created in the same App stays unreadable to it.
      expect(await canReadMemory(db, { appId: ownedApp.id, roles: [] }, mem.id)).toBe(memoryClass === 'app');
    },
  );

  it.each(['app', 'knowledge'] as const)('refuses %s creation by a non-owner, including a platform admin', async (memoryClass) => {
    const args = { appRef: ownedApp.id, agentRef: ownedAgent.id, memoryClass, name: 'Forbidden notes' };
    await expect(createMemoryInApp(null, args, asUser(outsiderUser.id))).rejects.toThrow(/Forbidden/);
    await expect(createMemoryInApp(null, args, { ...asUser(outsiderUser.id), roles: ['ADMIN'] })).rejects.toThrow(/Forbidden/);
    expect(await db.memory.count({ where: { appId: ownedApp.id, name: args.name } })).toBe(0);
  });

  it.each(['personal', 'private'] as const)('#5186: a user-owned App admits a %s memory, the owner as tenant, no organization', async (memoryClass) => {
    const m = await createMemoryInApp(
      null,
      { appRef: ownedApp.id, agentRef: ownedAgent.id, memoryClass },
      asUser(owner.id),
    );
    expect(m.urn).toBe(`${owner.handle}:app-${owner.handle}-${memoryClass}`);
    expect(await db.memory.findUniqueOrThrow({ where: { id: m.id } })).toMatchObject({
      ownerUserId: owner.id, userId: owner.id, organizationId: null, appId: ownedApp.id,
    });
  });
});

describe('#653 — app-scoped knowledge is App-internal (no org-wide leak)', () => {
  let knowledgeId: string;
  let knowledgeUrn: string;
  let orgContributor: { id: string }; // org CONTRIBUTOR, NOT an App member

  beforeEach(async () => {
    const mem = await createMemoryInApp(
      null,
      { appRef: app.id, agentRef: agent.id, memoryClass: 'knowledge', name: 'App docs' },
      asUser(adminUser.id),
    );
    knowledgeId = mem.id;
    knowledgeUrn = mem.urn;
    orgContributor = await db.user.create({ data: { githubId: 7, githubUsername: 'contrib' } });
    await db.orgMember.create({
      data: { organizationId: org.id, userId: orgContributor.id, role: 'CONTRIBUTOR' },
    });
  });

  it('is NOT org-wide readable (getOrgReadableMemoryIds excludes it)', async () => {
    const ids = await getOrgReadableMemoryIds(db, orgContributor.id);
    expect(ids).not.toContain(knowledgeId);
  });

  it("is NOT in a non-App org member's accessible set (portal node gate)", async () => {
    const ids = await getAccessibleMemoryIds(asUser(orgContributor.id));
    expect(ids).not.toContain(knowledgeId);
  });

  it('is an App candidate, but a userless caller gains no item-derived authority (#3292)', async () => {
    expect((await getAppMemoryCandidates(db, app.id)).get(knowledgeId)).toBe('READ_ONLY');
    expect((await getAppMemoryAccess(db, app.id)).has(knowledgeId)).toBe(false);
  });

  it('is NOT writable by a JWT org CONTRIBUTOR (requireMemoryWriteAccess)', async () => {
    await expect(
      requireMemoryWriteAccess(asUser(orgContributor.id), knowledgeId),
    ).rejects.toThrow(/Forbidden/);
  });

  it('DOES stay writable by an org ADMIN (management bypass)', async () => {
    await expect(
      requireMemoryWriteAccess({ db, userId: adminUser.id, roles: ['ADMIN'] } as Context, knowledgeId),
    ).resolves.toBeUndefined();
  });

  it('effectiveAccess does not over-report for a non-App org CONTRIBUTOR', async () => {
    const effectiveAccess = resolvers.Query.effectiveAccess as (
      _: unknown,
      args: { user: string; resource: string },
      ctx: Context,
    ) => Promise<any>;
    // Self-audit is ungated — the CONTRIBUTOR asks about their OWN access.
    const res = await effectiveAccess(
      null,
      { user: orgContributor.id, resource: `hrn:memory:${knowledgeUrn}` },
      asUser(orgContributor.id),
    );
    expect(res.canRead).toBe(false);
    expect(res.canWrite).toBe(false);
  });

  it('stays App-internal even if set PUBLIC (unauthenticated read excludes it)', async () => {
    await db.memory.update({ where: { id: knowledgeId }, data: { visibility: 'PUBLIC' } });
    // Unauthenticated context → the public-only branch, which now excludes
    // app-scoped rows.
    const ids = await getAccessibleMemoryIds({ db, roles: [] } as Context);
    expect(ids).not.toContain(knowledgeId);
  });
});

describe('attachMemoryToApp', () => {
  /** A free-standing personal memory owned by `userId` (app_id NULL, agent NULL). */
  async function freeStandingPersonal(userId: string, orgId = org.id, urnSlug = 'my-notes') {
    return db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgId,
        urn: `${orgId === org.id ? org.urn : orgId}:${urnSlug}`,
        name: urnSlug,
        class: 'personal',
        userId,
        visibility: null,
      },
    });
  }

  /** #5185: attach LINKS; the memory row must come out byte-identical. */
  const rowOf = (id: string) => db.memory.findUniqueOrThrow({ where: { id } });
  const linksOf = (memoryId: string) => db.appMemoryLink.findMany({ where: { memoryId } });

  it('links a free-standing personal memory owned by an App member and changes nothing on the memory', async () => {
    const mem = await freeStandingPersonal(memberUser.id);
    const before = await rowOf(mem.id);
    const out = await attachMemoryToApp(
      null,
      { memoryRef: mem.id, appRef: app.id, agentRef: agent.id },
      asUser(memberUser.id),
    );
    expect(out.id).toBe(mem.id);
    expect(out.appId).toBeNull();
    expect(out.userMemoryOfAgentId).toBeNull();
    expect(out.urn).toBe(mem.urn);
    expect(await rowOf(mem.id)).toEqual(before);
    expect(await linksOf(mem.id)).toMatchObject([{ appId: app.id, memoryId: mem.id, attachedBy: memberUser.id }]);
  });

  it('refuses a memory the attacher stops reading before the link is written (MEMORY_NOT_FOUND), writing no link', async () => {
    const mem = await freeStandingPersonal(adminUser.id);
    const transaction = db.$transaction.bind(db);
    let lost = false;
    const raceDb = new Proxy(db, {
      get(target, key) {
        if (key === '$transaction') {
          return async (work: Parameters<typeof transaction>[0]) => {
            if (!lost) {
              lost = true;
              // The memory changes hands between the preflight and the anchored write.
              await db.memory.update({ where: { id: mem.id }, data: { userId: memberUser.id } });
            }
            return transaction(work as never);
          };
        }
        return Reflect.get(target, key);
      },
    });
    await expect(attachMemoryToApp(null, {
      memoryRef: mem.id, appRef: app.id, agentRef: agent.id,
    }, { db: raceDb, userId: adminUser.id, roles: [] })).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect(lost).toBe(true);
    expect(await linksOf(mem.id)).toEqual([]);
    expect(await rowOf(mem.id)).toMatchObject({ userId: memberUser.id, appId: null, userMemoryOfAgentId: null });
  });

  it('links a memory that is already scoped to an App, and writes nothing to it', async () => {
    const mem = await createMemoryInApp(
      null,
      { appRef: app.id, agentRef: agent.id, memoryClass: 'personal', name: 'Already' },
      asUser(memberUser.id),
    );
    const before = await rowOf(mem.id);
    await attachMemoryToApp(null, { memoryRef: mem.id, appRef: app.id, agentRef: agent.id }, asUser(memberUser.id));
    expect(await rowOf(mem.id)).toEqual(before);
    expect(await linksOf(mem.id)).toHaveLength(1);
  });

  it('does not leak another user\'s app-scoped state to a non-owner (FORBIDDEN, not MEMORY_ALREADY_APP_SCOPED)', async () => {
    const theirs = await createMemoryInApp(
      null,
      { appRef: app.id, agentRef: agent.id, memoryClass: 'private', name: 'Theirs' },
      asUser(memberUser.id),
    );
    // adminUser is an App member but not the owner — never a state-revealing
    // error. #1381: they cannot open this private memory, so it answers as a
    // missing one (stronger than the old FORBIDDEN, which confirmed existence).
    await expect(
      attachMemoryToApp(
        null,
        { memoryRef: theirs.id, appRef: app.id, agentRef: agent.id },
        asUser(adminUser.id),
      ).catch((e) => {
        // A direct resolver call sees the typed error's own `code`; formatError
        // maps it into extensions on the wire.
        throw new Error(code(e) ?? (e as { code?: string }).code);
      }),
    ).rejects.toThrow('MEMORY_NOT_FOUND');
  });

  it('rejects attaching a memory the caller does not own', async () => {
    const mem = await freeStandingPersonal(memberUser.id);
    // adminUser is an App member but not the owner, and (#1381) cannot open
    // this personal memory, so it answers as a missing one.
    await expect(
      attachMemoryToApp(
        null,
        { memoryRef: mem.id, appRef: app.id, agentRef: agent.id },
        asUser(adminUser.id),
      ).catch((e) => {
        // A direct resolver call sees the typed error's own `code`; formatError
        // maps it into extensions on the wire.
        throw new Error(code(e) ?? (e as { code?: string }).code);
      }),
    ).rejects.toThrow('MEMORY_NOT_FOUND');
  });

  it('links an org knowledge memory the attacher reads (any class but system), writing nothing to it', async () => {
    const knowledge = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `${org.urn}:kb`,
        name: 'kb',
        class: 'knowledge',
        visibility: 'ORGANIZATION',
      },
    });
    const before = await rowOf(knowledge.id);
    await attachMemoryToApp(null, { memoryRef: knowledge.id, appRef: app.id, agentRef: agent.id }, asUser(adminUser.id));
    expect(await rowOf(knowledge.id)).toEqual(before);
    expect(await linksOf(knowledge.id)).toMatchObject([{ attachedBy: adminUser.id }]);
  });

  it('links an own memory of another organization (no ORGANIZATION_MISMATCH any more)', async () => {
    const org2 = await db.organization.create({ data: { id: generateId(), name: 'org-b', urn: 'org-b' } });
    const mem = await freeStandingPersonal(memberUser.id, org2.id, 'cross-org');
    const before = await rowOf(mem.id);
    await attachMemoryToApp(null, { memoryRef: mem.id, appRef: app.id, agentRef: agent.id }, asUser(memberUser.id));
    expect(await rowOf(mem.id)).toEqual(before);
    expect(await linksOf(mem.id)).toHaveLength(1);
  });
});
