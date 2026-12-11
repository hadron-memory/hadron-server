import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { getPrimaryAgentId } from '../../../lib/appAgent.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { randomBytes } from 'node:crypto';
import { hashAppKey } from '../../../../auth/middleware/auth.js';
import { resolveAuthContext } from '../../../lib/requestSessionBinding.js';
import { attributedRequestActivity } from '../../../../analytics/lib/usageRecorder.js';
import { runSessionReaper } from '../../../jobs/reapSessions.js';
import { cleanupAnonymousMemories } from '../../../../core/jobs/cleanupAnonymousMemories.js';

// Prevent git writes
vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

let orgA: { id: string; urn: string };
let orgB: { id: string; urn: string };
let adminUser: { id: string };
let agent: { id: string; organizationId: string | null; urn: string };
let app: { id: string };
let app2: { id: string };

function ctx(overrides: Partial<Context> = {}): Context {
  return { db, ...overrides };
}

// PR3: Query.nodes was replaced by Query.findNodes. This helper preserves the
// old list-of-nodes shape so the access-scoping assertions below are unchanged.
async function listNodes(args: any, ctx: any) {
  const res = await resolvers.Query.findNodes(null, args, ctx);
  return res.hits.map((h) => h.node);
}

// Admin context for ADMIN-only mutations
function adminCtx(overrides: Partial<Context> = {}): Context {
  return { db, roles: ['ADMIN'], userId: adminUser.id, ...overrides };
}

// App Key context (no active session)
function appCtx(appId: string, overrides: Partial<Context> = {}): Context {
  return { db, appId, roles: [], organizationId: orgA.id, ...overrides };
}

beforeEach(async () => {
  await cleanDb(db);

  // Normal orgs — an admin non-member resolves orgA by ref below (spec 048:
  // every org is listable, so a platform admin may resolve any org by ref).
  orgA = await db.organization.create({
    data: { id: generateId(), name: 'org-a', urn: 'org-a' },
  });
  orgB = await db.organization.create({
    data: { id: generateId(), name: 'org-b', urn: 'org-b' },
  });

  adminUser = await db.user.create({
    data: { githubId: 9001, githubUsername: 'admin-user', roles: ['ADMIN'] },
  });

  agent = await db.agent.create({
    data: {
      id: generateId(),
      organizationId: orgA.id,
      urn: 'org-a:juno',
      name: 'juno',
      description: 'Test chatbot',
      type: 'CHATBOT',
      surfaces: ['api'],
      visibility: 'ORGANIZATION',
    },
  });

  app = await db.app.create({
    data: {
      id: generateId(),
      organizationId: orgA.id,
      name: 'Test App',
      urn: 'org-a:test-app',
      createUserPermission: 'EXPLICIT',
      identifyUserMethod: 'USER_ID',
      sessionTimeoutSeconds: 900,
      anonymousTtlDays: 7,
    },
  });

  app2 = await db.app.create({
    data: {
      id: generateId(),
      organizationId: orgB.id,
      name: 'Other App',
      urn: 'org-b:other-app',
    },
  });

  // 023-app-shape Phase 2b: Authorize app to operate agent via AppAgent join.
  await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
});

// ---------------------------------------------------------------------------
// App CRUD
// ---------------------------------------------------------------------------

