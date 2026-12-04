/**
 * #5988 (cor:agt:070:07; the `HostKeyUse.count` SDL description, #5810): a host key's read records the rows its answer
 * carried, counted by the DOOR that knows the answer's shape, never inferred from a fixed list of property names.
 *
 * On main `useCountOf` looked for an array under one of nine names (`items`, `rows`, `events`, ...) and counted any
 * other object as one row, so:
 *   - `agentTaskExternalIdChanges` (a page of `changes`), `teamAvailability` (`workers` and `families`) and
 *     `accountUsageAccounts` (`accounts`) recorded 1 whatever they returned;
 *   - an object holding two recognised arrays was counted by whichever name came first.
 * Each pin below is a populated answer whose recorded count must equal the rows the answer carries.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { APP_KEY_PREFIX, hashAppKey } from '../../../../auth/middleware/auth.js';
import { joinHostForKey } from '../../../test/agentTeamHost.js';
import { WORKER_SIGNATURE_DEFAULTS } from '../../../../platform/lib/workerSignature.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { countListOrOne, recordedKeyCall } from '../../../lib/hostOperations/hostKey.js';
import { recordedKeyRead } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

// No read below waits on the instance-wide xmin horizon (#5165), which another session's open transaction on a shared
// cluster can hold past any budget (the merge train's 1-in-20 failure, team chat #172263). The forward feeds serve only
// rows whose tx_id is below the snapshot xmin, so the change-feed fixture stamps its own rows tx_id 0 (the historic
// sealed value the feed already orders, #4098), and the events page is read newest first, which has no horizon gate.

const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;

let org: { id: string; urn: string };
let app: { id: string; urn: string };
let manager: { id: string };
let hostKey: { id: string };

async function mkKey(appId: string, label: string) {
  const raw = `${APP_KEY_PREFIX}${randomBytes(32).toString('hex')}`;
  return db.appKey.create({ data: { id: generateId(), appId, keyHash: hashAppKey(raw), keyPreview: raw.slice(-4), label }, select: { id: true } });
}
const keyCtx = (): Context => ({ db, appId: app.id, appKeyId: hostKey.id, organizationId: org.id, roles: [] }) as Context;
const managerCtx = (): Context => ({ db, userId: manager.id, roles: ['READER'] }) as Context;
const recorded = async () =>
  (await db.hostKeyUse.findMany({ where: { appKeyId: hostKey.id }, orderBy: { usedAt: 'asc' } })).map((r) => [r.action, r.count, r.refusedCode]);

beforeEach(async () => {
  await cleanDb(db);
  const n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Counts', urn: `counts5988-${n}.example` }, select: { id: true, urn: true } });
  manager = await db.user.create({ data: { githubId: 59 * 1_000_000 + n, githubUsername: `c5988-mgr-${n}`, roles: ['READER'] }, select: { id: true } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: manager.id, role: 'ADMIN' } });
  app = await db.app.create({ data: { organizationId: org.id, name: 'Team', urn: `${org.urn}:team` }, select: { id: true, urn: true } });
  hostKey = await mkKey(app.id, 'orca1');
  await joinHostForKey(db, hostKey.id, 'orca1');
  await M.grantAppKeyScope({}, { id: hostKey.id, scope: 'host:operate', hostId: 'orca1' }, managerCtx());
  await db.hostKeyUse.deleteMany({});
});

describe('#5988 a populated page under a name the old list did not know records its rows, not 1', () => {
  it('agentTaskExternalIdChanges records the number of changes it served', async () => {
    for (const x of ['EXT-1', 'EXT-2', 'EXT-3']) {
      const t = await M.createAgentTask({}, { input: { appRef: app.id, title: x, externalId: x, closeSessionWhenDone: false } }, managerCtx());
      await db.$executeRaw`
        INSERT INTO agent_team_events (id, app_id, type, task_id, payload, created_at, tx_id)
        VALUES (${generateId()}, ${app.id}, 'task.cancelled', ${t.id}, ${JSON.stringify({ type: 'task.cancelled' })}::jsonb, now() AT TIME ZONE 'UTC', '0'::xid8)`;
    }
    await db.hostKeyUse.deleteMany({});
    const page = await Q.agentTaskExternalIdChanges({}, { appRef: app.id }, keyCtx());
    expect(page.changes).toHaveLength(3);
    expect(await recorded()).toEqual([['read', 3, null]]);
  });

  it('agentTaskExternalIdChanges with nothing to serve is a use of count 0', async () => {
    const page = await Q.agentTaskExternalIdChanges({}, { appRef: app.id }, keyCtx());
    expect(page.changes).toHaveLength(0);
    expect(await recorded()).toEqual([['read', 0, null]]);
  });

  it('teamAvailability records its worker records and family records together', async () => {
    const agent = await M.createAgent({}, { orgRef: org.id, name: 'Team Agent' }, managerCtx());
    for (const name of ['Ada', 'Bea']) {
      const w = await db.worker.create({ data: { ...WORKER_SIGNATURE_DEFAULTS, appId: app.id, agentId: agent.id, name, slug: name.toLowerCase(), heldByUserId: manager.id }, select: { id: true } });
      await db.workerAvailability.create({ data: { workerId: w.id, state: 'unavailable', reason: 'out-of-tokens', setAt: new Date(), setBy: 'worker' } });
    }
    for (const family of ['claude', 'codex', 'glm']) {
      await db.modelFamilyAvailability.create({ data: { appId: app.id, family, state: 'unavailable', reason: 'other', setAt: new Date() } });
    }
    await db.hostKeyUse.deleteMany({});
    const out = await Q.teamAvailability({}, { appRef: app.id }, keyCtx());
    expect([out.workers.length, out.families.length]).toEqual([2, 3]);
    expect(await recorded()).toEqual([['read', 5, null]]);
  });
});

describe('#5988 the recorder counts what the door tells it, never by a property name', () => {
  // No GraphQL answer type holds two lists under the old names (an SDL scan at this head found none of 563 types), so no
  // door on main shows the two-array miscount; what made it possible was that a door could omit its counter and have
  // the recorder guess. These pins are that seam, and the type-level ones fail `tsc` on main, where omission compiled.
  it('an answer holding two arrays the old list knew (items, rows) records the door\'s own count', async () => {
    const answer = { items: [1], rows: [1, 2, 3, 4] };
    await recordedKeyCall(db, { appKeyId: hostKey.id, appId: app.id }, 'read', async () => answer, (a) => a.rows.length);
    expect(await recorded()).toEqual([['read', 4, null]]);
  });

  it('the list-or-one counter never looks inside an object: two known arrays, or one, are one object', () => {
    expect(countListOrOne({ items: [1], rows: [1, 2, 3, 4] })).toBe(1);
    expect(countListOrOne({ rows: [1, 2, 3, 4] })).toBe(1);
    expect([countListOrOne([1, 2, 3]), countListOrOne(null), countListOrOne(undefined)]).toEqual([3, 0, 0]);
  });

  it('a door cannot omit its counter (type-level: on main both calls compiled and the recorder inferred)', () => {
    const typeOnly = (): void => {
      // @ts-expect-error #5988: recordedKeyCall takes the door's counter; there is no inferring default
      void recordedKeyCall(db, { appKeyId: hostKey.id, appId: app.id }, 'read', async () => ({ items: [1], rows: [1, 2] }));
      // @ts-expect-error #5988: recordedKeyRead takes the door's counter; there is no inferring default
      void recordedKeyRead(async () => ({ items: [1], rows: [1, 2] }));
    };
    expect(typeof typeOnly).toBe('function');
  });
});

/**
 * Every door that passes its own counter, on an App with nothing to serve: the answer is an envelope holding an empty
 * list, so the recorded count is 0. A door that lost its counter would count the envelope as one object (1), so each
 * row here kills that mutant for its door.
 */
