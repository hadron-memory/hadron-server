/**
 * #6153 (slice T of the `auth` pilot): `auth`'s ref-argument forms count two errors as a miss, a user and an
 * organization that do not exist. Before the move they shared `core`'s list of five. These pins hold, against the
 * real resolvers, that every shape of a ref that names nothing still answers the typed NOT_FOUND through each of the
 * four forms, and that a ref that names something resolves.
 */
import { GraphQLError } from 'graphql';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolveOrgRefArg, resolveRequiredOrgRef, resolveRequiredUserRef, resolveUserRefArg } from './refArgs.js';

const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('resolved'); }, (e: unknown) => e);
const expectTypedMiss = async (p: Promise<unknown>, label: string) => {
  const error = await caught(p);
  expect(error).toBeInstanceOf(GraphQLError);
  expect((error as GraphQLError).message).toBe(`No match for ${label}Ref.`);
  expect((error as GraphQLError).extensions.code).toBe('NOT_FOUND');
};

let user: { id: string; handle: string; email: string };
let org: { id: string; urn: string };

beforeEach(async () => {
  await cleanDb(db);
  const tag = generateId().slice(-8).toLowerCase();
  const created = await db.user.create({
    data: { id: generateId(), githubId: 61531, githubUsername: `ra-${tag}`, handle: `ra-${tag}`, email: `ra-${tag}@refargs.example` },
  });
  user = { id: created.id, handle: created.handle!, email: created.email! };
  org = await db.organization.create({ data: { id: generateId(), name: 'refargs', urn: `refargs-${tag}.example` } });
});

describe('auth ref-argument forms: a user ref', () => {
  const misses = (): Array<[string, string]> => [
    ['an id', generateId()],
    ['a URN', `hrn:user:nobody-${generateId().slice(-8).toLowerCase()}`],
    ['an email', `nobody-${generateId().slice(-8).toLowerCase()}@refargs.example`],
  ];

  it('that names nothing is the typed NOT_FOUND, in every shape, through both forms', async () => {
    for (const [, ref] of misses()) {
      await expectTypedMiss(resolveUserRefArg(db, { ref }), 'user');
      await expectTypedMiss(resolveUserRefArg(db, { id: ref }), 'user');
      await expectTypedMiss(resolveRequiredUserRef(db, ref), 'user');
    }
  });

  it('that names a user resolves to its id, by id, URN and email', async () => {
    for (const ref of [user.id, `hrn:user:${user.handle}`, user.email]) {
      expect(await resolveUserRefArg(db, { ref })).toBe(user.id);
      expect(await resolveRequiredUserRef(db, ref)).toBe(user.id);
    }
  });
});

describe('auth ref-argument forms: an organization ref', () => {
  const misses = (): Array<[string, string]> => [
    ['an id', generateId()],
    ['a URN', `hrn:org:nobody-${generateId().slice(-8).toLowerCase()}.example`],
  ];

  it('that names nothing is the typed NOT_FOUND, in every shape, through both forms', async () => {
    for (const [, ref] of misses()) {
      await expectTypedMiss(resolveOrgRefArg(db, { ref }), 'org');
      await expectTypedMiss(resolveOrgRefArg(db, { id: ref }), 'org');
      await expectTypedMiss(resolveRequiredOrgRef(db, ref), 'org');
    }
  });

  it('that names an organization resolves to its id, by id and URN', async () => {
    for (const ref of [org.id, `hrn:org:${org.urn}`]) {
      expect(await resolveOrgRefArg(db, { ref })).toBe(org.id);
      expect(await resolveRequiredOrgRef(db, ref)).toBe(org.id);
    }
  });
});