describe('App CRUD', () => {
  it('creates an app with defaults', async () => {
    const result = await resolvers.Mutation.createApp(
      {},
      { orgRef: orgA.id, agentRef: agent.id, name: 'Wizard App' },
      adminCtx(),
    );
    expect(result.name).toBe('Wizard App');
    expect(result.organizationId).toBe(orgA.id);
    expect(result.urn).toBe('org-a:wizard-app');
    expect(result.createUserPermission).toBe('EXPLICIT');
    expect(result.identifyUserMethod).toBe('USER_ID');
    expect(result.sessionTimeoutSeconds).toBe(900);
  });

  it('accepts an explicit URN slug', async () => {
    const result = await resolvers.Mutation.createApp(
      {},
      { orgRef: orgA.id, agentRef: agent.id, name: 'Custom', urn: 'my-custom-slug' },
      adminCtx(),
    );
    expect(result.urn).toBe('org-a:my-custom-slug');
  });

  // #5203 S3 (cor:urn:010:01): a duplicate NAME no longer refuses; the derived URN iterates. A SUPPLIED urn a live
  // App holds is still refused.
  it('a duplicate name iterates the derived URN; a supplied duplicate URN is rejected', async () => {
    const first = await resolvers.Mutation.createApp(
      {},
      { orgRef: orgA.id, agentRef: agent.id, name: 'Dup' },
      adminCtx(),
    );
    const second = await resolvers.Mutation.createApp(
      {},
      { orgRef: orgA.id, agentRef: agent.id, name: 'Dup' },
      adminCtx(),
    );
    expect(second.urn).toBe(`${first.urn}-2`);
    await expect(
      resolvers.Mutation.createApp(
        {},
        { orgRef: orgA.id, agentRef: agent.id, name: 'Dup', urn: 'dup' },
        adminCtx(),
      ),
    ).rejects.toThrow(/already exists/);
  });

  it('requires admin role to create an app', async () => {
    await expect(
      resolvers.Mutation.createApp(
        {},
        { orgRef: orgA.id, agentRef: agent.id, name: 'Noob App' },
        ctx({ userId: 'random-user' }),
      ),
    ).rejects.toThrow('Forbidden');
  });

  it('generates an App Key with the hdr_app_ prefix', async () => {
    const { rawKey, key } = await resolvers.Mutation.createAppKey(
      {},
      { appRef: app.id, label: 'test-key' },
      adminCtx(),
    );
    expect(rawKey).toMatch(/^hdr_app_[0-9a-f]{64}$/);
    expect(key.keyPreview).toContain('hdr_app_');
    // The hash is stored, not the raw key
    const stored = await db.appKey.findUnique({ where: { id: key.id } });
    expect(stored?.keyHash).not.toBe(rawKey);
  });

  it('revokes an App Key', async () => {
    const { key } = await resolvers.Mutation.createAppKey(
      {},
      { appRef: app.id },
      adminCtx(),
    );
    await resolvers.Mutation.revokeAppKey({}, { id: key.id }, adminCtx());
    const after = await db.appKey.findUnique({ where: { id: key.id } });
    expect(after?.revokedAt).not.toBeNull();
  });

  it('adds and removes agents from an app', async () => {
    // Remove existing, then re-add
    await resolvers.Mutation.removeAgentFromApp(
      {},
      { appRef: app.id, agentRef: agent.id },
      adminCtx(),
    );
    // 023-app-shape Phase 2b: App→Agent is N:M via AppAgent; "removed"
    // means the AppAgent row is gone.
    expect(await getPrimaryAgentId(db, app.id)).toBeNull();

    await resolvers.Mutation.addAgentToApp(
      {},
      { appRef: app.id, agentRef: agent.id },
      adminCtx(),
    );
    expect(await getPrimaryAgentId(db, app.id)).toBe(agent.id);
  });

  it('conceals a foreign non-public agent without an active grant', async () => {
    const otherAgent = await db.agent.create({
      data: {
        id: generateId(),
        organizationId: orgB.id,
        urn: 'org-b:other',
        name: 'other',
      },
    });
    await expect(
      resolvers.Mutation.addAgentToApp(
        {},
        { appRef: app.id, agentRef: otherAgent.id },
        adminCtx(),
      ),
    ).rejects.toThrow(/AGENT_NOT_FOUND/);
  });
});

// ---------------------------------------------------------------------------
// createAppUser
// ---------------------------------------------------------------------------

