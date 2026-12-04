/**
 * #5671 (ruling QI): the encrypted anonymous→registered promotion in `linkMemoryToUser` roots the memory's URN under the
 * promoting user's handle, and the address it had before stays an alias
 * (hrn:node:hadronmemory.com:specs:cor:urn:010:01, hrn:node:hadronmemory.com:specs:cor:urn:030:02). The plaintext
 * promotion keeps the organization root.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { withTestOperationKey } from '../../../../../shared/test/operationKey.js';
import { resolveMemoryRef } from '../../../lib/entityRef/memoryRef.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { propagateOrgUrnRename } from '../../../../platform/lib/org/propagateOrgUrnRename.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

const dataKey = Buffer.alloc(32, 67).toString('base64');
const ORG = 'promo5671.test';
const OLD_URN = `${ORG}:anon-memory`;
let orgId: string;
let appId: string;
let memoryId: string;

beforeEach(async () => {
  vi.restoreAllMocks();
  await cleanDb(db);
  const org = await db.organization.create({ data: { name: 'Promotion root', urn: ORG } });
  orgId = org.id;
  const app = await db.app.create({ data: { name: 'Promotion', urn: `${ORG}:app`, organizationId: org.id } });
  appId = app.id;
  const agent = await db.agent.create({ data: { name: 'Promotion', urn: `${ORG}:agent`, organizationId: org.id } });
  const memory = await db.memory.create({ data: { name: 'Anonymous', urn: OLD_URN, organizationId: org.id,
    appId, userMemoryOfAgentId: agent.id, class: 'app', anonymousExpiresAt: new Date(Date.now() + 86400000) } });
  memoryId = memory.id;
});

/** A legacy end-user row: the stored handle as given, and no pool principal. */
async function legacyAppUser(handle: string) {
  return db.user.create({ data: { id: generateId(), externalAppId: appId, externalId: 'end-user', identityProvider: 'APP', handle } });
}

/**
 * An end user this App already knows who holds their handle in the principal pool. The row is written directly, so a
 * stored handle today's mint would refuse can be given one too.
 */
async function appUser(handle: string) {
  const user = await legacyAppUser(handle);
  const principal = await db.principal.create({ data: { name: handle.toLowerCase(), kind: 'user', status: 'active' } });
  return db.user.update({ where: { id: user.id }, data: { principalId: principal.id } });
}

function link(externalUserId = 'end-user') {
  return resolvers.Mutation.linkMemoryToUser({}, { memoryRef: memoryId, externalUserId }, { db, appId, roles: [] });
}
const promote = (externalUserId?: string) => withTestOperationKey(dataKey, appId, () => link(externalUserId));
const stored = () => db.memory.findUniqueOrThrow({ where: { id: memoryId } });
const flatUnder = (root: string) => new RegExp(`^${root.replaceAll('.', '\\.')}:[a-z0-9]+$`);

