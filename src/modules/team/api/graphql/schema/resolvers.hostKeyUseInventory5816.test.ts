/**
 * #5816 (cor:agt:070:07; follows #5810): every call a HOST KEY makes on the usage and session reads is a use, "reads
 * included, and calls the platform refuses", recorded in a write of its own. The DOOR is the query, not its `appKey`
 * filter (Victor's FIT): `usageEvents` and `usageEventsPage` (resolvers.query.session.ts), and the three session reads
 * an App key reaches through `ctx.appId` (`sessions`, `sessionsPage`, `session`), which sit in the same file.
 *   - ADMITTED: one `read` row, `count` the rows returned (a page's `items`, never its `total`); an empty answer is count 0.
 *   - REFUSED:  one row carrying the refusal's code (`APP_KEY_NOT_FOUND` for another key's filter, as for an unknown key;
 *               `BAD_USER_INPUT` for a malformed window), written apart from the call, so a rollback cannot erase it.
 *   - A key that never held `host:operate` records nothing (not a host key).
 * Rows are read after the call, from the outer client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let app: { id: string };
let manager: { id: string };
let hostKey: { id: string };
let otherKey: { id: string };
let plainKey: { id: string };
let sessionId: string;

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (k: { id: string }): Context => ({ db, appId: app.id, appKeyId: k.id, organizationId: org.id, roles: [] }) as Context;
const uses = (keyId: string) => db.hostKeyUse.findMany({ where: { appKeyId: keyId }, orderBy: { usedAt: 'asc' } });
const shape = async (keyId: string) => (await uses(keyId)).map((r) => [r.action, r.count, r.refusedCode]);

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Inv', urn: `inv5816-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 92 * 1_000_000 + n, githubUsername: `inv5816-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true } });
  hostKey = await mkKey(app.id, 'orca1');
  otherKey = await mkKey(app.id, 'other');
  plainKey = await mkKey(app.id, 'plain');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, { db, userId: manager.id, roles: ['READER'] } as Context);
  // Two events the host key made (attributed to no memory, so its own filter returns both) and one session of its App.
  await db.usageEvent.createMany({ data: [0, 1].map(() => ({ id: generateId(), type: 'read', appId: app.id, appKeyId: hostKey.id })) });
  sessionId = generateId();
  await db.session.create({ data: { id: sessionId, type: 'DEVELOPER', appId: app.id } });
});

/** `admittedCount` is the rows each door returns for the seeded data (usageEventsPage is asked for one row, see its test). */
type Door = {
  name: string;
  call: (c: Context, extra?: Record<string, unknown>) => Promise<unknown>;
  admittedCount: number;
  /** What the door answers a PLAIN key filtering by itself (no events of its own) or listing its App's one session. */
  plainAnswer: (a: any) => void;
};
const READ_QUERIES: Door[] = [
  { name: 'usageEvents', admittedCount: 2, plainAnswer: (a) => expect(a).toEqual([]), call: (c, e) => Q.usageEvents({}, { appKey: hostKey.id, ...e }, c) },
  { name: 'usageEventsPage', admittedCount: 2, plainAnswer: (a) => expect([a.items.length, a.total]).toEqual([0, 0]), call: (c, e) => Q.usageEventsPage({}, { appKey: hostKey.id, limit: 1, ...e }, c) },
  { name: 'sessions', admittedCount: 1, plainAnswer: (a) => expect(a.map((r: { id: string }) => r.id)).toEqual([sessionId]), call: (c) => Q.sessions({}, {}, c) },
  { name: 'sessionsPage', admittedCount: 1, plainAnswer: (a) => expect([a.items.map((r: { id: string }) => r.id), a.total]).toEqual([[sessionId], 1]), call: (c) => Q.sessionsPage({}, {}, c) },
  { name: 'session', admittedCount: 1, plainAnswer: (a) => expect(a?.id).toBe(sessionId), call: (c) => Q.session({}, { id: sessionId }, c) },
];

afterEach(() => vi.restoreAllMocks());

