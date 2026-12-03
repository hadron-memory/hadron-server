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
import { beforeEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { resolvers, type Context } from './resolvers.js';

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

type Door = { name: string; call: (c: Context, extra?: Record<string, unknown>) => Promise<unknown>; admittedCount: number };
const DOORS: Door[] = [
  { name: 'usageEvents', admittedCount: 2, call: (c, e) => Q.usageEvents({}, { appKey: hostKey.id, ...e }, c) },
  { name: 'usageEventsPage', admittedCount: 2, call: (c, e) => Q.usageEventsPage({}, { appKey: hostKey.id, limit: 1, ...e }, c) },
  { name: 'sessions', admittedCount: 1, call: (c) => Q.sessions({}, {}, c) },
  { name: 'sessionsPage', admittedCount: 1, call: (c) => Q.sessionsPage({}, {}, c) },
  { name: 'session', admittedCount: 1, call: (c) => Q.session({}, { id: sessionId }, c) },
];

describe('#5816 a host key on the usage and session reads leaves exactly one HostKeyUse (cor:agt:070:07)', () => {
  for (const d of DOORS) {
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
    const door = DOORS.find((x) => x.name === name)!;
    it(`${name}: another key's filter is refused APP_KEY_NOT_FOUND and records that code; an unknown key records the same`, async () => {
      await expect(door.call(keyCtx(hostKey), { appKey: otherKey.id })).rejects.toMatchObject({ extensions: { code: 'APP_KEY_NOT_FOUND' } });
      await expect(door.call(keyCtx(hostKey), { appKey: generateId() })).rejects.toMatchObject({ extensions: { code: 'APP_KEY_NOT_FOUND' } });
      expect(await shape(hostKey.id)).toEqual([['read', null, 'APP_KEY_NOT_FOUND'], ['read', null, 'APP_KEY_NOT_FOUND']]);
    });

    it(`${name}: a malformed window is refused BAD_USER_INPUT and the refusal is a use too`, async () => {
      await expect(door.call(keyCtx(hostKey), { since: 'yesterday' })).rejects.toMatchObject({ extensions: { code: 'BAD_USER_INPUT' } });
      expect(await shape(hostKey.id)).toEqual([['read', null, 'BAD_USER_INPUT']]);
    });

    it(`${name}: a refusal inside a transaction that later rolls back still leaves its record`, async () => {
      await expect(
        db.$transaction(async () => {
          await door.call(keyCtx(hostKey), { appKey: otherKey.id }).catch(() => undefined);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      expect(await shape(hostKey.id)).toEqual([['read', null, 'APP_KEY_NOT_FOUND']]);
    });
  }

  it('a key that never held host:operate records nothing on any door (not a host key)', async () => {
    for (const d of DOORS) await d.call(keyCtx(plainKey)).catch(() => undefined);
    await Q.usageEvents({}, { appKey: otherKey.id }, keyCtx(plainKey)).catch(() => undefined);
    expect(await uses(plainKey.id)).toEqual([]);
  });

  it('a person (no App key) records nothing', async () => {
    await Q.usageEvents({}, {}, { db, userId: manager.id, roles: ['READER'] } as Context);
    await Q.sessions({}, {}, { db, userId: manager.id, roles: ['READER'] } as Context);
    expect(await db.hostKeyUse.count()).toBe(0);
  });
});
