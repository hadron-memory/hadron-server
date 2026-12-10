/**
 * #6153: what `auth` asks of the module above it when a member leaves an organization (`auth/needs.ts`, "A member
 * leaves an organization"), with the filler a server has (`src/composition/hooks.ts`).
 *
 * Holds what the slot's contract states: `platform` fills it; the removal asks it once, in its own transaction, after
 * the membership row is soft-deleted and the person's invitations are revoked, saying whether the person left or was
 * removed; a membership that had already ended asks nothing; the filler's failure takes the removal with it; and the
 * slot is required, so a composition that leaves it empty does not start and removes nobody.
 *
 * That the grants then end, in which Apps, and with which recorded cause is held where it was before the cut
 * (`platform/test/integration/resolvers.org.removeMemberDeparture4171.test.ts`), through the same door.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Prisma } from '../../generated/prisma/index.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { assertRequiredNeedsFilled, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { authNeeds, type MemberDeparture } from '../../modules/auth/needs.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideAuthNeeds } from '../hooks.js';
import { endDepartedMemberGrants, memberDepartureReason } from '../../modules/platform/lib/grants/departure.js';
import { Prisma as Sql } from '../../generated/prisma/index.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld } from '../../modules/platform/lib/grants/grantFixtures3668.js';

type Removal = (parent: unknown, args: { orgRef: string; userRef: string }, ctx: Context) => Promise<unknown>;
const removeOrgMember = (resolvers.Mutation as unknown as { removeOrgMember: Removal }).removeOrgMember;
const as = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

let restore: (() => void) | null = null;
let org: string;
let owner: string;
let admin: string;
let invitation: string;

/** What the slot was asked, and what the transaction showed at that moment. */
interface Asked { organizationId: string; userId: string; departure: MemberDeparture; membershipEnded: boolean; invitationRevoked: boolean }
let asked: Asked[];

/** Put a probe in the slot, under the composition's name for it. `then` runs after the probe has looked. */
function probe(then: () => Promise<void> = async () => {}): void {
  authNeeds.provide('endDepartedMemberGrants', 'platform', async (tx: Prisma.TransactionClient, organizationId, userId, departure) => {
    const member = await tx.orgMember.findUniqueOrThrow({ where: { organizationId_userId: { organizationId, userId } } });
    const invite = await tx.userInvitation.findUniqueOrThrow({ where: { id: invitation } });
    asked.push({ organizationId, userId, departure, membershipEnded: member.deletedAt !== null, invitationRevoked: invite.deletedAt !== null });
    await then();
  });
}

const membershipLive = async (userId: string) =>
  (await db.orgMember.findUniqueOrThrow({ where: { organizationId_userId: { organizationId: org, userId } } })).deletedAt === null;
const invitationLive = async () => (await db.userInvitation.findUniqueOrThrow({ where: { id: invitation } })).deletedAt === null;

beforeEach(async () => {
  await cleanDb(db);
  asked = [];
  org = (await db.organization.create({ data: { name: 'departure-6153', urn: 'departure-6153.test' } })).id;
  owner = (await db.user.create({ data: { handle: 'owner-md6153', email: 'owner-md6153@example.test', roles: [] } })).id;
  admin = (await db.user.create({ data: { handle: 'admin-md6153', email: 'admin-md6153@example.test', roles: [] } })).id;
  await db.orgMember.createMany({ data: [
    { organizationId: org, userId: owner, role: 'OWNER' },
    { organizationId: org, userId: admin, role: 'ADMIN' },
  ] });
  // An invitation the admin issued: the removal revokes it before it asks the slot.
  invitation = (await db.userInvitation.create({ data: {
    organizationId: org, senderUserId: admin, slug: 'slug-md6153', email: 'guest-md6153@example.test', memberRole: 'READER',
  } })).id;
});
// The composition's own filler back in place, whatever a test put there.
afterEach(() => { restore?.(); restore = null; provideAuthNeeds(); });
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