describe('createAppUser', () => {
  it('creates a new User with identityProvider=APP', async () => {
    const user = await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42', handle: 'alice', name: 'Alice' },
      appCtx(app.id),
    );
    expect(user.externalAppId).toBe(app.id);
    expect(user.externalId).toBe('mm-42');
    expect(user.identityProvider).toBe('APP');
    expect(user.handle).toBe('alice');
  });

  it('assigns a random handle when none is supplied (NOT NULL, spec 047)', async () => {
    const user = await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-99', name: 'Nameless' },
      appCtx(app.id),
    );
    // App end-users are not seeded from name/email/externalId (no PII leak into a
    // global handle) — a bare random handle, never null.
    expect(user.handle).toMatch(/^[0-9a-f]{12}$/);
  });

  it('ignores an illegal handle arg (random, not sanitized from the value)', async () => {
    const user = await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-77', handle: 'Jane Doe' },
      appCtx(app.id),
    );
    // "Jane Doe" is not URN-legal → must NOT become "jane-doe"; falls to random.
    expect(user.handle).not.toBe('jane-doe');
    expect(user.handle).toMatch(/^[0-9a-f]{12}$/);
  });

  it('is idempotent on the same externalId', async () => {
    const u1 = await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const u2 = await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    expect(u1.id).toBe(u2.id);
  });

  it('requires App Key auth', async () => {
    await expect(
      resolvers.Mutation.createAppUser({}, { externalId: 'mm-42' }, ctx()),
    ).rejects.toThrow('Forbidden');
  });

  it('respects createUserPermission=DENY', async () => {
    await db.app.update({
      where: { id: app.id },
      data: { createUserPermission: 'DENY' },
    });
    await expect(
      resolvers.Mutation.createAppUser({}, { externalId: 'mm-42' }, appCtx(app.id)),
    ).rejects.toThrow(/cannot create users/);
  });
});

// ---------------------------------------------------------------------------
// startAgentSession + access filter
// ---------------------------------------------------------------------------