describe('#5671 encrypted promotion roots the URN under the promoting user', () => {
  it('a newly provisioned end user: the URN root is their handle; the tenant stays the organization', async () => {
    await promote('brand-new');
    const user = await db.user.findFirstOrThrow({ where: { externalAppId: appId, externalId: 'brand-new' } });
    const memory = await stored();
    expect(memory.urn).toMatch(flatUnder(user.handle));
    expect({ class: memory.class, user: memory.userId, org: memory.organizationId, owner: memory.ownerUserId, encrypted: memory.isEncrypted })
      .toEqual({ class: 'private', user: user.id, org: orgId, owner: null, encrypted: true });
  }, 60_000);

  it('an existing end user: the stored handle is the root, lower-cased', async () => {
    await appUser('Mira5671');
    await promote();
    expect((await stored()).urn).toMatch(flatUnder('mira5671'));
  }, 60_000);

  it('a grandfathered dotted handle is a legal root', async () => {
    await appUser('mira.5671');
    await promote();
    expect((await stored()).urn).toMatch(flatUnder('mira.5671'));
  }, 60_000);

  it('the old organization address stays an alias of the new one', async () => {
    const user = await appUser('mira5671');
    await promote();
    const { urn } = await stored();
    expect(urn).toMatch(flatUnder('mira5671'));
    const aliases = await db.urnAlias.findMany({ where: { entityType: 'MEMORY', entityId: memoryId } });
    expect(aliases.map(a => ({ urn: a.urn, replacedByUrn: a.replacedByUrn, createdBy: a.createdBy })))
      .toEqual([{ urn: OLD_URN, replacedByUrn: urn, createdBy: user.id }]);
    await expect(resolveMemoryRef(db, `hrn:mem:${OLD_URN}`)).resolves.toMatchObject({ id: memoryId });
  }, 60_000);

  it('the old address answers a non-owner as a missing memory does, like the new one', async () => {
    const owner = await appUser('mira5671');
    await promote();
    const { urn } = await stored();
    const stranger = await db.user.create({ data: { id: generateId(), handle: 'stranger5671' } });
    const ctx: Context = { db, userId: stranger.id, roles: [] };
    const answer = async (ref: string) => {
      try {
        return { data: await resolvers.Query.memory({}, { ref }, ctx) };
      } catch (e) {
        const err = e as { message: string; extensions?: { code?: string } };
        return { code: err.extensions?.code, message: err.message.replaceAll(ref, '<ref>') };
      }
    };
    const missing = await answer(`hrn:mem:${ORG}:never-existed`);
    // The baseline itself says "no such memory", so three equal answers cannot be three equal payloads.
    expect(missing).toEqual({ data: null });
    expect(await answer(`hrn:mem:${OLD_URN}`)).toEqual(missing);
    expect(await answer(`hrn:mem:${urn}`)).toEqual(missing);
    // Control: the owner reads it through the old address.
    await expect(resolvers.Query.memory({}, { ref: `hrn:mem:${OLD_URN}` }, { db, userId: owner.id, roles: [] }))
      .resolves.toMatchObject({ id: memoryId });
  }, 60_000);

  it('control: the plaintext promotion keeps the organization root', async () => {
    await appUser('mira5671');
    await link();
    const memory = await stored();
    expect(memory.urn).toMatch(flatUnder(ORG));
    expect(memory.urn).not.toBe(OLD_URN);
    expect({ class: memory.class, encrypted: memory.isEncrypted }).toEqual({ class: 'app', encrypted: false });
  }, 60_000);

  it.each([
    ['outside the root grammar', 'bad handle'],
    ['ID-shaped', '0123456789abcdef0123456789abcdef'],
    ['a reserved root word', 'server'],
    ['too long', 'a'.repeat(65)],
  ])('a stored handle that is %s keeps the organization root, logs, and the promotion succeeds', async (_name, handle) => {
    const user = await appUser(handle);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await promote();
    const memory = await stored();
    expect(memory.urn).toMatch(flatUnder(ORG));
    expect({ class: memory.class, user: memory.userId, encrypted: memory.isEncrypted })
      .toEqual({ class: 'private', user: user.id, encrypted: true });
    const lines = warn.mock.calls.map(c => c.join(' ')).filter(l => l.includes('memory.promotion_org_root'));
    expect(lines).toEqual([`memory.promotion_org_root memoryId=${memoryId} userId=${user.id}`]);
  }, 60_000);

  it('a handle the pool holds for another principal is never used as the root', async () => {
    // A legacy user row without a principal whose handle names someone else's root.
    await db.principal.create({ data: { name: 'other5671.test', kind: 'org', status: 'active' } });
    await legacyAppUser('other5671.test');
    await promote();
    expect((await stored()).urn).toMatch(flatUnder(ORG));
  }, 60_000);

  it('a handle the user does not hold in the pool is not used, even when nobody else holds it', async () => {
    // Unreserved, the name could be claimed by another owner after this user renamed.
    await legacyAppUser('unheld5671');
    await promote();
    expect((await stored()).urn).toMatch(flatUnder(ORG));
  }, 60_000);
});

/** Run `change` immediately before the promotion transaction's first row lock matching `table` and `mode`. */
function beforeUserLock(change: () => Promise<void>, table = 'users', mode = 'FOR SHARE') {
  const transaction = db.$transaction.bind(db) as any;
  let fired = false;
  const spy = vi.spyOn(db, '$transaction').mockImplementation((async (input: any, options: any) => {
    if (typeof input !== 'function') return transaction(input, options);
    return transaction((tx: any) => input(new Proxy(tx, {
      get(target, property) {
        if (property !== '$queryRaw') return Reflect.get(target, property);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!fired && strings.join('').includes(`FROM ${table}`) && strings.join('').includes(mode)) {
            fired = true;
            await change();
          }
          return target.$queryRaw(strings, ...values);
        };
      },
    })), options);
  }) as typeof db.$transaction);
  return { restore: () => spy.mockRestore(), fired: () => fired };
}

