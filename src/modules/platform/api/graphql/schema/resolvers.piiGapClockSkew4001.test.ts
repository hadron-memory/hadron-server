/**
 * hadron-cli#4001: a gap row whose last time lies ahead of the database clock (a fast host clock) is stored with the
 * time lowered to the database's, never refused; a refused gap row is lost for good, and the gap row is the record that
 * accesses were missed (the draft rule "Gaps are recorded, never silent", Holger's answer A to QGS). Only the times are
 * lowered: the count, and every structural refusal, stand.
 */
import { ApolloServer } from '@apollo/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { db } from '../../../../../shared/integrations/db/client.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';

const server = new ApolloServer<Context>({ typeDefs, resolvers });
const RECORD = `mutation($a: ID!, $e: PiiAccessEntryInput!) { recordPiiAccess(appRef: $a, entry: $e) { id recordedAt } }`;
const MIN = 60_000;

let app: { id: string }, member: string;

async function record(entry: Record<string, unknown>) {
  const res = await server.executeOperation({ query: RECORD, variables: { a: app.id, e: { kind: 'GAP', harness: 'claude', missedCount: 3, ...entry } } },
    { contextValue: { db, roles: ['READER'], userId: member } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  return res.body.singleResult.errors?.[0]?.extensions?.code as string | undefined;
}
const dbNow = async () => (await db.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AT TIME ZONE 'UTC' AS now`)[0].now;
const gapRows = () => db.piiAccessRecord.findMany({ where: { kind: 'GAP' }, orderBy: { seq: 'asc' } });
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'PII', urn: 'pii.example' } });
  member = (await db.user.create({ data: { id: generateId(), handle: 'max', name: 'max' } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'READER' } });
  app = await db.app.create({ data: { id: generateId(), name: 'team', urn: 'pii.example:team', organizationId: org.id } });
  await db.appMember.create({ data: { appId: app.id, userId: member, role: 'guide' } });
});

describe('a gap row from a host whose clock is fast', () => {
  it('is stored with its last time lowered to the database time, and its count and first time kept', async () => {
    const first = new Date(Date.now() - 20 * MIN).toISOString();
    const before = await dbNow();
    expect(await record({ gapFirstAt: first, gapLastAt: ahead(10 * MIN) })).toBeUndefined();
    const after = await dbNow();
    const [row] = await gapRows();
    expect(row).toMatchObject({ missedCount: 3, gapFirstAt: new Date(first) });
    expect(row.gapLastAt!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1);
    expect(row.gapLastAt!.getTime()).toBeLessThanOrEqual(after.getTime() + 1);
  });

  it('has its first time lowered with the last when both lie ahead, so the first is never after the last', async () => {
    const before = await dbNow();
    expect(await record({ gapFirstAt: ahead(20 * MIN), gapLastAt: ahead(30 * MIN) })).toBeUndefined();
    const after = await dbNow();
    const [row] = await gapRows();
    expect(row.gapFirstAt!.getTime()).toBeLessThanOrEqual(row.gapLastAt!.getTime());
    for (const t of [row.gapFirstAt!, row.gapLastAt!]) {
      expect(t.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1);
      expect(t.getTime()).toBeLessThanOrEqual(after.getTime() + 1);
    }
    expect(row.missedCount).toBe(3);
  });

  it('lowers a first time that is ahead with the last, though neither is more than 10 minutes ahead', async () => {
    expect(await record({ gapFirstAt: ahead(7 * MIN), gapLastAt: ahead(9 * MIN) })).toBeUndefined();
    const [row] = await gapRows();
    expect(row.gapFirstAt!.getTime()).toBeLessThanOrEqual(row.gapLastAt!.getTime());
    expect(row.gapLastAt!.getTime()).toBeLessThan(Date.now() + 5 * MIN);
  });

  it('is stored as sent when it lies no more than 5 minutes ahead', async () => {
    const first = new Date(Date.now() - 10 * MIN).toISOString(), last = ahead(4 * MIN);
    expect(await record({ gapFirstAt: first, gapLastAt: last })).toBeUndefined();
    expect(await gapRows()).toMatchObject([{ gapFirstAt: new Date(first), gapLastAt: new Date(last), missedCount: 3 }]);
  });
});

describe('what a gap row is still refused for', () => {
  it('a count outside 1 to 1,000,000, a missing time, and a first time after the last as sent, even when both lie ahead', async () => {
    const t = ahead(-10 * MIN);
    for (const bad of [{ missedCount: 0 }, { missedCount: 1_000_001 }, { missedCount: null }, { gapFirstAt: null, gapLastAt: t }, { gapFirstAt: t, gapLastAt: null },
      { gapFirstAt: ahead(30 * MIN), gapLastAt: ahead(20 * MIN) }, { gapFirstAt: t, gapLastAt: ahead(-20 * MIN) }]) {
      expect(await record({ gapFirstAt: t, gapLastAt: t, ...bad }), JSON.stringify(bad)).toBe('BAD_USER_INPUT');
    }
    expect(await gapRows()).toEqual([]);
  });
});