describe('startAgentSession', () => {
  it('DY-3: stamps the App ceiling by default; an App with agentSessionsExpire=false stamps none unless asked', async () => {
    const ceilingMs = (await db.app.findUniqueOrThrow({ where: { id: app.id } })).sessionTimeoutSeconds * 1000;
    const before = Date.now();
    const dflt = await resolvers.Mutation.startAgentSession({}, { agentRef: agent.id }, appCtx(app.id));
    expect(dflt.expiresAt).not.toBeNull();
    expect(new Date(dflt.expiresAt).getTime()).toBeGreaterThanOrEqual(before + ceilingMs);
    expect(new Date(dflt.expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + ceilingMs);

    const updated = await resolvers.Mutation.updateApp({}, { ref: app.id, agentSessionsExpire: false }, adminCtx());
    expect(updated.agentSessionsExpire).toBe(false);
    const open = await resolvers.Mutation.startAgentSession({}, { agentRef: agent.id }, appCtx(app.id));
    expect(open.expiresAt).toBeNull();
    // A caller that asks for an expiry still gets one, capped by the App ceiling.
    const asked = await resolvers.Mutation.startAgentSession(
      {}, { agentRef: agent.id, sessionTimeoutSeconds: 99_999 }, appCtx(app.id),
    );
    expect(new Date(asked.expiresAt).getTime()).toBeLessThanOrEqual(Date.now() + ceilingMs);
  });

  it('DY-3 end to end (#1661 review, local P1): a no-expiry session BINDS through a real App key, counts its drives, reads live and survives the reaper', async () => {
    await resolvers.Mutation.updateApp({}, { ref: app.id, agentSessionsExpire: false }, adminCtx());
    const s = await resolvers.Mutation.startAgentSession({}, { agentRef: agent.id }, appCtx(app.id));
    expect(s.expiresAt).toBeNull();

    // Through the real auth path, header and all.
    const raw = `hdr_app_${randomBytes(32).toString('hex')}`;
    await db.appKey.create({ data: { id: generateId(), appId: app.id, keyHash: hashAppKey(raw), keyPreview: raw.slice(-6) } });
    const auth = await resolveAuthContext(
      { headers: { authorization: `Bearer ${raw}`, 'x-hadron-session': s.id } } as never, db,
    );
    expect(auth.appId).toBe(app.id);
    expect(auth.sessionId).toBe(s.id);

    // A drive through it counts (live, owned by bindSession's rule).
    expect(await attributedRequestActivity(db, auth, s.id)).toBe(true);

    // GraphQL reads of the row are null-safe and report it live.
    const ctxFromAuth = { db, ...auth, roles: [] } as unknown as Context;
    const row = await resolvers.Query.session({}, { id: s.id }, ctxFromAuth);
    expect(row?.expiresAt).toBeNull();
    expect(await (resolvers as any).Session.isLive(row, {}, ctxFromAuth)).toBe(true);

    // The hard-expiry sweep leaves it alone: there is no promise to enforce.
    await runSessionReaper(db as never);
    expect((await db.session.findUniqueOrThrow({ where: { id: s.id } })).endedAt).toBeNull();
  });

  it('refuses an uninstalled App key before provisioning anonymous memory (#1001)', async () => {
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
    const memoryCount = await db.memory.count();
    await expect(resolvers.Mutation.startAgentSession(
      {}, { agentRef: agent.id }, appCtx(app.id),
    )).rejects.toMatchObject({ extensions: { code: 'APP_UNINSTALLED' } });
    expect(await db.session.count()).toBe(0);
    expect(await db.memory.count()).toBe(memoryCount);
    await db.app.update({ where: { id: app.id }, data: { uninstalledAt: null } });
    const session = await resolvers.Mutation.startAgentSession(
      {}, { agentRef: agent.id }, appCtx(app.id),
    );
    expect(session.appId).toBe(app.id);
    expect(await db.memory.count()).toBe(memoryCount + 1);
  });

  it('waits for an in-flight uninstall before provisioning anonymous memory', async () => {
    let releaseUninstall!: () => void;
    let didUpdate!: () => void;
    const release = new Promise<void>((resolve) => { releaseUninstall = resolve; });
    const updated = new Promise<void>((resolve) => { didUpdate = resolve; });
    const memoryCount = await db.memory.count();
    const uninstall = db.$transaction(async (tx) => {
      await tx.app.update({ where: { id: app.id }, data: { uninstalledAt: new Date() } });
      didUpdate();
      await release;
    });
    await updated;
    try {
      const attempted = expect(resolvers.Mutation.startAgentSession(
        {}, { agentRef: agent.id }, appCtx(app.id),
      )).rejects.toMatchObject({ extensions: { code: 'APP_UNINSTALLED' } });
      await new Promise((resolve) => setTimeout(resolve, 100));
      releaseUninstall();
      await uninstall;
      await attempted;
      expect(await db.session.count({ where: { appId: app.id } })).toBe(0);
      expect(await db.memory.count()).toBe(memoryCount);
    } finally {
      releaseUninstall();
      await uninstall;
    }
  });

  it('lazily provisions a user memory on first session', async () => {
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );
    expect(session.appId).toBe(app.id);
    expect(session.agentId).toBe(agent.id);
    expect(session.memoryId).toBeTruthy();
    expect(session.expiresAt).toBeTruthy();

    const mem = await db.memory.findUnique({ where: { id: session.memoryId! } });
    expect(mem?.userMemoryOfAgentId).toBe(agent.id);
    expect(mem?.visibility).toBeNull();
    // #697 Stage 3: per-user memories store a FLAT single-atom v2 urn
    // (`<org>:<opaqueId>`); the app-user scope lives in the columns, not the URN.
    expect(mem?.urn?.split(':')).toHaveLength(2);
    expect(mem?.urn).not.toContain(':app-user:');
  });

  it('reuses the same memory on subsequent sessions', async () => {
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const s1 = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );
    const s2 = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );
    expect(s2.memoryId).toBe(s1.memoryId);
    expect(s2.id).not.toBe(s1.id);
  });

  it('creates an anonymous memory with expiry when no externalUserId', async () => {
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id },
      appCtx(app.id),
    );
    const mem = await db.memory.findUnique({ where: { id: session.memoryId! } });
    expect(mem?.anonymousExpiresAt).not.toBeNull();
    // #697 Stage 3: anon memories store a FLAT single-atom v2 urn; the anon
    // scope lives in the columns (anonymousExpiresAt), not the URN path.
    expect(mem?.urn?.split(':')).toHaveLength(2);
    expect(mem?.urn).not.toContain(':anon:');
    // 7 days from now (app default)
    const secondsUntilExpiry = (mem!.anonymousExpiresAt!.getTime() - Date.now()) / 1000;
    expect(secondsUntilExpiry).toBeGreaterThan(6 * 24 * 60 * 60);
  });

  it('rejects unknown externalUserId under EXPLICIT permission', async () => {
    await expect(
      resolvers.Mutation.startAgentSession(
        {},
        { agentRef: agent.id, externalUserId: 'unknown-user' },
        appCtx(app.id),
      ),
    ).rejects.toThrow(/createAppUser/);
  });

  it('auto-creates users under IMPLICIT permission', async () => {
    await db.app.update({
      where: { id: app.id },
      data: { createUserPermission: 'IMPLICIT' },
    });
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'new-user' },
      appCtx(app.id),
    );
    expect(session.userId).toBeTruthy();
    const user = await db.user.findUnique({ where: { id: session.userId! } });
    expect(user?.externalId).toBe('new-user');
  });

  it('refuses agents not attached to the app', async () => {
    const otherAgent = await db.agent.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:other',
        name: 'other',
      },
    });
    await expect(
      resolvers.Mutation.startAgentSession(
        {},
        { agentRef: otherAgent.id, externalUserId: 'mm-42' },
        appCtx(app.id),
      ),
    ).rejects.toThrow(/not allowed to operate/);
  });

  it('clamps session timeout to the app ceiling', async () => {
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const session = await resolvers.Mutation.startAgentSession(
      {},
      {
        agentRef: agent.id,
        externalUserId: 'mm-42',
        sessionTimeoutSeconds: 999999, // well above the 900 ceiling
      },
      appCtx(app.id),
    );
    const secondsFromNow = (new Date(session.expiresAt!).getTime() - Date.now()) / 1000;
    expect(secondsFromNow).toBeLessThanOrEqual(901);
  });
});