describe('who fills what `auth` asks when a member leaves', () => {
  it('the composition names `platform`, fills the slot again after it was emptied, and refuses a second module', () => {
    expect(authNeeds.providers().endDepartedMemberGrants).toEqual(['platform']);
    restore = authNeeds.clearForTests();
    expect(authNeeds.providers().endDepartedMemberGrants).toEqual([]);
    provideAuthNeeds();
    expect(authNeeds.providers().endDepartedMemberGrants).toEqual(['platform']);
    expect(() => authNeeds.provide('endDepartedMemberGrants', 'another', async () => {})).toThrow(/platform/);
  });

  it('the composition\'s own filler ends the grant the person holds in that organization\'s App, with the cause', async () => {
    // Emptied and filled by `provideAuthNeeds` alone, so nothing the test setup provided answers here.
    restore = authNeeds.clearForTests();
    provideAuthNeeds();
    const w = await seedWorld();
    await db.orgMember.createMany({ data: [
      { organizationId: w.orgId, userId: w.userId, role: 'OWNER' },
      { organizationId: w.orgId, userId: w.user2Id, role: 'ADMIN' },
    ] });
    const hourAgo = raw(`${DB_NOW} - interval '1 hour'`);
    const removed = await insertGrantUnguarded(w, { activated_at: hourAgo, user_id: w.user2Id, app_id: w.appId } as never);
    const other = await insertGrantUnguarded(w, { activated_at: hourAgo, user_id: w.userId, app_id: w.appId } as never);
    const cause = async (id: string) => (await db.$queryRaw<Array<{ departed: boolean; cause: string | null }>>(Sql.sql`
      SELECT holder_departed_at IS NOT NULL AS departed, (to_jsonb(g)->>'holder_departure_reason') AS cause FROM grants g WHERE id = ${id}`))[0];

    await removeOrgMember({}, { orgRef: w.orgId, userRef: w.user2Id }, as(w.user2Id));

    expect(await cause(removed)).toEqual({ departed: true, cause: 'ORG_LEFT' });
    expect(await cause(other)).toEqual({ departed: false, cause: null });
  });
});

describe('the cause `platform` records for each way of leaving', () => {
  it('is its own word for each of `auth`\'s two, and a way `auth` does not name is refused before anything is written', async () => {
    expect(memberDepartureReason('left')).toBe('ORG_LEFT');
    expect(memberDepartureReason('removed')).toBe('ORG_REMOVED');
    // The compiler refuses a third kind (the switch is exhaustive over auth's type). A value that reaches it anyway is
    // not recorded as a removal: it is refused, and the transaction is never touched.
    expect(() => memberDepartureReason('expired' as MemberDeparture)).toThrow(/no cause is recorded for the departure "expired"/);
    const untouched = new Proxy({}, { get: (_target, key) => { throw new Error(`the transaction was used: ${String(key)}`); } }) as Prisma.TransactionClient;
    await expect(endDepartedMemberGrants(untouched, 'an-organization', 'a-user', 'expired' as MemberDeparture)).rejects.toThrow(/no cause is recorded/);
  });
});

describe('when the removal asks', () => {
  it('once, in its transaction, after the membership is ended and the invitations are revoked: removed by another', async () => {
    probe();
    await removeOrgMember({}, { orgRef: org, userRef: admin }, as(owner));
    expect(asked).toEqual([{ organizationId: org, userId: admin, departure: 'removed', membershipEnded: true, invitationRevoked: true }]);
    expect(await membershipLive(admin)).toBe(false);
  });

  it('a person who removes their own membership is said to have left', async () => {
    probe();
    await removeOrgMember({}, { orgRef: org, userRef: admin }, as(admin));
    expect(asked).toEqual([{ organizationId: org, userId: admin, departure: 'left', membershipEnded: true, invitationRevoked: true }]);
  });

  it('a membership that had already ended asks nothing', async () => {
    await removeOrgMember({}, { orgRef: org, userRef: admin }, as(owner));
    probe();
    await removeOrgMember({}, { orgRef: org, userRef: admin }, as(owner));
    expect(asked).toEqual([]);
  });

  it('a removal that is refused asks nothing', async () => {
    probe();
    // The last owner cannot be removed.
    await expect(removeOrgMember({}, { orgRef: org, userRef: owner }, as(owner))).rejects.toThrow(/last owner/);
    expect(asked).toEqual([]);
    expect(await membershipLive(owner)).toBe(true);
  });
});

describe('the filler is part of the removal', () => {
  it('its failure takes the removal with it: the member stays and the invitation stays', async () => {
    probe(async () => { throw new Error('the module above failed'); });
    await expect(removeOrgMember({}, { orgRef: org, userRef: admin }, as(owner))).rejects.toThrow('the module above failed');
    // It was asked, and saw the membership ended inside the transaction that then rolled back.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ membershipEnded: true, invitationRevoked: true });
    expect(await membershipLive(admin)).toBe(true);
    expect(await invitationLive()).toBe(true);
  });

  it('the slot is required: with it empty the server does not start and nobody is removed', async () => {
    restore = authNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).toContain('auth.endDepartedMemberGrants');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);

    await expect(removeOrgMember({}, { orgRef: org, userRef: admin }, as(owner))).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect(await membershipLive(admin)).toBe(true);
    expect(await invitationLive()).toBe(true);
  });
});