describe('#5671 the root is read under the user row lock', () => {
  it('the user row is already locked when the promotion takes the memory lock (user, then memory)', async () => {
    const user = await appUser('held5671');
    let refusal: unknown;
    const barrier = beforeUserLock(async () => {
      refusal = await db.$queryRaw`SELECT id FROM users WHERE id = ${user.id} FOR UPDATE NOWAIT`.then(() => null, (e: Error) => e.message);
    }, 'memories', 'FOR UPDATE');
    try { await promote(); } finally { barrier.restore(); }
    expect(barrier.fired()).toBe(true);
    // 55P03 lock_not_available: a rename or deletion of this user would wait here.
    expect(String(refusal)).toContain('55P03');
  }, 60_000);

  it('a handle renamed before the lock: the URN carries the new handle', async () => {
    const user = await appUser('before5671');
    const barrier = beforeUserLock(async () => {
      await db.principal.update({ where: { id: user.principalId! }, data: { name: 'after5671' } });
      await db.user.update({ where: { id: user.id }, data: { handle: 'after5671' } });
    });
    try { await promote(); } finally { barrier.restore(); }
    expect(barrier.fired()).toBe(true);
    expect((await stored()).urn).toMatch(flatUnder('after5671'));
  }, 60_000);

  it('a user deleted before the lock: refused as a conflict and nothing changes', async () => {
    const user = await appUser('gone5671');
    const barrier = beforeUserLock(async () => {
      await db.user.update({ where: { id: user.id }, data: { deletedAt: new Date() } });
    });
    try {
      await expect(promote()).rejects.toMatchObject({ extensions: { code: 'MEMORY_WRITE_CONFLICT' } });
    } finally { barrier.restore(); }
    expect(barrier.fired()).toBe(true);
    expect(await stored()).toMatchObject({ urn: OLD_URN, userId: null, isEncrypted: false, class: 'app' });
    expect(await db.urnAlias.count({ where: { entityId: memoryId } })).toBe(0);
  }, 60_000);
});

