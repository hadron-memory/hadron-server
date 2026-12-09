/**
 * #6153: the filler the test setup gives `auth`'s slot `endDepartedMemberGrants` (`src/composition/test/registerHooks.ts`).
 *
 * This file loads no composition: it calls `auth`'s door itself, so the filler that answers is the one every test
 * gets. Held: a member removed through that door loses the grants held in the organization's Apps, with the cause
 * `platform` records for each way of leaving, and a grant in another organization's App stays. The rule itself and
 * its edges are held through the assembled server in
 * `platform/test/integration/resolvers.org.removeMemberDeparture4171.test.ts`.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { Prisma } from '../../../../generated/prisma/index.js';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { AuthRequest } from '../../../auth/lib/auth/authRequest.js';
import { orgMutations } from '../../../auth/api/graphql/schema/resolvers.mutation.org.js';
import { DB_NOW, dropTestActions, insertGrantUnguarded, raw, seedWorld, type World } from './grantFixtures3668.js';

const HOUR_AGO = raw(`${DB_NOW} - interval '1 hour'`);
const as = (userId: string) => ({ db, userId, roles: ['READER'] }) as unknown as AuthRequest;
const cause = async (id: string) => (await db.$queryRaw<Array<{ departed: boolean; cause: string | null }>>(Prisma.sql`
  SELECT holder_departed_at IS NOT NULL AS departed, (to_jsonb(g)->>'holder_departure_reason') AS cause FROM grants g WHERE id = ${id}`))[0];

let w: World;
let elsewhere: string;

beforeEach(async () => {
  await cleanDb(db);
  w = await seedWorld();
  await db.orgMember.createMany({ data: [
    { organizationId: w.orgId, userId: w.userId, role: 'OWNER' },
    { organizationId: w.orgId, userId: w.user2Id, role: 'ADMIN' },
  ] });
  const other = await db.organization.create({ data: { name: 'elsewhere', urn: `elsewhere-${generateId().slice(0, 8)}.test` } });
  await db.orgMember.create({ data: { organizationId: other.id, userId: w.user2Id, role: 'CONTRIBUTOR' } });
  elsewhere = (await db.app.create({ data: { organizationId: other.id, name: 'elsewhere-app', urn: `${other.urn}:app` } })).id;
});
afterAll(async () => { await cleanDb(db); await dropTestActions(); });

describe('the test setup\'s filler for a member who leaves', () => {
  it('removed by another: the grant in the organization\'s App ends as ORG_REMOVED, the one elsewhere stays', async () => {
    const here = await insertGrantUnguarded(w, { activated_at: HOUR_AGO, user_id: w.user2Id, app_id: w.appId } as never);
    const there = await insertGrantUnguarded(w, { activated_at: HOUR_AGO, user_id: w.user2Id, app_id: elsewhere } as never);
    await orgMutations.removeOrgMember({}, { orgRef: w.orgId, userRef: w.user2Id }, as(w.userId));
    expect(await cause(here)).toEqual({ departed: true, cause: 'ORG_REMOVED' });
    expect(await cause(there)).toEqual({ departed: false, cause: null });
  });

  it('removing one\'s own membership: the grant ends as ORG_LEFT', async () => {
    const here = await insertGrantUnguarded(w, { activated_at: HOUR_AGO, user_id: w.user2Id, app_id: w.appId } as never);
    await orgMutations.removeOrgMember({}, { orgRef: w.orgId, userRef: w.user2Id }, as(w.user2Id));
    expect(await cause(here)).toEqual({ departed: true, cause: 'ORG_LEFT' });
  });
});
