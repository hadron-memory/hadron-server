import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';

// #7046 (cor:acl:010:01, QLY = A): when the platform role is the caller's only claim to move a memory, transferMemoryOwnership
// refuses a move that would let the caller in: to themselves, to an organization they are a member of, or as a group memory.
type Role = NonNullable<Context['roles']>[number];
const as = (id: string, roles: Role[] = []): Context => ({ db, userId: id, roles, clientId: `github:${id}` });
let acme: { id: string }, beta: { id: string }, gamma: { id: string };
let pat: { id: string }, lee: { id: string }, raj: { id: string }, ana: { id: string };
let k: { id: string }, l: { id: string };

async function mk(data: Record<string, unknown>) {
  return db.memory.create({ data: { id: generateId(), name: 'm', visibility: 'ORGANIZATION', class: 'knowledge', ...data } as never });
}
async function snapshot(id: string) {
  const m = await db.memory.findUniqueOrThrow({ where: { id } });
  return { urn: m.urn, org: m.organizationId, owner: m.ownerUserId, user: m.userId, class: m.class, members: await db.memoryMember.count({ where: { memoryId: id } }) };
}

beforeEach(async () => {
  await cleanDb(db);
  const u = (n: number, h: string) => db.user.create({ data: { githubId: 700400 + n, githubUsername: h, handle: h } });
  [pat, lee, raj, ana] = [await u(1, 'pat7046'), await u(2, 'lee7046'), await u(3, 'raj7046'), await u(4, 'ana7046')];
  const org = (urn: string) => db.organization.create({ data: { name: urn, urn } });
  [acme, beta, gamma] = [await org('acme7046'), await org('beta7046'), await org('gamma7046')];
  await db.orgMember.createMany({ data: [
    { organizationId: acme.id, userId: raj.id, role: 'ADMIN' },
    { organizationId: beta.id, userId: pat.id, role: 'CONTRIBUTOR' },
  ] });
  k = await mk({ urn: 'acme7046:k', organizationId: acme.id });
  l = await mk({ urn: 'lee7046:l', ownerUserId: lee.id });
});

const REFUSED = { extensions: { code: 'FORBIDDEN' } };

for (const role of ['ADMIN', 'OWNER'] as const) {
  for (const dryRun of [false, true]) {
    describe(`platform ${role}, dryRun=${dryRun}`, () => {
      beforeEach(async () => { await db.user.update({ where: { id: pat.id }, data: { roles: [role] } }); });
      const run = (input: Record<string, unknown>) => resolvers.Mutation.transferMemoryOwnership(null, { dryRun, ...input } as never, as(pat.id, [role]));

      for (const [name, getId] of [['K', () => k.id], ['L', () => l.id]] as const) {
        for (const targetClass of ['personal', 'private']) {
          it(`${name} to the caller as ${targetClass}: refused, nothing written`, async () => {
            const before = await snapshot(getId());
            await expect(run({ memoryRef: getId(), userRef: pat.id, targetClass })).rejects.toMatchObject(REFUSED);
            expect(await snapshot(getId())).toEqual(before);
          });
        }
        it(`${name} to an organization the caller belongs to (knowledge): refused`, async () => {
          const before = await snapshot(getId());
          await expect(run({ memoryRef: getId(), orgRef: beta.id, targetClass: 'knowledge' })).rejects.toMatchObject(REFUSED);
          expect(await snapshot(getId())).toEqual(before);
        });
      }

      it('K to an organization the caller does not belong to, as a group memory: refused', async () => {
        const before = await snapshot(k.id);
        await expect(run({ memoryRef: k.id, orgRef: gamma.id, targetClass: 'group' })).rejects.toMatchObject(REFUSED);
        await expect(run({ memoryRef: k.id, orgRef: beta.id, targetClass: 'group' })).rejects.toMatchObject(REFUSED);
        expect(await snapshot(k.id)).toEqual(before);
      });

      it('a group memory moved with no targetClass stays a group memory: refused', async () => {
        const g = await mk({ urn: 'acme7046:g', organizationId: acme.id, class: 'group', visibility: 'GROUP' });
        await db.memoryMember.create({ data: { memoryId: g.id, userId: raj.id, role: 'owner' } });
        const before = await snapshot(g.id);
        await expect(run({ memoryRef: g.id, orgRef: gamma.id, resetGroupMembers: true })).rejects.toMatchObject(REFUSED);
        expect(await snapshot(g.id)).toEqual(before);
      });

      it('the refusal says why', async () => {
        await expect(run({ memoryRef: k.id, userRef: pat.id, targetClass: 'personal' })).rejects.toThrow(/platform admin/i);
      });

      it('moving it for someone else keeps working', async () => {
        const toAna = await run({ memoryRef: k.id, userRef: ana.id, targetClass: 'personal' });
        expect(toAna).toMatchObject({ applied: !dryRun });
        const toGamma = await run({ memoryRef: l.id, orgRef: gamma.id, targetClass: 'knowledge' });
        expect(toGamma).toMatchObject({ applied: !dryRun });
        // The organization's own memory to an organization the caller is not in, as knowledge (the Acme-owned path).
        const k2 = await mk({ urn: 'acme7046:k-gamma', organizationId: acme.id });
        const kToGamma = await run({ memoryRef: k2.id, orgRef: gamma.id, targetClass: 'knowledge' });
        expect(kToGamma).toMatchObject({ applied: !dryRun });
        if (!dryRun) {
          expect(await db.memoryMember.count({ where: { userId: pat.id } })).toBe(0);
          expect(await db.memory.findUniqueOrThrow({ where: { id: l.id } })).toMatchObject({ organizationId: gamma.id });
        }
      });

      it("Lee's personal and private memories stay refused", async () => {
        for (const memoryClass of ['personal', 'private']) {
          const p = await mk({ urn: `lee7046:${memoryClass}`, userId: lee.id, ownerUserId: lee.id, class: memoryClass, visibility: null });
          const before = await snapshot(p.id);
          // Refused as today, by the source gate this change does not touch: the platform role cannot read Lee's strict-owned
          // memory, so the answer is the concealing MEMORY_NOT_FOUND, to an organization and to the caller alike.
          await expect(run({ memoryRef: p.id, orgRef: gamma.id, targetClass: 'knowledge' })).rejects.toThrow(/^MEMORY_NOT_FOUND/);
          await expect(run({ memoryRef: p.id, userRef: pat.id, targetClass: memoryClass })).rejects.toThrow(/^MEMORY_NOT_FOUND/);
          expect(await snapshot(p.id)).toEqual(before);
        }
      });
    });
  }
}