// ---------------------------------------------------------------------------
// endAgentSession
// ---------------------------------------------------------------------------

describe('endAgentSession', () => {
  it('marks the session ended', async () => {
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );
    await resolvers.Mutation.endAgentSession({}, { sessionId: session.id }, appCtx(app.id));
    const after = await db.session.findUnique({ where: { id: session.id } });
    expect(after?.endedAt).not.toBeNull();
  });

  it('is idempotent', async () => {
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );
    await resolvers.Mutation.endAgentSession({}, { sessionId: session.id }, appCtx(app.id));
    const second = await resolvers.Mutation.endAgentSession(
      {},
      { sessionId: session.id },
      appCtx(app.id),
    );
    expect(second).toBe(true);
  });

  it('refuses to end a session belonging to a different app', async () => {
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );
    await expect(
      resolvers.Mutation.endAgentSession(
        {},
        { sessionId: session.id },
        appCtx(app2.id),
      ),
    ).rejects.toThrow(/not found/);
  });
});

// ---------------------------------------------------------------------------
// linkMemoryToUser
// ---------------------------------------------------------------------------

describe('linkMemoryToUser', () => {
  it('converts an anonymous memory to a user memory', async () => {
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id },
      appCtx(app.id),
    );
    const linked = await resolvers.Mutation.linkMemoryToUser(
      {},
      { memoryRef: session.memoryId!, externalUserId: 'mm-new' },
      appCtx(app.id),
    );
    expect(linked.anonymousExpiresAt).toBeNull();
    // #697 Stage 3: anon→user promotion re-mints a FLAT single-atom v2 urn; the
    // app-user scope lives in the columns, not the URN path (was `:app-user:`).
    expect(linked.urn.split(':')).toHaveLength(2);
    expect(linked.urn).not.toContain(':anon:');
    const user = await db.user.findFirst({
      where: { externalAppId: app.id, externalId: 'mm-new' },
    });
    expect(user).not.toBeNull();
    expect(linked.createdBy).toBe(user!.id);
  });

  it('refuses to link memories from another org', async () => {
    const foreignAgent = await db.agent.create({
      data: { id: generateId(), organizationId: orgB.id, urn: 'org-b:x', name: 'x' },
    });
    const foreignMem = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgB.id,
        urn: 'org-b:x:anon:zzz',
        name: 'foreign',
            class: 'knowledge',
        userMemoryOfAgentId: foreignAgent.id,
        anonymousExpiresAt: new Date(Date.now() + 86400000),
      },
    });
    await expect(
      resolvers.Mutation.linkMemoryToUser(
        {},
        { memoryRef: foreignMem.id, externalUserId: 'mm-42' },
        appCtx(app.id),
      ),
    ).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
  });

  // 007-entity-id-or-urn: linkMemoryToUser accepts memoryId as ID or URN.
  it('accepts a URN as memoryId input', async () => {
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id },
      appCtx(app.id),
    );
    // Look up the memory's URN; pass that instead of the ID.
    const memoryRow = await db.memory.findUniqueOrThrow({
      where: { id: session.memoryId! },
      select: { urn: true },
    });
    const linked = await resolvers.Mutation.linkMemoryToUser(
      {},
      { memoryRef: memoryRow.urn, externalUserId: 'mm-urn-input' },
      appCtx(app.id),
    );
    expect(linked.id).toBe(session.memoryId);
    expect(linked.anonymousExpiresAt).toBeNull();
    // #697 Stage 3: FLAT single-atom v2 urn post-promotion (scope in columns).
    expect(linked.urn.split(':')).toHaveLength(2);
    expect(linked.urn).not.toContain(':anon:');
  });
});

