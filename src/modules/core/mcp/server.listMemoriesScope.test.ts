/**
 * hadron_list_memories: a caller's OWN personal/private memories are discoverable
 * over MCP (the CLI-vs-MCP asymmetry reported in #282), and the active scope is
 * surfaced so a narrow App-Key listing isn't silently mistaken for "no access".
 *
 * Personal/private memories are intentionally absent from getMemoryAccess (it
 * backs getAccessibleMemoryIds, kept personal-free). hadron_list_memories folds in
 * the caller's own ones through the canReadMemory / canWriteToMemory gates, so
 * the listing always matches what hadron_get_node would allow — and an App-Key
 * caller (no userId) never folds any, preserving per-App isolation.
 *
 * Harness: createTestableMcpServer drives the real hadron_list_memories closure with
 * no HTTP transport, mirroring server.memoryData.test.ts.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../../platform/test/appWithKey.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

let orgId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({
    data: { id: generateId(), name: 'list-scope-org', urn: 'list-scope-org' },
  });
  orgId = org.id;
});

async function createUser(name: string) {
  return db.user.create({ data: { id: generateId(), name } });
}

// A free-standing personal/private memory (spec 034): user-owned, app_id and
// agent both NULL — the shape that was invisible to its own owner over MCP.
async function createFreeStanding(ownerId: string, cls: 'personal' | 'private', name: string) {
  return db.memory.create({
    data: {
      class: cls,
      id: generateId(),
      name,
      urn: `${orgId}:${name}-${generateId()}`,
      organizationId: orgId,
      userId: ownerId,
      appId: null,
      userMemoryOfAgentId: null,
    },
  });
}

function userAuth(userId: string): AuthContext {
  return { userId, roles: [], clientId: `user:${userId}` };
}

describe('hadron_list_memories — own personal memories + scope (#282)', () => {
  it("lists the caller's own free-standing personal memory, tagged read-write", async () => {
    const owner = await createUser('owner');
    const mem = await createFreeStanding(owner.id, 'personal', 'nexus-notes');

    const text = await createTestableMcpServer(userAuth(owner.id)).callToolText('hadron_list_memories', {});

    expect(text).toContain(mem.name);
    expect(text).toMatch(/\(personal, read-write\)/);
  });

  it('lists a free-standing PRIVATE memory for its owner', async () => {
    const owner = await createUser('owner-priv');
    await createFreeStanding(owner.id, 'private', 'secret-notes');

    const text = await createTestableMcpServer(userAuth(owner.id)).callToolText('hadron_list_memories', {});

    expect(text).toContain('secret-notes');
    expect(text).toMatch(/\(private, read-write\)/);
  });

  it("never leaks another user's personal memory, even to an org member with org-read", async () => {
    const owner = await createUser('owner-x');
    const other = await createUser('other-y');
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgId, userId: other.id, role: 'READER' },
    });
    // An org knowledge memory both can read — so `other`'s list is non-empty.
    await db.memory.create({
      data: { class: 'knowledge', id: generateId(), name: 'shared-kn', urn: `${orgId}:shared-kn`, organizationId: orgId },
    });
    await createFreeStanding(owner.id, 'personal', 'owner-only-secret');

    const text = await createTestableMcpServer(userAuth(other.id)).callToolText('hadron_list_memories', {});

    expect(text).toContain('shared-kn'); // org-read works
    expect(text).not.toContain('owner-only-secret'); // but not the other user's personal memory
  });

  it('an App-Key caller folds no personal memories and the scope says App key', async () => {
    const { app } = await createDbAppWithKey(db, 'scope-app', orgId);
    const someUser = await createUser('pers-owner');
    await createFreeStanding(someUser.id, 'personal', 'should-not-appear');

    const auth: AuthContext = { appId: app.id, organizationId: orgId };
    const text = await createTestableMcpServer(auth).callToolText('hadron_list_memories', {});

    expect(text).toContain('Scope: App key');
    expect(text).not.toContain('should-not-appear');
  });

  // #339: an org member with the global ADMIN/OWNER role can write any
  // non-personal memory (canWriteToMemory bypass), so the listing MUST label
  // it read-write — not the read-only that org-membership alone confers. The
  // bug: hadron_list_memories read the level straight from getMemoryAccess,
  // which never encodes the ADMIN/OWNER bypass, so admins saw their org's
  // knowledge memories as read-only while hadron_create_node into them
  // succeeded.
  it('labels an org knowledge memory read-write for a global ADMIN (matches enforced write access)', async () => {
    const admin = await createUser('admin-writer');
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgId, userId: admin.id, role: 'READER' },
    });
    await db.memory.create({
      data: { class: 'knowledge', id: generateId(), name: 'admin-kn', urn: `${orgId}:admin-kn`, organizationId: orgId },
    });

    const auth: AuthContext = { userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}` };
    const text = await createTestableMcpServer(auth).callToolText('hadron_list_memories', {});

    expect(text).toContain('admin-kn');
    expect(text).toMatch(/admin-kn \(read-write\)/);
  });

  it('still labels the same org knowledge memory read-only for a non-admin org member', async () => {
    const member = await createUser('plain-member');
    await db.orgMember.create({
      data: { id: generateId(), organizationId: orgId, userId: member.id, role: 'READER' },
    });
    await db.memory.create({
      data: { class: 'knowledge', id: generateId(), name: 'member-kn', urn: `${orgId}:member-kn`, organizationId: orgId },
    });

    const text = await createTestableMcpServer(userAuth(member.id)).callToolText('hadron_list_memories', {});

    expect(text).toMatch(/member-kn \(read-only\)/);
  });

  it('surfaces the no-active-App user scope line', async () => {
    const owner = await createUser('scopey');
    await createFreeStanding(owner.id, 'personal', 'mine');

    const text = await createTestableMcpServer(userAuth(owner.id)).callToolText('hadron_list_memories', {});

    expect(text).toContain('Scope: user');
    expect(text).toContain('no active App');
  });
});
