/**
 * #5423 item 3 (efficiency, no behaviour change): `filterReadableMemoryIds` judges the two pure-key arms of the row gate (the
 * #5321 grant reach, which replaced #5185's link reach, and #5398's own-App memory) ONCE for the batch and hands the sets to
 * `canReadMemoryRow`, instead of each row asking for itself. Two pins:
 *  1. identity: for every principal shape and every row shape in play, the batch admits and refuses exactly the rows the point
 *     gate `canReadMemory` (which never receives a batch set) does, with and without `opts.access`;
 *  2. cost: the work the arms do on the batch does not grow with the number of own-shaped or granted rows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import '../../../composition/api/graphql/schema/resolvers.js'; // registers the own-right reader the grant arm judges the giver with
import { cleanDb, createDbOrgAndGraph } from '../../../shared/test/helpers.js';
import { generateId } from '../../../shared/lib/id.js';
import { canReadMemory, filterReadableMemoryIds, getMemoryAccess } from './access-control.js';
import { upsertPlatformActions } from '../../platform/lib/grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../platform/lib/grants/grantFixtures3668.js';
import type { AuthContext } from '../../auth/middleware/auth.js';

vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));

let org: { id: string; urn: string };
let otherOrg: { id: string; urn: string };
let user: string;
let app: { id: string; urn: string };
let otherApp: { id: string; urn: string };
let keyId: string;

const keyAuth = (extra: Partial<AuthContext> = {}): AuthContext =>
  ({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}`, ...extra } as AuthContext);
const runAuth = (): AuthContext => ({ appId: app.id, roles: [], clientId: 'run:r5423' } as AuthContext);

async function memory(data: Record<string, unknown>) {
  return db.memory.create({
    data: { id: generateId(), name: 'm', urn: `${org.urn}:m-${generateId().slice(-8)}`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: org.id, ...data } as never,
  });
}
/** A knowledge memory the issuer manages and nobody else reads: in an organization the user alone belongs to, as OWNER. */
async function managedMemory() {
  const own = await db.organization.create({ data: { id: generateId(), name: `u-${generateId().slice(-8)}`, urn: `u-${generateId().slice(-8)}` } });
  await db.orgMember.create({ data: { organizationId: own.id, userId: user, role: 'OWNER' } });
  return memory({ urn: `${own.urn}:kb`, organizationId: own.id });
}
async function grant(memoryId: string) {
  return insertGrantUnguarded({ appId: app.id, userId: user } as World, {
    user_id: null, grantee_app_id: app.id, issuer_user_id: user, action: 'memory.read', action_values: { memory: memoryId },
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: user,
  } as never);
}

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  org = (await createDbOrgAndGraph(db, { orgName: 'batch5423', graphName: 'base' })).org;
  otherOrg = (await createDbOrgAndGraph(db, { orgName: 'batch5423b', graphName: 'base' })).org;
  user = (await db.user.create({ data: { id: generateId(), handle: `u-${generateId().slice(-6)}`, roles: [] } as never })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: user, role: 'ADMIN' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
  otherApp = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } as never });
  await db.appMember.create({ data: { appId: app.id, userId: user, role: 'member' } });
  keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
});

/** Every shape the two arms and the rows after them tell apart. */
async function rows() {
  const own = [await memory({ class: 'app', appId: app.id, visibility: null }), await memory({ class: 'app', appId: app.id, visibility: null })];
  const granted = [await managedMemory(), await managedMemory()];
  for (const g of granted) await grant(g.id);
  const refused = {
    otherAppOwn: await memory({ class: 'app', appId: otherApp.id, visibility: null }),
    anonymous: await memory({ class: 'app', appId: app.id, visibility: null, userMemoryOfAgentId: (await db.agent.create({ data: { id: generateId(), name: 'A', urn: `${org.urn}:a-${generateId().slice(-5)}`, organizationId: org.id } })).id }),
    foreignTenant: await memory({ class: 'app', appId: app.id, visibility: null, organizationId: otherOrg.id, urn: `${otherOrg.urn}:f-${generateId().slice(-5)}` }),
    deleted: await memory({ class: 'app', appId: app.id, visibility: null, deletedAt: new Date() }),
    ungrantedKnowledge: await memory({ name: 'ungranted' }),
  };
  return { own, granted, refused, all: [...own, ...granted, ...Object.values(refused)].map((m) => m.id) };
}

