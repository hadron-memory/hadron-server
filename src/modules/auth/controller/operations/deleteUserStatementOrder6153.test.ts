/**
 * #6153 (`auth` slice D; Holger, 2026-12-08, turn 140 of the design discussion): account deletion is cut at the places
 * where a module above `auth` writes, and NO STATEMENT CHANGES PLACE. This file pins that: it deletes an account with
 * every database operation of the deletion recorded (model, action and arguments; raw SQL with its text), and holds
 * the sequence against the one recorded on `main` before the cut.
 *
 * The recording is of the operations the deletion sends through the client it is given (its transaction and its
 * fresh-snapshot reads). Rows a foreign key or a trigger removes are the database's own work and follow from them.
 *
 * To record again ON PURPOSE (the deletion's order of locks and writes is being changed, which is a change of
 * behaviour): `HADRON_RECORD_DELETION_ORDER=1 pnpm vitest run <this file>`, and say why in the pull request.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import {
  ADMIN, ANA, anaInASharedOrganization, anaWithEverything, APP, APP_MEMORY, ANA_SYSTEM, BO, BO_IN_ANAS_APP, BO_KNOWLEDGE,
  holdAgainstRecording, person, PERSONAL, recording, reverseRowOrder, SHARED_ORG, SOLO_ORG, TENANT, withScans,
} from '../../test/deletionRecording.js';
import { deleteUserAccount, SoleOrgOwnerError } from './deleteUser.js';

beforeEach(async () => { await cleanDb(db); });

describe('account deletion sends the same operations in the same order as before the cut (#6153, slice D)', () => {
  it('a person with nothing but an account', async () => {
    await person(ANA, 'ana6153');
    const { client, lines } = recording();
    await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA });
    holdAgainstRecording('plain', lines);
    expect((await db.user.findUniqueOrThrow({ where: { id: ANA } })).deletedAt).not.toBeNull();
  });

  it('a person who owns an organization, an App, an Agent, memories, credentials and links', async () => {
    await anaWithEverything();
    const { client, lines } = recording();
    await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA });
    holdAgainstRecording('everything', lines);
    // The fixture did reach the branches: her organization died, Bo's memory in Ana's App stays.
    expect((await db.organization.findUniqueOrThrow({ where: { id: SOLO_ORG } })).deletedAt).not.toBeNull();
    expect(await db.app.findUnique({ where: { id: APP } })).toBeNull();
    expect(await db.memory.findMany({ where: { id: { in: [APP_MEMORY, PERSONAL, TENANT, ANA_SYSTEM] } } })).toEqual([]);
    expect(await db.memory.findUnique({ where: { id: BO_IN_ANAS_APP } })).not.toBeNull();
    expect(await db.memory.findUnique({ where: { id: BO_KNOWLEDGE } })).not.toBeNull();
  });

  it('a member of an organization someone else owns: the membership ends, the organization lives', async () => {
    await anaInASharedOrganization();
    const { client, lines } = recording();
    await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA });
    holdAgainstRecording('shared', lines);
    expect((await db.organization.findUniqueOrThrow({ where: { id: SHARED_ORG } })).deletedAt).toBeNull();
    expect(await db.orgMember.count({ where: { organizationId: SHARED_ORG, userId: ANA, deletedAt: null } })).toBe(0);
    expect(await db.orgMember.count({ where: { organizationId: SHARED_ORG, userId: BO, deletedAt: null } })).toBe(1);
  });

  // A read with no stated order returns rows in the order of the plan the database chose, which differs between a
  // fresh database and one a whole run has used. The recordings must be the same under each.
  describe('the same recordings whatever order the database returns rows in', () => {
    it.each([['everything', anaWithEverything], ['shared', anaInASharedOrganization]] as const)('"%s", read by sequential scan with the rows of every table reversed', async (name, fixture) => {
      await fixture();
      await withScans('sequential', async () => {
        expect(await reverseRowOrder()).toBeGreaterThanOrEqual(name === 'everything' ? 6 : 2);
        const { client, lines } = recording();
        await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA });
        holdAgainstRecording(name, lines);
      });
    });

    it.each([['everything', anaWithEverything], ['shared', anaInASharedOrganization]] as const)('"%s", read by index', async (name, fixture) => {
      await fixture();
      await withScans('index', async () => {
        const { client, lines } = recording();
        await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA });
        holdAgainstRecording(name, lines);
      });
    });
  });

  // Not while recording: there the comparison writes the file instead.
  it.skipIf(process.env.HADRON_RECORD_DELETION_ORDER === '1')('a sequence that differs fails, naming the first operation that does', async () => {
    await person(ANA, 'ana6153');
    const { client, lines } = recording();
    await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA });
    // Two neighbours that differ, swapped: the first of them is named.
    const i = lines.findIndex((line, k) => k >= 10 && line !== lines[k + 1]);
    const swapped = [...lines]; [swapped[i], swapped[i + 1]] = [swapped[i + 1], swapped[i]];
    expect(() => holdAgainstRecording('plain', swapped)).toThrow(`"plain": operation ${i + 1} differs from the recording (52 sent, 52 recorded)`);
    expect(() => holdAgainstRecording('plain', lines.slice(0, -1))).toThrow(/operation 52 differs from the recording \(51 sent, 52 recorded\)/);
    expect(() => holdAgainstRecording('plain', [...lines, 'User.count {}'])).toThrow(/operation 53 differs from the recording \(53 sent, 52 recorded\)/);
  });

  it('an administrator erasing another person, with a reason (the audit row and the notice)', async () => {
    await anaWithEverything();
    await person(ADMIN, 'admin6153', ['ADMIN']);
    const { client, lines } = recording();
    await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ADMIN, reason: 'requested by the person' });
    holdAgainstRecording('by-admin', lines);
    expect(await db.userDeletionAudit.count({ where: { targetUserId: ANA } })).toBe(1);
  });

  it('a refusal (the only owner of an organization with other members): the operations up to the refusal', async () => {
    await person(ANA, 'ana6153'); await person(BO, 'bo6153');
    await db.organization.create({ data: { id: SHARED_ORG, name: 'shared6153', urn: 'shared6153.test' } });
    await db.orgMember.create({ data: { organizationId: SHARED_ORG, userId: ANA, role: 'OWNER' } as never });
    await db.orgMember.create({ data: { organizationId: SHARED_ORG, userId: BO, role: 'ADMIN' } as never });
    const { client, lines } = recording();
    await expect(deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA })).rejects.toBeInstanceOf(SoleOrgOwnerError);
    holdAgainstRecording('refused', lines);
    expect((await db.user.findUniqueOrThrow({ where: { id: ANA } })).deletedAt).toBeNull();
  });
});
