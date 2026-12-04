/**
 * #5797 — `Memory.canSeeShares: Boolean!`, derived by the ONE predicate `Memory.shares` uses (cor:dmo:060:08, Proposed; cor:acl:010:02).
 * True only for the strict owner of a personal memory. The impersonated-owner and platform-ADMIN rows are pinned at the field resolver
 * with a `Memory` parent, because `Query.memory` returns null to them; the grantee row goes through the query.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const M = resolvers.Memory as any;
const ctx = (over: Partial<Context> = {}): Context => ({ db, roles: ['READER'], ...over });

let owner: { id: string };
let grantee: { id: string };
let admin: { id: string };
let personal: { id: string; class: string; userId: string | null };
let knowledge: { id: string; class: string; userId: string | null };

beforeEach(async () => {
  await cleanDb(db);
  const sfx = generateId().slice(-8);
  const mkUser = (p: string, roles: any[]) => db.user.create({ data: { id: generateId(), handle: `${p}5797-${sfx}`, githubUsername: `${p}5797-${sfx}`, roles } });
  owner = await mkUser('o', ['READER']);
  grantee = await mkUser('g', ['READER']);
  admin = await mkUser('a', ['ADMIN']);
  const mk = (cls: 'personal' | 'knowledge', userId: string | null) =>
    db.memory.create({ data: { id: generateId(), ownerUserId: owner.id, name: cls, urn: `t5797-${cls}-${generateId()}`, class: cls, userId } });
  personal = await mk('personal', owner.id);
  knowledge = await mk('knowledge', null);
  await db.memoryShare.create({ data: { memoryId: personal.id, granteeId: grantee.id, grantorId: owner.id, role: 'reader' } });
});

describe('#5797 Memory.canSeeShares', () => {
  it('the strict owner of a personal memory: true (and shares is non-empty)', async () => {
    const c = ctx({ userId: owner.id });
    expect(await M.canSeeShares(personal, {}, c)).toBe(true);
    expect(await M.shares(personal, {}, c)).toHaveLength(1);
  });
  it('the owner while impersonated: false', async () => {
    expect(await M.canSeeShares(personal, {}, ctx({ userId: owner.id, impersonation: { actorUserId: admin.id } as any }))).toBe(false);
  });
  it('a platform ADMIN who is not the owner: false', async () => {
    expect(await M.canSeeShares(personal, {}, ctx({ userId: admin.id, roles: ['ADMIN'] }))).toBe(false);
  });
  it('a grantee with a myShare row: false, reached through Query.memory', async () => {
    const c = ctx({ userId: grantee.id });
    const m = await (resolvers.Query as any).memory({}, { ref: personal.id }, c);
    expect(m?.id).toBe(personal.id);
    expect(await M.canSeeShares(m, {}, c)).toBe(false);
    expect(await M.shares(m, {}, c)).toEqual([]);
  });
  it('any non-personal memory: false, even for its owner', async () => {
    expect(await M.canSeeShares(knowledge, {}, ctx({ userId: owner.id }))).toBe(false);
  });
  it('a partial-select parent fetches class and userId: never false on a real personal memory for its owner', async () => {
    const c = ctx({ userId: owner.id });
    expect(await M.canSeeShares({ id: personal.id }, {}, c)).toBe(true);
    expect(await M.canSeeShares({ id: personal.id, class: 'personal' }, {}, c)).toBe(true);
    expect(await M.canSeeShares({ id: personal.id, userId: owner.id }, {}, c)).toBe(true);
    expect(await M.canSeeShares({ id: personal.id }, {}, ctx({ userId: admin.id }))).toBe(false);
    expect(await M.canSeeShares({ id: generateId() }, {}, c)).toBe(false);
  });
  it('on a SHARED personal memory, canSeeShares is true exactly when shares is non-empty, for every caller and parent shape (the unshared owner row is pinned in #5858)', async () => {
    const callers = [ctx({ userId: owner.id }), ctx({ userId: owner.id, impersonation: { actorUserId: admin.id } as any }), ctx({ userId: admin.id, roles: ['ADMIN'] }), ctx({ userId: grantee.id }), ctx()];
    for (const c of callers) {
      for (const parent of [personal, { id: personal.id }, knowledge]) {
        expect(await M.canSeeShares(parent, {}, c)).toBe((await M.shares(parent, {}, c)).length > 0);
      }
    }
  });
});