// ---------------------------------------------------------------------------
// Access filter — the security-critical part
// ---------------------------------------------------------------------------

describe('memoryAccessFilter (App Key session scoping)', () => {
  it('an App Key session can only see its own memory + agent system memory', async () => {
    // Set up: agent has a system memory, session is in a user memory
    const systemMem = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:juno-system',
        name: 'juno-system',
            class: 'knowledge',
        visibility: 'ORGANIZATION',
      },
    });
    await db.agent.update({
      where: { id: agent.id },
      data: { systemMemoryId: systemMem.id },
    });

    // Create another memory in the same org that should NOT be accessible
    const foreignMem = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:secret',
        name: 'secret',
            class: 'knowledge',
        visibility: 'ORGANIZATION',
      },
    });
    await db.node.create({
      data: {
        id: generateId(),
        memoryId: foreignMem.id,
        loc: 'secret-node',
        name: 'secret-node',
        content: 'DO NOT READ',
      },
    });

    // Start a session for user mm-42
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );

    // Nodes query — the security-critical path
    const sessionCtx = appCtx(app.id, { sessionId: session.id });
    const nodes = await listNodes({ limit: 1000 }, sessionCtx);

    // No nodes should leak from foreignMem
    for (const n of nodes) {
      expect(n.memoryId).not.toBe(foreignMem.id);
    }
    // The node from foreignMem definitely should not be there
    expect(nodes.find((n) => n.loc === 'secret-node')).toBeUndefined();
  });

  it('an App Key without a session sees nothing', async () => {
    // Foreign memory with a node
    const foreign = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:other',
        name: 'other',
            class: 'knowledge',
      },
    });
    await db.node.create({
      data: {
        id: generateId(),
        memoryId: foreign.id,
        loc: 'should-not-see',
        name: 'x',
      },
    });
    const nodes = await listNodes({ limit: 1000 }, appCtx(app.id));
    expect(nodes.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Anonymous memory cleanup job
// ---------------------------------------------------------------------------

describe('cleanupAnonymousMemories', () => {
  it('deletes memories whose anonymousExpiresAt is in the past', async () => {
    // Expired
    await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:juno:anon:expired',
        name: 'expired',
            class: 'knowledge',
        userMemoryOfAgentId: agent.id,
        anonymousExpiresAt: new Date(Date.now() - 86400000),
      },
    });
    // Not yet expired
    await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:juno:anon:fresh',
        name: 'fresh',
            class: 'knowledge',
        userMemoryOfAgentId: agent.id,
        anonymousExpiresAt: new Date(Date.now() + 86400000),
      },
    });
    // Not anonymous at all — a regular org memory
    await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:regular',
        name: 'regular',
            class: 'knowledge',
      },
    });

    const count = await cleanupAnonymousMemories(db);
    expect(count).toBe(1);
    const remaining = await db.memory.findMany({ where: { deletedAt: null } });
    expect(remaining.find((m) => m.urn === 'org-a:juno:anon:expired')).toBeUndefined();
    expect(remaining.find((m) => m.urn === 'org-a:juno:anon:fresh')).toBeTruthy();
    expect(remaining.find((m) => m.urn === 'org-a:regular')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Agent type + surfaces
// ---------------------------------------------------------------------------

describe('Organization memory listing', () => {
  it('excludes user memories from the org memories list', async () => {
    // Create a regular org memory
    await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:knowledge',
        name: 'knowledge',
            class: 'knowledge',
      },
    });
    // Create a user memory (via startAgentSession)
    await resolvers.Mutation.createAppUser(
      {},
      { externalId: 'mm-42' },
      appCtx(app.id),
    );
    const session = await resolvers.Mutation.startAgentSession(
      {},
      { agentRef: agent.id, externalUserId: 'mm-42' },
      appCtx(app.id),
    );
    // #697 Stage 3: the per-user memory now has a FLAT single-atom urn (no
    // `:app-user:` marker), so exclusion is asserted against its actual urn.
    const userMem = await db.memory.findUnique({ where: { id: session.memoryId! } });

    // Query the organization — should show the regular memory but not the user one
    const org = await resolvers.Query.organization(
      {},
      { ref: orgA.id },
      adminCtx(),
    );
    // #6153: the door preloads only the members; the memories come from the field's own resolver, as for a client.
    const orgMemUrns = (await resolvers.Organization.memories(org!, {}, adminCtx())).map((m: { urn: string }) => m.urn);
    expect(orgMemUrns).toContain('org-a:knowledge');
    expect(orgMemUrns).not.toContain(userMem!.urn);
  });
});

