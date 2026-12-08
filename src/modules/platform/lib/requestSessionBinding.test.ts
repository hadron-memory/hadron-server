/**
 * The session a request names, bound to the credential it carries: the `X-Hadron-Session` header through
 * `resolveAuthContext` (the credential step, then the binding).
 *
 * Moved here from `auth/middleware/auth.test.ts` by #6153 (slice B of the `auth` pilot) with the code they test
 * (`./requestSessionBinding.ts`): the five header tests of "App Key auth" and the whole of "User-principal session
 * binding (#934)", under the names they had. No test changed; the two fixture helpers are copies.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { SignJWT } from 'jose';
import type { Request } from 'express';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { hashUserApiKey, USER_API_KEY_PREFIX } from '../../auth/middleware/auth.js';
import { resolveAuthContext } from './requestSessionBinding.js';

// JWT_SECRET is set in vitest.config.ts env

beforeEach(async () => {
  await cleanDb(db);
});

async function makeJwt(
  payload: Record<string, unknown>,
  opts: { issuer?: string; audience?: string; expiry?: string } = {},
): Promise<string> {
  const secret = new TextEncoder().encode(process.env.JWT_SECRET!);
  return new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setIssuer(opts.issuer ?? 'hadron-server')
    .setAudience(opts.audience ?? 'hadron')
    .setExpirationTime(opts.expiry ?? '7d')
    .sign(secret);
}

describe('resolveAuthContext', () => {
  describe('App Key auth', () => {
    async function createAppWithKey(): Promise<{ appId: string; rawKey: string }> {
      const org = await db.organization.create({
        data: { id: 'org-app-test', name: 'org-app-test', urn: 'org-app-test' },
      });
      const app = await db.app.create({
        data: {
          id: 'app-1',
          organizationId: org.id,
          name: 'Test App',
          urn: 'org-app-test:test-app',
        },
      });
      // Generate a raw key and its SHA-256 hash — mirrors the createAppKey resolver
      const { createHash, randomBytes } = await import('crypto');
      const rawKey = 'hdr_app_' + randomBytes(32).toString('hex');
      const keyHash = createHash('sha256').update(rawKey).digest('hex');
      await db.appKey.create({
        data: {
          id: 'key-1',
          appId: app.id,
          keyHash,
          keyPreview: rawKey.slice(0, 12) + '...',
        },
      });
      return { appId: app.id, rawKey };
    }

    it('binds sessionId from X-Hadron-Session header when session is active', async () => {
      const { appId, rawKey } = await createAppWithKey();
      await db.agent.create({
        data: { id: 'agent-1', organizationId: 'org-app-test', urn: 'org-app-test:a', name: 'a' },
      });
      await db.memory.create({
        data: {
      class: 'knowledge', id: 'mem-1', organizationId: 'org-app-test', urn: 'org-app-test:m', name: 'm' },
      });
      await db.session.create({
        data: {
          id: 'sess-1',
          appId,
          agentId: 'agent-1',
          memoryId: 'mem-1',
          type: 'CHATBOT',
          expiresAt: new Date(Date.now() + 60000),
        },
      });
      const req = {
        headers: {
          authorization: `Bearer ${rawKey}`,
          'x-hadron-session': 'sess-1',
        },
      } as unknown as Request;
      const ctx = await resolveAuthContext(req, db);
      expect(ctx.appId).toBe(appId);
      expect(ctx.sessionId).toBe('sess-1');
      expect(ctx.sessionBindingRefused).toBeUndefined();
    });

    it('#1661 review (Rook P2-1, DY-5): a NO-expiry session binds while recent and stops binding once dormant', async () => {
      const { appId, rawKey } = await createAppWithKey();
      await db.app.update({ where: { id: appId }, data: { sessionDormancyDays: 30 } });
      const at = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000);
      await db.session.create({ data: { id: 'sess-recent', appId, type: 'CHATBOT', startedAt: at(10), updatedAt: at(10) } });
      await db.session.create({ data: { id: 'sess-forgotten', appId, type: 'CHATBOT', startedAt: at(400), updatedAt: at(400) } });
      // A hard expiry, not dormancy, bounds a session that has one.
      await db.session.create({ data: { id: 'sess-bounded', appId, type: 'CHATBOT', startedAt: at(400), updatedAt: at(400), expiresAt: new Date(Date.now() + 60000) } });
      const bind = async (id: string) => (await resolveAuthContext(
        { headers: { authorization: `Bearer ${rawKey}`, 'x-hadron-session': id } } as unknown as Request, db,
      )).sessionId;
      expect(await bind('sess-recent')).toBe('sess-recent');
      expect(await bind('sess-forgotten')).toBeUndefined();
      expect(await bind('sess-bounded')).toBe('sess-bounded');
    });

    it('ignores expired sessions', async () => {
      const { appId, rawKey } = await createAppWithKey();
      await db.agent.create({
        data: { id: 'agent-2', organizationId: 'org-app-test', urn: 'org-app-test:b', name: 'b' },
      });
      await db.memory.create({
        data: {
      class: 'knowledge', id: 'mem-2', organizationId: 'org-app-test', urn: 'org-app-test:m2', name: 'm2' },
      });
      await db.session.create({
        data: {
          id: 'sess-2',
          appId,
          agentId: 'agent-2',
          memoryId: 'mem-2',
          type: 'CHATBOT',
          expiresAt: new Date(Date.now() - 60000),
        },
      });
      const req = {
        headers: {
          authorization: `Bearer ${rawKey}`,
          'x-hadron-session': 'sess-2',
        },
      } as unknown as Request;
      const ctx = await resolveAuthContext(req, db);
      expect(ctx.appId).toBe(appId);
      expect(ctx.sessionId).toBeUndefined();
      // #1705: the request still proceeds, but it is marked as having named a
      // session it cannot use, so agent-task writes refuse instead of acting
      // as the bare credential.
      expect(ctx.sessionBindingRefused).toBe(true);
    });

    it('refuses to bind a session belonging to another app', async () => {
      const { rawKey } = await createAppWithKey();
      // Create a second app and its session
      await db.organization.create({
        data: { id: 'org-other', name: 'other', urn: 'other' },
      });
      await db.app.create({
        data: { id: 'app-other', organizationId: 'org-other', name: 'Other', urn: 'other:other' },
      });
      await db.agent.create({
        data: { id: 'agent-other', organizationId: 'org-other', urn: 'other:a', name: 'a' },
      });
      await db.memory.create({
        data: {
      class: 'knowledge', id: 'mem-other', organizationId: 'org-other', urn: 'other:m', name: 'm' },
      });
      await db.session.create({
        data: {
          id: 'sess-other',
          appId: 'app-other',
          agentId: 'agent-other',
          memoryId: 'mem-other',
          type: 'CHATBOT',
          expiresAt: new Date(Date.now() + 60000),
        },
      });
      const req = {
        headers: {
          authorization: `Bearer ${rawKey}`,
          'x-hadron-session': 'sess-other',
        },
      } as unknown as Request;
      const ctx = await resolveAuthContext(req, db);
      expect(ctx.sessionId).toBeUndefined();
      expect(ctx.sessionBindingRefused).toBe(true);
    });

    /**
     * #943 regression. `Session.appId` used to be writable ONLY by an App key,
     * so "this session names my App" and "my App created this session" were
     * the same statement. `SessionInput.appRef` (PR #944) lets a MEMBER stamp
     * it, and the session id is caller-generated — so this binding check is
     * now the only thing standing between a caller-suppliable column and
     * `getAccessibleMemoryIds`'s App-key-with-session branch
     * (`resolvers.helpers.ts:926`), which returns the session's memory + the
     * bound agent's system memory AS the accessible set.
     *
     * Both directions are pinned: a foreign App's key must not bind a session
     * merely because a user stamped that session with some App, and the named
     * App's key must still bind (the feature would be inert otherwise).
     */
    it('binds by the session App, not by who created it (#943 caller-suppliable appId)', async () => {
      const { appId, rawKey } = await createAppWithKey();
      await db.organization.create({
        data: { id: 'org-bystander', name: 'bystander', urn: 'bystander' },
      });
      const bystander = await db.app.create({
        data: { id: 'app-bystander', organizationId: 'org-bystander', name: 'Bystander', urn: 'bystander:app' },
      });
      const { createHash, randomBytes } = await import('crypto');
      const bystanderKey = 'hdr_app_' + randomBytes(32).toString('hex');
      await db.appKey.create({
        data: {
          id: 'key-bystander',
          appId: bystander.id,
          keyHash: createHash('sha256').update(bystanderKey).digest('hex'),
          keyPreview: bystanderKey.slice(0, 12) + '...',
        },
      });
      // A member-started session that NAMES app-1 — the state `appRef` makes
      // reachable without app-1's key ever being involved.
      await db.user.create({
        data: { id: 'user-member', githubId: 9431, githubUsername: 'member', roles: ['READER'] },
      });
      await db.session.create({
        data: { id: 'sess-member', appId, userId: 'user-member', type: 'DEVELOPER' },
      });
      const withKey = (key: string) =>
        resolveAuthContext(
          {
            headers: { authorization: `Bearer ${key}`, 'x-hadron-session': 'sess-member' },
          } as unknown as Request,
          db,
        );

      expect((await withKey(bystanderKey)).sessionId).toBeUndefined();
      expect((await withKey(rawKey)).sessionId).toBe('sess-member');
    });
  });

  // ── User-principal session binding (#934, amending cor:aut:020:02) ──────
  //
  // Binding is ATTRIBUTION only (the usage-event heartbeat the #930 reaper
  // counts), never a credential: strict `session.userId === userId`, no
  // platform-admin bypass, never under impersonation. The scope-side
  // narrow-never-grant mirror (#967 class) is pinned in
  // resolvers.sessionIsolationScope.test.ts.
  describe('User-principal session binding (#934)', () => {
    async function createUserWithKey(
      id: string,
      roles: ('OWNER' | 'ADMIN' | 'CONTRIBUTOR' | 'READER')[] = ['READER'],
    ): Promise<{ userId: string; rawKey: string }> {
      const { randomBytes } = await import('crypto');
      const user = await db.user.create({
        data: { id, githubUsername: id, githubId: Math.floor(Math.random() * 1e9), roles },
      });
      const rawKey = USER_API_KEY_PREFIX + randomBytes(32).toString('hex');
      await db.userApiKey.create({
        data: {
          userId: user.id,
          keyHash: hashUserApiKey(rawKey),
          keyPreview: rawKey.slice(-4),
          label: 'test',
          createdBy: user.id,
          issuedVia: 'portal',
          oauthScopes: [],
        },
      });
      return { userId: user.id, rawKey };
    }

    const withSession = (token: string, sessionId: string) =>
      resolveAuthContext(
        {
          headers: { authorization: `Bearer ${token}`, 'x-hadron-session': sessionId },
        } as unknown as Request,
        db,
      );

    it('binds a session the user is attributed to (hdr_user_ key)', async () => {
      const { userId, rawKey } = await createUserWithKey('user-owner');
      // The self-attributed CLI shape: appId null — ownership, not
      // App-membership, is the predicate.
      await db.session.create({
        data: { id: 'sess-own', userId, type: 'DEVELOPER' },
      });
      const ctx = await withSession(rawKey, 'sess-own');
      expect(ctx.userId).toBe(userId);
      expect(ctx.sessionId).toBe('sess-own');
    });

    it('binds via a JWT user credential too (one binding path)', async () => {
      await db.user.create({
        data: { id: 'user-jwt', handle: 'jwtu', githubUsername: 'jwtu', githubId: 77, roles: ['READER'] },
      });
      await db.session.create({
        data: { id: 'sess-jwt', userId: 'user-jwt', type: 'DEVELOPER' },
      });
      const token = await makeJwt({ sub: 'user-jwt', githubUsername: 'jwtu', roles: ['READER'], githubId: 77 });
      const ctx = await withSession(token, 'sess-jwt');
      expect(ctx.sessionId).toBe('sess-jwt');
    });

    it("refuses another user's session — strict ownership", async () => {
      const { rawKey } = await createUserWithKey('user-a');
      const { userId: otherId } = await createUserWithKey('user-b');
      await db.session.create({
        data: { id: 'sess-other-user', userId: otherId, type: 'DEVELOPER' },
      });
      const ctx = await withSession(rawKey, 'sess-other-user');
      expect(ctx.userId).toBe('user-a');
      expect(ctx.sessionId).toBeUndefined();
    });

    it('platform ADMIN gets no bypass on the ownership check', async () => {
      const { rawKey } = await createUserWithKey('user-admin', ['ADMIN']);
      const { userId: otherId } = await createUserWithKey('user-c');
      await db.session.create({
        data: { id: 'sess-of-c', userId: otherId, type: 'DEVELOPER' },
      });
      const ctx = await withSession(rawKey, 'sess-of-c');
      expect(ctx.roles).toEqual(['ADMIN']);
      expect(ctx.sessionId).toBeUndefined();
    });

    it('refuses an ended session (same honor conditions as App-key)', async () => {
      const { userId, rawKey } = await createUserWithKey('user-ended');
      await db.session.create({
        data: { id: 'sess-ended', userId, type: 'DEVELOPER', endedAt: new Date() },
      });
      expect((await withSession(rawKey, 'sess-ended')).sessionId).toBeUndefined();
    });

    it('refuses a hard-expired session (same honor conditions as App-key)', async () => {
      const { userId, rawKey } = await createUserWithKey('user-expired');
      await db.session.create({
        data: {
          id: 'sess-expired',
          userId,
          type: 'DEVELOPER',
          expiresAt: new Date(Date.now() - 60_000),
        },
      });
      expect((await withSession(rawKey, 'sess-expired')).sessionId).toBeUndefined();
    });

    it('never binds under impersonation, even for the TARGET-owned session', async () => {
      // A live, fully-authorized impersonation context: platform-admin actor,
      // target a READER in the shared org. The target OWNS the session — the
      // ownership predicate would match — but a support session heartbeating
      // the target's coding session is attribution theater, and the binding
      // must stay identity-scoped (the #876 class).
      const org = await db.organization.create({
        data: { id: 'org-imp', name: 'imp', urn: 'imp-org.com' },
      });
      const actor = await db.user.create({
        data: { id: 'imp-actor', githubUsername: 'imp-actor', githubId: 501, roles: ['ADMIN'] },
      });
      const target = await db.user.create({
        data: { id: 'imp-target', githubUsername: 'imp-target', githubId: 502, roles: ['READER'] },
      });
      await db.orgMember.createMany({
        data: [
          { id: 'om-imp-a', organizationId: org.id, userId: actor.id, role: 'ADMIN' },
          { id: 'om-imp-t', organizationId: org.id, userId: target.id, role: 'READER' },
        ],
      });
      await db.impersonationSession.create({
        data: {
          id: 'imp-sess-1',
          adminUserId: actor.id,
          targetUserId: target.id,
          organizationId: org.id,
          expiresAt: new Date(Date.now() + 60_000),
        },
      });
      await db.session.create({
        data: { id: 'sess-of-target', userId: target.id, type: 'DEVELOPER' },
      });
      const token = await makeJwt({
        sub: target.id,
        imp: { sid: 'imp-sess-1', act: actor.id, org: org.id },
      });
      const ctx = await withSession(token, 'sess-of-target');
      // Sanity: the impersonation context itself resolved…
      expect(ctx.userId).toBe(target.id);
      expect(ctx.impersonation?.actorUserId).toBe(actor.id);
      // …and the binding did not.
      expect(ctx.sessionId).toBeUndefined();
    });
  });
});
