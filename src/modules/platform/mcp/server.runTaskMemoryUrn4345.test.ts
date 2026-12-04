/**
 * #4345 — hadron_run_task's `memory` hint accepts the memory URN forms its tool
 * description and cor:api:020:01 promise ("loose name or URN"). The match goes
 * through the shared URN parser against the readable candidate set only, so an
 * unreadable URN and a non-existent URN get the same answer (cor:api:140:03).
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

interface Mem {
  id: string;
  urn: string;
  name: string;
}

let admin: { id: string };
let outsider: { id: string };
let alpha: Mem;
let foreign: Mem;

const asAdmin = (): AuthContext => ({ userId: admin.id, roles: ['ADMIN'], clientId: `user:${admin.id}` });
// A plain user with no membership anywhere: readable set is empty-ish.
const asOutsider = (): AuthContext => ({ userId: outsider.id, roles: [], clientId: `user:${outsider.id}` });

async function mkOrgMem(orgName: string, memName: string, adminId: string): Promise<Mem> {
  const org = await db.organization.create({ data: { id: generateId(), name: orgName, urn: orgName } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: adminId, role: 'ADMIN' } });
  const ctx: Context = { db, roles: ['ADMIN'], userId: adminId };
  const created = (await resolvers.Mutation.createMemory({}, { orgRef: org.id, name: memName }, ctx)) as {
    id: string;
  };
  const mem = await db.memory.findUniqueOrThrow({
    where: { id: created.id },
    select: { id: true, urn: true, name: true },
  });
  await db.node.create({
    data: {
      id: generateId(),
      memoryId: mem.id,
      loc: 'tasks:go',
      name: 'Go',
      nodeType: 'task',
      content: `Body of ${memName}`,
      isRunnable: true,
      tags: [],
    },
  });
  return mem;
}

beforeEach(async () => {
  await cleanDb(db);
  admin = await db.user.create({ data: { githubId: 4345, githubUsername: 'urn-admin', roles: ['ADMIN'] } });
  outsider = await db.user.create({ data: { githubId: 4346, githubUsername: 'urn-outsider', roles: [] } });
  alpha = await mkOrgMem('urn-org-a', 'Alpha', admin.id);
  const other = await db.user.create({ data: { githubId: 4347, githubUsername: 'urn-other', roles: [] } });
  foreign = await mkOrgMem('urn-org-b', 'Foreign', other.id);
  // The outsider reads exactly one memory of their own, so a miss answers
  // `No memory matches` (an empty readable set has its own, older message).
  await mkOrgMem('urn-org-c', 'Mine', outsider.id);
});

async function run(auth: AuthContext, memory: string): Promise<string> {
  return createTestableMcpServer(auth).callToolText('hadron_run_task', { task: 'Go', memory });
}

describe('hadron_run_task memory hint — URN forms (#4345)', () => {
  it('accepts the canonical hrn:mem: URN', async () => {
    const text = await run(asAdmin(), `hrn:mem:${alpha.urn.replace('::', ':')}`);
    expect(text).toContain('Body of Alpha');
  });

  it('accepts the legacy urn:memory: prefix, single or double colon', async () => {
    const flat = alpha.urn.replace('::', ':');
    const canon = flat.replace(':', '::');
    expect(await run(asAdmin(), `urn:memory:${flat}`)).toContain('Body of Alpha');
    expect(await run(asAdmin(), `urn:memory:${canon}`)).toContain('Body of Alpha');
  });

  it('still accepts the bare root:slug, the slug and the display name', async () => {
    expect(await run(asAdmin(), alpha.urn.replace('::', ':'))).toContain('Body of Alpha');
    expect(await run(asAdmin(), 'Alpha')).toContain('Body of Alpha');
  });

  it('resolves a legacy URN through the stored legacy_urn alias, inside the readable set', async () => {
    await db.memory.update({ where: { id: alpha.id }, data: { legacyUrn: 'old-org:old-alpha' } });
    expect(await run(asAdmin(), 'urn:memory:old-org:old-alpha')).toContain('Body of Alpha');
  });

  it('answers an unreadable memory URN and a non-existent URN with the same text (cor:api:140:03)', async () => {
    const foreignUrn = `hrn:mem:${foreign.urn.replace('::', ':')}`;
    const missingUrn = 'hrn:mem:no-such-org:no-such-mem';
    const a = await run(asOutsider(), foreignUrn);
    const b = await run(asOutsider(), missingUrn);
    expect(a).toContain('No memory matches.'); // #5168: the hint is not quoted back
    expect(a).not.toContain(foreignUrn);
    expect(a).toBe(b); // the hint is not quoted back, so the two texts are identical
    expect(a).not.toContain('Body of Foreign');
  });

  it('does not resolve an unreadable memory through its legacy_urn either', async () => {
    await db.memory.update({ where: { id: foreign.id }, data: { legacyUrn: 'old-b:old-foreign' } });
    const legacy = 'urn:memory:old-b:old-foreign';
    const missing = 'urn:memory:old-b:nothing-here';
    const a = await run(asOutsider(), legacy);
    const b = await run(asOutsider(), missing);
    expect(a).not.toContain('Body of Foreign');
    expect(a).toBe(b); // the hint is not quoted back, so the two texts are identical
  });

  it('a legacy URN claimed by a readable and an unreadable memory resolves to the readable one', async () => {
    // Ambiguity is judged inside the caller's readable set, so an unreadable
    // co-claimant neither blocks the match nor shows through as a refusal.
    await db.memory.update({ where: { id: alpha.id }, data: { legacyUrn: 'dup-org:dup' } });
    await db.urnAlias.create({
      data: { id: generateId(), urn: 'dup-org:dup', entityType: 'MEMORY', entityId: foreign.id, reason: 'RENAME' },
    });
    const orgA = await db.organization.findFirstOrThrow({ where: { urn: 'urn-org-a' } });
    await db.orgMember.create({ data: { organizationId: orgA.id, userId: outsider.id, role: 'READER' } });
    expect(await run(asOutsider(), 'urn:memory:dup-org:dup')).toContain('Body of Alpha');
  });

  it('a legacy URN that two readable memories claim is refused, not guessed', async () => {
    await db.memory.update({ where: { id: alpha.id }, data: { legacyUrn: 'amb-org:amb' } });
    await db.urnAlias.create({
      data: { id: generateId(), urn: 'amb-org:amb', entityType: 'MEMORY', entityId: foreign.id, reason: 'RENAME' },
    });
    const text = await run(asAdmin(), 'urn:memory:amb-org:amb');
    expect(text).toContain('No memory matches.'); // #5168: the hint is not quoted back
    expect(text).not.toContain('urn:memory:amb-org:amb'); // #5227: and nothing of it is echoed
    expect(text).not.toContain('Body of');
  });

  it('same, with the unreadable co-claimant on the legacy_urn column', async () => {
    await db.memory.update({ where: { id: foreign.id }, data: { legacyUrn: 'dup2-org:dup2' } });
    await db.urnAlias.create({
      data: { id: generateId(), urn: 'dup2-org:dup2', entityType: 'MEMORY', entityId: alpha.id, reason: 'RENAME' },
    });
    const orgA = await db.organization.findFirstOrThrow({ where: { urn: 'urn-org-a' } });
    await db.orgMember.create({ data: { organizationId: orgA.id, userId: outsider.id, role: 'READER' } });
    expect(await run(asOutsider(), 'urn:memory:dup2-org:dup2')).toContain('Body of Alpha');
  });
});