describe('#5816 a host key on the usage and session reads leaves exactly one HostKeyUse (cor:agt:070:07)', () => {
  for (const d of READ_QUERIES) {
    it(`${d.name}: admitted call records a read`, async () => {
      // usageEventsPage asks for one row of two: count is the rows RETURNED (1), never the page total (2).
      const expected = d.name === 'usageEventsPage' ? 1 : d.admittedCount;
      await d.call(keyCtx(hostKey));
      expect(await shape(hostKey.id)).toEqual([['read', expected, null]]);
    });
  }

  it('usageEvents / usageEventsPage with NO appKey filter still record (the door is the query, not the filter); empty answer is count 0', async () => {
    await Q.usageEvents({}, {}, keyCtx(hostKey));
    await Q.usageEventsPage({}, {}, keyCtx(hostKey));
    expect(await shape(hostKey.id)).toEqual([['read', 0, null], ['read', 0, null]]);
  });

  it('session(id) of an unknown id answers null and records count 0', async () => {
    expect(await Q.session({}, { id: generateId() }, keyCtx(hostKey))).toBeNull();
    expect(await shape(hostKey.id)).toEqual([['read', 0, null]]);
  });

  for (const name of ['usageEvents', 'usageEventsPage'] as const) {
    const door = READ_QUERIES.find((x) => x.name === name)!;
    it(`${name}: another key's filter is refused APP_KEY_NOT_FOUND and records that code; an unknown key records the same`, async () => {
      await expect(door.call(keyCtx(hostKey), { appKey: otherKey.id })).rejects.toMatchObject({ extensions: { code: 'APP_KEY_NOT_FOUND' } });
      await expect(door.call(keyCtx(hostKey), { appKey: generateId() })).rejects.toMatchObject({ extensions: { code: 'APP_KEY_NOT_FOUND' } });
      expect(await shape(hostKey.id)).toEqual([['read', null, 'APP_KEY_NOT_FOUND'], ['read', null, 'APP_KEY_NOT_FOUND']]);
    });

    it(`${name}: a malformed window is refused BAD_USER_INPUT and the refusal is a use too`, async () => {
      await expect(door.call(keyCtx(hostKey), { since: 'yesterday' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      expect(await shape(hostKey.id)).toEqual([['read', null, 'BAD_USER_INPUT']]);
    });

    it(`${name}: the door's own transaction work is rolled back by its refusal, and the use survives (written from the outer client, never the transaction)`, async () => {
      // The door's first read of the key runs INSIDE a real interactive transaction that writes a marker row and then
      // refuses with the code the door itself uses; the transaction rolls back. A recorder that wrote through the
      // transaction (or through anything the refusal unwinds) would lose its row with the marker.
      const marker = generateId();
      const real = db.appKey.findUnique.bind(db.appKey);
      const spy = vi.spyOn(db.appKey, 'findUnique').mockImplementationOnce((async () =>
        db.$transaction(async (tx) => {
          await tx.usageEvent.create({ data: { id: marker, type: 'read', appId: app.id } });
          throw new GraphQLError('App key not found.', { extensions: { code: 'APP_KEY_NOT_FOUND' } });
        })) as never);
      await expect(door.call(keyCtx(hostKey), { appKey: otherKey.id })).rejects.toMatchObject({ extensions: { code: 'APP_KEY_NOT_FOUND' } });
      spy.mockRestore();
      void real;
      expect(await db.usageEvent.findUnique({ where: { id: marker } }), 'the transaction really rolled back').toBeNull();
      expect(await shape(hostKey.id)).toEqual([['read', null, 'APP_KEY_NOT_FOUND']]);
    });
  }

  describe('a key that never held host:operate records nothing (it is not a host key); the same calls by the host key do record', () => {
    // Admitted calls: each read succeeds and answers; refusals are asserted by their exact code, in their own cases.
    for (const d of READ_QUERIES) {
      it(`${d.name}: admitted for a plain key, no row; the host key's call on the same query (its own key filter) records one`, async () => {
        const plainAnswer = await d.call(keyCtx(plainKey), { appKey: plainKey.id });
        d.plainAnswer(plainAnswer);
        expect(await uses(plainKey.id)).toEqual([]);
        await d.call(keyCtx(hostKey));
        expect((await uses(hostKey.id)).length, 'control: the same door records for a host key').toBe(1);
      });
    }
    for (const name of ['usageEvents', 'usageEventsPage'] as const) {
      it(`${name}: a plain key filtering another key is refused APP_KEY_NOT_FOUND and records nothing`, async () => {
        const door = READ_QUERIES.find((x) => x.name === name)!;
        await expect(door.call(keyCtx(plainKey), { appKey: otherKey.id })).rejects.toMatchObject({ extensions: { code: 'APP_KEY_NOT_FOUND' } });
        expect(await uses(plainKey.id)).toEqual([]);
      });
    }
  });

  it('a key whose host:operate was revoked is still a host key for the record (cor:agt:070:07)', async () => {
    await M.revokeAppKeyScope({}, { id: hostKey.id, scope: 'host:operate' }, { db, userId: manager.id, roles: ['READER'] } as Context);
    await Q.sessions({}, {}, keyCtx(hostKey));
    expect((await uses(hostKey.id)).map((r) => [r.action, r.hostId])).toEqual([['read', 'orca1']]);
  });

  it('usageEventsPage records the rows returned (1), while the answer carries the total (2)', async () => {
    const page = (await Q.usageEventsPage({}, { appKey: hostKey.id, limit: 1 }, keyCtx(hostKey))) as { items: unknown[]; total: number };
    expect([page.items.length, page.total]).toEqual([1, 2]);
    expect(await shape(hostKey.id)).toEqual([['read', 1, null]]);
  });

  it('session(id) of another App answers null (the door conceals it) and records count 0', async () => {
    const other = await db.app.create({ data: { organizationId: org.id, name: 'Other', urn: `${org.urn}:other` }, select: { id: true } });
    const foreign = generateId();
    await db.session.create({ data: { id: foreign, type: 'DEVELOPER', appId: other.id } });
    expect(await Q.session({}, { id: foreign }, keyCtx(hostKey))).toBeNull();
    expect(await shape(hostKey.id)).toEqual([['read', 0, null]]);
  });

  describe('failure policy (recordedKeyCall): a call that fails unexpectedly is a use too; a failed record never changes the answer', () => {
    const FAILING: Array<[string, (e: Error) => void, (c: Context) => Promise<unknown>]> = [
      ['usageEvents', (e) => void vi.spyOn(db.usageEvent, 'findMany').mockRejectedValueOnce(e), (c) => Q.usageEvents({}, {}, c)],
      ['usageEventsPage', (e) => void vi.spyOn(db, '$transaction').mockRejectedValueOnce(e), (c) => Q.usageEventsPage({}, {}, c)],
      ['sessions', (e) => void vi.spyOn(db.session, 'findMany').mockRejectedValueOnce(e), (c) => Q.sessions({}, {}, c)],
      ['sessionsPage', (e) => void vi.spyOn(db, '$transaction').mockRejectedValueOnce(e), (c) => Q.sessionsPage({}, {}, c)],
      ['session', (e) => void vi.spyOn(db.session, 'findFirst').mockRejectedValueOnce(e), (c) => Q.session({}, { id: sessionId }, c)],
    ];
    for (const [name, arm, call] of FAILING) {
      it(`${name}: a plain database error is rethrown unchanged and recorded as INTERNAL_SERVER_ERROR`, async () => {
        const failure = new Error('db down');
        arm(failure);
        await expect(call(keyCtx(hostKey))).rejects.toBe(failure);
        expect(await shape(hostKey.id)).toEqual([['read', null, 'INTERNAL_SERVER_ERROR']]);
      });
    }

    it('a record that fails during a real refusal is logged and the refusal itself still reaches the caller', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(db.hostKeyUse, 'create').mockRejectedValueOnce(new Error('record failed'));
      await expect(Q.usageEvents({}, { appKey: otherKey.id }, keyCtx(hostKey))).rejects.toMatchObject({ extensions: { code: 'APP_KEY_NOT_FOUND' } });
      expect(await uses(hostKey.id)).toEqual([]);
      expect(log).toHaveBeenCalled();
    });

    it('a record that fails is logged and the call still answers (no row, no throw)', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      vi.spyOn(db.hostKeyUse, 'create').mockRejectedValueOnce(new Error('record failed'));
      const answer = (await Q.usageEvents({}, { appKey: hostKey.id }, keyCtx(hostKey))) as unknown[];
      expect(answer).toHaveLength(2);
      expect(await uses(hostKey.id)).toEqual([]);
      expect(log).toHaveBeenCalled();
    });
  });

  it('a person (no App key) records nothing', async () => {
    await Q.usageEvents({}, {}, { db, userId: manager.id, roles: ['READER'] } as Context);
    await Q.sessions({}, {}, { db, userId: manager.id, roles: ['READER'] } as Context);
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