describe('Agent type + surfaces', () => {
  it('creates an ASSISTANT with mcp surface by default', async () => {
    const created = await resolvers.Mutation.createAgent(
      {},
      { orgRef: orgA.id, name: 'assistant-1' },
      adminCtx(),
    );
    expect(created.type).toBe('ASSISTANT');
    expect(created.surfaces).toEqual(['mcp']);
  });

  it('creates a CHATBOT with api surface when systemMemoryId is set', async () => {
    const sysMem = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: orgA.id,
        urn: 'org-a:sys',
        name: 'sys',
            class: 'knowledge',
      },
    });
    const created = await resolvers.Mutation.createAgent(
      {},
      { orgRef: orgA.id, name: 'bot-1', systemMemoryRef: sysMem.id },
      adminCtx(),
    );
    expect(created.type).toBe('CHATBOT');
    expect(created.surfaces).toEqual(['api']);
  });

  it('honors explicit type and surfaces', async () => {
    const created = await resolvers.Mutation.createAgent(
      {},
      {
        orgRef: orgA.id,
        name: 'custom-1',
        type: 'CHATBOT',
        surfaces: ['portal-chat', 'api'],
      },
      adminCtx(),
    );
    expect(created.type).toBe('CHATBOT');
    expect(created.surfaces).toEqual(['portal-chat', 'api']);
  });
});