describe('a person with a claim of their own is judged as today', () => {
  it('Raj, an ADMIN of Acme, moves K to himself', async () => {
    const r = await resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: k.id, userRef: raj.id, targetClass: 'personal' } as never, as(raj.id));
    expect(r).toMatchObject({ applied: true });
  });
  it('a platform admin who is also an ADMIN of Acme moves K to themselves and to Beta', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['ADMIN'] } });
    await db.orgMember.create({ data: { organizationId: acme.id, userId: pat.id, role: 'ADMIN' } });
    const r = await resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: k.id, userRef: pat.id, targetClass: 'personal' } as never, as(pat.id, ['ADMIN']));
    expect(r).toMatchObject({ applied: true });
    const m = await mk({ urn: 'acme7046:k2', organizationId: acme.id });
    const r2 = await resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: m.id, orgRef: beta.id, targetClass: 'group' } as never, as(pat.id, ['ADMIN']));
    expect(r2).toMatchObject({ applied: true });
  });
  it("the owner of L (a person's knowledge memory) who is also a platform admin may move it to an org they belong to", async () => {
    await db.user.update({ where: { id: lee.id }, data: { roles: ['ADMIN'] } });
    await db.orgMember.create({ data: { organizationId: gamma.id, userId: lee.id, role: 'ADMIN' } });
    const r = await resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: l.id, orgRef: gamma.id, targetClass: 'knowledge' } as never, as(lee.id, ['ADMIN']));
    expect(r).toMatchObject({ applied: true });
  });
  it('a platform admin who is a REVOKED member of Beta may move K there', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['ADMIN'] } });
    await db.orgMember.updateMany({ where: { organizationId: beta.id, userId: pat.id }, data: { deletedAt: new Date() } });
    const r = await resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: k.id, orgRef: beta.id, targetClass: 'knowledge' } as never, as(pat.id, ['ADMIN']));
    expect(r).toMatchObject({ applied: true });
  });
});

describe('the check is asked again inside the transaction, and a strict owner keeps their own claim', () => {
  it('a membership added after the first check refuses the apply', async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['ADMIN'] } });
    const real = db.orgMember.findFirst.bind(db.orgMember);
    let added = false;
    const spy = vi.spyOn(db.orgMember, 'findFirst').mockImplementation((async (args: { where?: { organizationId?: string } }) => {
      const found = await real(args as never);
      if (!added && args?.where?.organizationId === gamma.id) {
        added = true;
        await db.orgMember.create({ data: { organizationId: gamma.id, userId: pat.id, role: 'CONTRIBUTOR' } });
      }
      return found;
    }) as never);
    try {
      const before = await snapshot(k.id);
      await expect(resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: k.id, orgRef: gamma.id, targetClass: 'knowledge' } as never, as(pat.id, ['ADMIN']))).rejects.toMatchObject(REFUSED);
      expect(added).toBe(true);
      expect(await snapshot(k.id)).toEqual(before);
    } finally {
      spy.mockRestore();
    }
  });

  it("a platform admin moves their own personal memory (anchored in Acme, no ownerUserId) to an organization they belong to", async () => {
    await db.user.update({ where: { id: pat.id }, data: { roles: ['ADMIN'] } });
    const mine = await mk({ urn: 'pat7046:mine', userId: pat.id, organizationId: acme.id, class: 'personal', visibility: null });
    const r = await resolvers.Mutation.transferMemoryOwnership(null, { memoryRef: mine.id, orgRef: beta.id, targetClass: 'knowledge' } as never, as(pat.id, ['ADMIN']));
    expect(r).toMatchObject({ applied: true });
  });
});
