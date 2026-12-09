/**
 * #6153 (`auth` slice D): what `auth` asks of the modules above it when an owner is deleted (`auth/needs.ts`,
 * "Deleting an owner"), with the fillers a server has (`src/composition/hooks.ts`).
 *
 * Holds what the slots' contract states: which module fills which slot; the order in which an erasure asks them; that
 * a filler's failure anywhere takes the whole erasure with it; that what a filler leaves for after the commit is
 * started after it, in the stated order, and never for an erasure that did not commit; and that every slot is
 * required, so a composition that leaves one empty does not start and erases nobody.
 *
 * That no statement of the erasure changed place when the slots were cut is held where the erasure is
 * (`auth/controller/operations/deleteUserStatementOrder6153.test.ts`), with the fillers the test setup gives every
 * test. The last group here holds the composition's own fillers (`provideAuthNeeds`) to the same recordings.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { assertRequiredNeedsFilled, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { authNeeds, type AuthNeeds } from '../../modules/auth/needs.js';
import { deleteUserAccount } from '../../modules/auth/controller/operations/deleteUser.js';
import { softDeleteOrganizationCore } from '../../modules/auth/controller/operations/softDeleteOrganization.js';
import { ADMIN, ANA, anaWithEverything, holdAgainstRecording, person, recording } from '../../modules/auth/test/deletionRecording.js';
import { provideAuthNeeds } from '../hooks.js';

/** The slots for deleting an owner and the module the composition fills each with. */
const FILLED_BY = {
  ownerLedgerSnapshotFresh: 'billing',
  beforePersonMemoriesErased: 'core',
  erasePersonOwnedData: 'platform',
  releasePersonHoldsAndSessions: 'platform',
  erasePersonConnections: 'platform',
  erasePersonMemberships: 'platform',
  deleteOwnerSecrets: 'platform',
  detachOwnerFromLedger: 'billing',
  endPersonGrants: 'platform',
  removeOrganizationChatTools: 'platform',
} as const satisfies Partial<Record<keyof AuthNeeds, string>>;
type Slot = keyof typeof FILLED_BY;
const SLOTS = Object.keys(FILLED_BY) as Slot[];

let restore: (() => void) | null = null;
let ana: string;
let org: string;
let notes: string;