describe('#5423 item 3: the batch admits and refuses exactly what the point gate does', () => {
  it.each([
    ['a pure key without grant:read', () => keyAuth()],
    ['a userless run', () => runAuth()],
    ['a session-bound key', () => keyAuth({ sessionId: generateId() })],
    ['a user with the App selected', () => ({ userId: user, appId: app.id, roles: [], clientId: `user:${user}` } as AuthContext)],
  ] as const)('%s: same rows with no opts.access, with opts.access, and per row', async (_n, auth) => {
    const r = await rows();
    const a = auth();
    const perRow = new Set<string>();
    for (const id of r.all) if (await canReadMemory(db as never, a, id)) perRow.add(id);
    const batch = await filterReadableMemoryIds(db as never, a, r.all);
    const withAccess = await filterReadableMemoryIds(db as never, a, r.all, { access: await getMemoryAccess(db as never, a) });
    expect([...batch].sort()).toEqual([...perRow].sort());
    expect([...withAccess].sort()).toEqual([...perRow].sort());
  }, 60_000);

  it('a key holding grant:read (the shape the arm\'s comment names): same rows per row, in a batch, and with opts.access; it reads the granted rows too', async () => {
    const r = await rows();
    await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, $3, $4)`, generateId(), keyId, 'grant:read', user);
    const a = keyAuth();
    const perRow = new Set<string>();
    for (const id of r.all) if (await canReadMemory(db as never, a, id)) perRow.add(id);
    const batch = await filterReadableMemoryIds(db as never, a, r.all);
    const withAccess = await filterReadableMemoryIds(db as never, a, r.all, { access: await getMemoryAccess(db as never, a) });
    expect([...batch].sort()).toEqual([...perRow].sort());
    expect([...withAccess].sort()).toEqual([...perRow].sort());
    expect([...batch].sort()).toEqual([...r.granted.map((m) => m.id), ...r.own.map((m) => m.id)].sort()); // non-vacuous
  }, 60_000);

  it('the pins are not vacuous: the run reads the granted and own rows, and refuses every other', async () => {
    const r = await rows();
    const run = await filterReadableMemoryIds(db as never, runAuth(), r.all);
    expect([...run].sort()).toEqual([...r.granted.map((m) => m.id), ...r.own.map((m) => m.id)].sort());
    const key = await filterReadableMemoryIds(db as never, keyAuth(), r.all);
    expect([...key].sort()).toEqual(r.own.map((m) => m.id).sort()); // no grant:read scope: the grants do not reach a key
  }, 60_000);
});

describe('#5423 item 3: a user-owned App (SEC10 Riana P3: the own-set is NOT redundant there)', () => {
  // For a user-owned App's own app-class memory the batch's own-set is the only thing that admits the row: the user-owned
  // branch of the row gate refuses before the access-map arm, so an empty own-set would drop the row from the batch while the
  // point gate still admits it. Org Apps hide that, because the access map admits their own memory later.
  it('a key of a user-owned App: the batch admits its own memory and refuses the rest, as the point gate does, with and without opts.access', async () => {
    const owner = user;
    const userApp = await db.app.create({ data: { id: generateId(), ownerUserId: owner, name: 'UserApp', urn: `u5423-${generateId().slice(-6)}:app` } as never });
    await db.appMember.create({ data: { appId: userApp.id, userId: owner, role: 'owner' } });
    const mine = await db.memory.create({ data: { id: generateId(), name: 'm', urn: `u5423-${generateId().slice(-6)}:own`, class: 'app', appId: userApp.id, visibility: null, ownerUserId: owner } as never });
    // two own rows (local seat, Belinda F1): a set truncated to its first id still holds one, so one row cannot tell a complete own-set from an under-reporting one
    const mine2 = await db.memory.create({ data: { id: generateId(), name: 'm2', urn: `u5423-${generateId().slice(-6)}:own2`, class: 'app', appId: userApp.id, visibility: null, ownerUserId: owner } as never });
    const strangers = await db.memory.create({ data: { id: generateId(), name: 's', urn: `u5423-${generateId().slice(-6)}:other`, class: 'app', appId: userApp.id, visibility: null, ownerUserId: (await db.user.create({ data: { id: generateId(), handle: `x-${generateId().slice(-6)}`, roles: [] } as never })).id } as never });
    const gone = await db.memory.create({ data: { id: generateId(), name: 'g', urn: `u5423-${generateId().slice(-6)}:gone`, class: 'app', appId: userApp.id, visibility: null, ownerUserId: owner, deletedAt: new Date() } as never });
    const ids = [mine.id, mine2.id, strangers.id, gone.id];
    const key = { appId: userApp.id, roles: [], clientId: `app:${userApp.id}` } as AuthContext;
    const perRow = new Set<string>();
    for (const id of ids) if (await canReadMemory(db as never, key, id)) perRow.add(id);
    expect([...perRow].sort()).toEqual([mine.id, mine2.id].sort()); // non-vacuous: the point gate admits exactly the own rows
    expect([...(await filterReadableMemoryIds(db as never, key, ids))].sort()).toEqual([mine.id, mine2.id].sort());
    expect([...(await filterReadableMemoryIds(db as never, key, ids, { access: await getMemoryAccess(db as never, key) }))].sort()).toEqual([mine.id, mine2.id].sort());
  }, 60_000);
});

describe('#5423 item 3: the arms are judged once per batch', () => {
  /** How many times the batch reaches for the App row and for grants, counted at the client. */
  async function cost(ids: string[], auth: AuthContext = runAuth()) {
    const counts: Record<string, number> = {};
    const bump = (k: string) => { counts[k] = (counts[k] ?? 0) + 1; };
    const counted = new Proxy(db, {
      get(target, key, receiver) {
        const v = Reflect.get(target, key, receiver);
        if (key === 'app' || key === 'grant') {
          return new Proxy(v as object, { get: (t, m, rc) => { bump(`${String(key)}.${String(m)}`); return Reflect.get(t, m, rc); } });
        }
        if (key === '$queryRaw' || key === '$queryRawUnsafe') bump(String(key));
        return v;
      },
    });
    await filterReadableMemoryIds(counted as never, auth, ids);
    return counts;
  }

  it('the App row and the grant reach are read the same number of times for 2 own rows as for 8', async () => {
    const small = await rows();
    const few = await cost(small.all);
    for (let i = 0; i < 6; i++) { small.all.push((await memory({ class: 'app', appId: app.id, visibility: null })).id); const g = await managedMemory(); await grant(g.id); small.all.push(g.id); }
    const many = await cost(small.all);
    // not vacuous (blind seat, Gloria P2): the arms do reach for the App row and for grants, so equal counts mean equal work
    expect(Object.keys(few).length).toBeGreaterThan(0);
    expect(few['app.findFirst']).toBeGreaterThanOrEqual(1); // the grant arm's live-App read
    expect(few['$queryRaw']).toBeGreaterThanOrEqual(1); // the grant rows
    expect(many).toEqual(few);
  }, 60_000);

  it('a pure key: the own arm reads the App row once for 2 own rows and once for 8 (the run above never takes that arm)', async () => {
    const small = await rows();
    const few = await cost(small.all, keyAuth());
    expect(few['app.findUnique']).toBeGreaterThanOrEqual(1); // not vacuous: ownAppMemoryIds reads the App
    for (let i = 0; i < 6; i++) small.all.push((await memory({ class: 'app', appId: app.id, visibility: null })).id);
    expect(await cost(small.all, keyAuth())).toEqual(few);
  }, 60_000);
});