describe('#5671 an organization rename leaves a user-rooted private memory where it is', () => {
  const NEW_ORG = 'renamed5671.test';
  const rename = () => db.$transaction((tx) => propagateOrgUrnRename(tx, orgId, ORG, NEW_ORG));
  /** A memory of a user who holds `holds` in the principal pool (by default their handle); `null` for a legacy user holding nothing. */
  const row = async (handle: string, memoryClass: 'private' | 'personal', urn: string, holds: string | null = handle.toLowerCase()) => {
    const principalId = holds === null ? null : (await db.principal.create({ data: { name: holds, kind: 'user', status: 'active' } })).id;
    const user = await db.user.create({ data: { id: generateId(), handle, principalId } });
    return db.memory.create({ data: { name: urn, urn, organizationId: orgId, class: memoryClass, userId: user.id } });
  };
  const urnOf = async (id: string) => (await db.memory.findUniqueOrThrow({ where: { id } })).urn;
  const aliasCount = (id: string) => db.urnAlias.count({ where: { entityId: id } });
  /** The row moved under the new organization root, and its old address is recorded: both statements, not just one. */
  const expectHealed = async (id: string, from: string, to: string) => {
    expect(await urnOf(id)).toBe(to);
    expect(await db.urnAlias.findMany({ where: { entityId: id }, select: { urn: true, replacedByUrn: true } }))
      .toEqual([{ urn: from, replacedByUrn: to }]);
  };

  it('the promoted memory keeps its user root and gains no cascade alias', async () => {
    await appUser('mira5671');
    await promote();
    const before = await stored();
    await rename();
    expect(await urnOf(memoryId)).toBe(before.urn);
    expect(await db.urnAlias.count({ where: { entityId: memoryId, reason: 'ORG_RENAME_CASCADE' } })).toBe(0);
  }, 60_000);

  it('control: a private memory rooted under the organization moves with it', async () => {
    const memory = await row('someone5671', 'private', `${ORG}:diary`);
    await rename();
    expect(await urnOf(memory.id)).toBe(`${NEW_ORG}:diary`);
    expect(await aliasCount(memory.id)).toBe(1);
  }, 60_000);

  it('control: a private row under a drifted root that is not its user\'s handle is still healed', async () => {
    const memory = await row('someone5671', 'private', 'stale5671.test:diary');
    await rename();
    expect(await urnOf(memory.id)).toBe(`${NEW_ORG}:diary`);
  }, 60_000);

  it('control: a legacy user whose handle IS the organization name still moves with the organization', async () => {
    const memory = await row(ORG, 'private', `${ORG}:fallback`);
    await rename();
    await expectHealed(memory.id, `${ORG}:fallback`, `${NEW_ORG}:fallback`);
  }, 60_000);

  it.each([
    ['nobody holds it', null],
    ['the user holds another name', 'elsewhere5671'],
  ])('a stale root that matches the user\'s handle where %s is healed, with its alias', async (_name, holds) => {
    const memory = await row('stale5671.test', 'private', 'stale5671.test:diary', holds);
    await rename();
    await expectHealed(memory.id, 'stale5671.test:diary', `${NEW_ORG}:diary`);
  }, 60_000);

  it('a stale root that matches a held name that is no longer the user\'s handle is healed', async () => {
    const memory = await row('newname5671', 'private', 'oldname5671:diary', 'oldname5671');
    await rename();
    await expectHealed(memory.id, 'oldname5671:diary', `${NEW_ORG}:diary`);
  }, 60_000);

  it('a root another principal holds, matching the user\'s handle, is healed', async () => {
    await db.principal.create({ data: { name: 'taken5671.test', kind: 'org', status: 'active' } });
    const memory = await row('taken5671.test', 'private', 'taken5671.test:diary', null);
    await rename();
    await expectHealed(memory.id, 'taken5671.test:diary', `${NEW_ORG}:diary`);
  }, 60_000);

  it('a root another user holds under their own handle does not shield this user\'s row: it moves', async () => {
    await row('other5671', 'private', `${ORG}:theirs`);
    const memory = await row('mine5671', 'private', 'other5671:diary');
    await rename();
    await expectHealed(memory.id, 'other5671:diary', `${NEW_ORG}:diary`);
  }, 60_000);

  it('control: only the private class is skipped', async () => {
    const memory = await row('someone5671', 'personal', 'someone5671:notes');
    await rename();
    expect(await urnOf(memory.id)).toBe(`${NEW_ORG}:notes`);
  }, 60_000);

  it('a mixed-case stored handle is matched against its lower-case root', async () => {
    const memory = await row('Mixed5671', 'private', 'mixed5671:diary');
    await rename();
    expect(await urnOf(memory.id)).toBe('mixed5671:diary');
    expect(await aliasCount(memory.id)).toBe(0);
  }, 60_000);

  /**
   * Run an organization rename and call `during` just before, or just after, the memory alias INSERT (the cascade's
   * first raw write), so on either side of it and ahead of the memory UPDATE.
   */
  const renameWith = async (when: 'before' | 'after', during: () => Promise<void>) => {
    let fired = false;
    await db.$transaction(async (tx) => {
      const paused = new Proxy(tx, {
        get(target, property) {
          if (property !== '$executeRaw') return Reflect.get(target, property);
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            const first = !fired;
            fired = true;
            if (first && when === 'before') await during();
            const written = await target.$executeRaw(strings, ...values);
            if (first && when === 'after') await during();
            return written;
          };
        },
      });
      await propagateOrgUrnRename(paused, orgId, ORG, NEW_ORG);
    }, { timeout: 30_000 });
    expect(fired).toBe(true);
  };
  const changeHandle = (userId: string, handle: string) =>
    resolvers.Mutation.updateMyProfile({}, { handle }, { db, userId, roles: [] });

  it.each(['before', 'after'] as const)(
    'a handle change that commits %s the alias write cannot move a skipped row',
    async (when) => {
      const memory = await row('before5671', 'private', 'before5671:diary');
      await renameWith(when, async () => { await changeHandle(memory.userId!, 'after5671'); });
      // The set was decided before the handle changed, so the org cascade neither moves the row nor claims it did. The
      // handle change itself follows (#5683): one alias, from the handle the user left, and none from the org cascade.
      expect(await urnOf(memory.id)).toBe('after5671:diary');
      expect(await db.urnAlias.count({ where: { entityId: memory.id, reason: 'ORG_RENAME_CASCADE' } })).toBe(0);
      expect(await db.urnAlias.findMany({ where: { entityId: memory.id }, select: { urn: true, replacedByUrn: true } }))
        .toEqual([{ urn: 'before5671:diary', replacedByUrn: 'after5671:diary' }]);
    }, 60_000);

  it.each(['before', 'after'] as const)(
    'a handle change that commits %s the alias write cannot split a moving row from its alias',
    async (when) => {
      const memory = await row('mine5671', 'private', 'stale5671:diary');
      await renameWith(when, async () => { await changeHandle(memory.userId!, 'stale5671'); });
      await expectHealed(memory.id, 'stale5671:diary', `${NEW_ORG}:diary`);
    }, 60_000);

  it('a moving row is locked before its alias is written, so its address cannot change between the two writes', async () => {
    const memory = await row('someone5671', 'private', `${ORG}:diary`);
    let refusal: unknown;
    await renameWith('before', async () => {
      refusal = await db.$queryRaw`SELECT id FROM memories WHERE id = ${memory.id} FOR UPDATE NOWAIT`
        .then(() => null, (e: Error) => e.message);
    });
    // 55P03 lock_not_available.
    expect(String(refusal)).toContain('55P03');
    await expectHealed(memory.id, `${ORG}:diary`, `${NEW_ORG}:diary`);
  }, 60_000);
});