/** Put `wrap(real)` in the place of a slot's filler, under the composition's name for it. */
function replace(slot: Slot, wrap: (real: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => Promise<unknown>): void {
  const real = authNeeds.use(slot) as unknown as (...args: unknown[]) => Promise<unknown>;
  authNeeds.provide(slot, FILLED_BY[slot], wrap(real) as never);
}

const live = async () => ({
  ana: (await db.user.findUniqueOrThrow({ where: { id: ana } })).deletedAt === null,
  org: (await db.organization.findUniqueOrThrow({ where: { id: org } })).deletedAt === null,
  notes: (await db.memory.findUnique({ where: { id: notes } })) !== null,
  key: (await db.userApiKey.findFirstOrThrow({ where: { userId: ana } })).revokedAt === null,
});
const ALL_LIVE = { ana: true, org: true, notes: true, key: true };

beforeEach(async () => {
  await cleanDb(db);
  // Ana, the organization only she is in (it dies with her), a memory of hers and a key.
  ana = (await db.user.create({ data: { handle: 'ana-od6153', email: 'ana-od6153@example.test', roles: [] } })).id;
  org = (await db.organization.create({ data: { name: 'solo-od6153', urn: 'solo-od6153.test' } })).id;
  await db.orgMember.create({ data: { organizationId: org, userId: ana, role: 'OWNER' } });
  notes = (await db.memory.create({ data: { name: 'notes', urn: 'ana-od6153:notes', class: 'personal', userId: ana, ownerUserId: ana, tags: [] } as never })).id;
  await db.userApiKey.create({ data: { userId: ana, keyHash: 'hash-od6153', keyPreview: 'hdr_user_od', oauthScopes: [] } as never });
});
// The composition's own fillers back in place, whatever a test put there.
afterEach(() => { restore?.(); restore = null; provideAuthNeeds(); });

describe('who fills what `auth` asks when an owner is deleted', () => {
  it('the composition names one module for each slot', () => {
    const providers = authNeeds.providers();
    for (const slot of SLOTS) expect(providers[slot], slot).toEqual([FILLED_BY[slot]]);
  });

  it('refuses a second module for a slot', () => {
    for (const slot of SLOTS) expect(() => authNeeds.provide(slot, 'another', (async () => {}) as never), slot).toThrow(new RegExp(FILLED_BY[slot]));
  });
});

describe('an erasure asks every slot, in the order `auth` states', () => {
  it('a person, and the organization that dies with the person', async () => {
    const asked: string[] = [];
    for (const slot of SLOTS) {
      replace(slot, (real) => async (...args) => {
        const about = args.find((a) => a && typeof a === 'object' && ('userId' in a || 'organizationId' in a)) as Record<string, string> | undefined;
        const which = about ? ('userId' in about ? ' (person)' : ' (organization)') : args.includes('org') || args.includes(org) ? ' (organization)' : '';
        asked.push(`${slot}${which}`);
        return real(...args);
      });
    }
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    expect(asked).toEqual([
      'ownerLedgerSnapshotFresh (person)',
      'beforePersonMemoriesErased',
      // The organization only Ana was in, deleted inside her erasure:
      'ownerLedgerSnapshotFresh (organization)',
      'detachOwnerFromLedger (organization)',
      'deleteOwnerSecrets (organization)',
      'removeOrganizationChatTools (organization)',
      // Ana's own:
      'erasePersonOwnedData',
      'releasePersonHoldsAndSessions',
      'erasePersonConnections',
      'erasePersonMemberships',
      'deleteOwnerSecrets',
      'detachOwnerFromLedger (person)',
      'endPersonGrants',
    ]);
    expect(await live()).toEqual({ ana: false, org: false, notes: false, key: false });
  });

  it('deleting an organization alone asks its three, in order, and returns what is left for after the commit', async () => {
    const asked: string[] = [];
    for (const slot of SLOTS) replace(slot, (real) => async (...args) => { asked.push(slot); return real(...args); });
    const afterCommit = await db.$transaction((tx) => softDeleteOrganizationCore(tx, org));
    expect(asked).toEqual(['detachOwnerFromLedger', 'deleteOwnerSecrets', 'removeOrganizationChatTools']);
    expect(afterCommit).toBeTypeOf('function');
    expect((await live()).org).toBe(false);
  });
});

describe('a filler that fails takes the whole erasure with it', () => {
  it.each(SLOTS)('%s', async (slot) => {
    const failure = new Error(`${slot} failed`);
    replace(slot, () => async () => { throw failure; });
    await expect(deleteUserAccount(db, { targetUserId: ana, actorUserId: ana })).rejects.toBe(failure);
    expect(await live()).toEqual(ALL_LIVE);
  });
});

describe('what a filler leaves for after the commit', () => {
  const AFTER: Slot[] = ['erasePersonConnections', 'removeOrganizationChatTools', 'erasePersonOwnedData'];

  it('is started once the erasure has committed, in the order `auth` states: connections, organizations, owned data', async () => {
    const started: string[] = [];
    const seenAtStart: Array<ReturnType<typeof live>> = [];
    for (const slot of AFTER) {
      replace(slot, (real) => async (...args) => {
        const realAfter = await real(...args) as () => void;
        // Read from another connection at the moment it is started: only a committed erasure shows there.
        return () => { started.push(slot); seenAtStart.push(live()); realAfter(); };
      });
    }
    await deleteUserAccount(db, { targetUserId: ana, actorUserId: ana });
    expect(started).toEqual(['erasePersonConnections', 'removeOrganizationChatTools', 'erasePersonOwnedData']);
    for (const seen of await Promise.all(seenAtStart)) expect(seen.ana).toBe(false);
  });

  it('is never started for an erasure that did not commit', async () => {
    const started: string[] = [];
    for (const slot of AFTER) replace(slot, (real) => async (...args) => { await real(...args); return () => { started.push(slot); }; });
    // The last slot of the transaction fails, after all three returned their part.
    replace('endPersonGrants', () => async () => { throw new Error('too late'); });
    await expect(deleteUserAccount(db, { targetUserId: ana, actorUserId: ana })).rejects.toThrow('too late');
    expect(started).toEqual([]);
    expect(await live()).toEqual(ALL_LIVE);
  });
});

describe('with nothing filling the slots (a composition without the modules above)', () => {
  it('does not start: the start check names every one', () => {
    restore = authNeeds.clearForTests();
    for (const slot of SLOTS) expect(unfilledRequiredNeeds(), slot).toContain(`auth.${slot}`);
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it('erases nobody and deletes no organization', async () => {
    restore = authNeeds.clearForTests();
    await expect(deleteUserAccount(db, { targetUserId: ana, actorUserId: ana })).rejects.toBeInstanceOf(NeedsUnfilledError);
    await expect(db.$transaction((tx) => softDeleteOrganizationCore(tx, org))).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect(await live()).toEqual(ALL_LIVE);
  });
});

describe('the fillers a server has send the operations recorded before the cut', () => {
  // The test setup's fillers load their module on first use; these are the ones `provideAuthNeeds` names.
  beforeEach(async () => { await cleanDb(db); provideAuthNeeds(); });

  it('a person who owns organizations, an App, an Agent, memories, credentials and links', async () => {
    await anaWithEverything();
    const { client, lines } = recording();
    await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ANA });
    holdAgainstRecording('everything', lines);
  });

  it('an administrator erasing another person', async () => {
    await anaWithEverything();
    await person(ADMIN, 'admin6153', ['ADMIN']);
    const { client, lines } = recording();
    await deleteUserAccount(client, { targetUserId: ANA, actorUserId: ADMIN, reason: 'requested by the person' });
    holdAgainstRecording('by-admin', lines);
  });
});