const EMPTY_PAGE_DOORS: { name: string; rows: (out: any) => unknown[]; call: (c: Context) => Promise<any> }[] = [
  { name: 'agentTasksPage', rows: (o) => o.items, call: (c) => Q.agentTasksPage({}, { appRef: app.id }, c) },
  { name: 'agentTeamEventsPage', rows: (o) => o.events, call: (c) => Q.agentTeamEventsPage({}, { appRef: app.id, types: ['no.such-type'] }, c) },
  { name: 'agentTaskExternalIdChanges', rows: (o) => o.changes, call: (c) => Q.agentTaskExternalIdChanges({}, { appRef: app.id }, c) },
  { name: 'teamAvailability', rows: (o) => [...o.workers, ...o.families], call: (c) => Q.teamAvailability({}, { appRef: app.id }, c) },
  { name: 'accountUsageAccounts', rows: (o) => o.accounts, call: (c) => Q.accountUsageAccounts({}, { appRef: app.id }, c) },
  { name: 'reviewQualityReport', rows: (o) => o.rows, call: (c) => Q.reviewQualityReport({}, { appRef: app.id, month: '2026-11' }, c) },
  { name: 'grants', rows: (o) => o.items, call: (c) => Q.grants({}, {}, c) },
  { name: 'myGrants', rows: (o) => o.items, call: (c) => Q.myGrants({}, {}, c) },
  { name: 'globalSearch', rows: (o) => o.hits, call: (c) => Q.globalSearch({}, { query: 'nothing-here', entityTypes: ['agentTask'], orgRef: org.id }, c) },
];

describe('#5988 a page door with nothing to serve records 0, not 1 for its envelope', () => {
  for (const d of EMPTY_PAGE_DOORS) {
    it(d.name, async () => {
      const out = await d.call(keyCtx());
      expect(d.rows(out)).toHaveLength(0);
      expect(await recorded()).toEqual([['read', 0, null]]);
    });
  }
});

describe('#5988 populated task pages record the rows on the page', () => {
  beforeEach(async () => {
    for (const title of ['one', 'two', 'three']) {
      await M.createAgentTask({}, { input: { appRef: app.id, title, closeSessionWhenDone: false } }, managerCtx());
    }
    await db.hostKeyUse.deleteMany({});
  });
  it('agentTasksPage records the items on the page, not the total', async () => {
    const page = await Q.agentTasksPage({}, { appRef: app.id, limit: 2 }, keyCtx());
    expect([page.items.length, page.total]).toEqual([2, 3]);
    expect(await recorded()).toEqual([['read', 2, null]]);
  });
  it('agentTeamEventsPage records the events on the page', async () => {
    const page = await Q.agentTeamEventsPage({}, { appRef: app.id, limit: 2, newestFirst: true }, keyCtx());
    expect(page.events).toHaveLength(2);
    expect(await recorded()).toEqual([['read', 2, null]]);
  });
});
