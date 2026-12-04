/**
 * #5529 (hrn:node:hadronmemory.com:specs:cor:api:120:03 and :02): on the pure App-key arm of `memories(filter:, orgRef:)` every
 * `MemoryFilter` field and `orgRef` is APPLIED on all three parts (the installed Agents' items, the grant-linked memories, the
 * App's own app-class memories), never ignored and never refused. Filters only narrow, `total` is the exact count of the
 * narrowed list, `sharedWithMe` and `ownedByMe` answer an empty page for a key, an unresolvable or foreign `orgRef` answers an
 * empty page. Inventory (main d160633af1, resolvers.query.memory.ts): memoryClasses and visibility were applied on all parts;
 * `orgRef` was resolved but its `scopedOrgId` never reached the key arm; `sharedWithMe` / `ownedByMe` answer empty through
 * the early returns ahead of the key arm.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import type { Prisma } from '../../../../../generated/prisma/index.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../../lib/grants/grantFixtures3668.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

type Filter = { memoryClasses?: string[]; visibility?: string; sharedWithMe?: boolean; ownedByMe?: boolean };
type Page = { items: Array<{ id: string }>; total: number };
const Q = resolvers.Query as unknown as {
  memories: (p: null, a: { filter?: Filter; orgRef?: string; limit?: number; offset?: number }, c: Context) => Promise<Page>;
};

let org: { id: string; urn: string };
let orgB: { id: string; urn: string };
let alice: string;
let app: { id: string };
let agentId: string;
// Agent-item part (a pure key folds an Agent's PUBLIC knowledge items only, #1376)
let itemPublic: { id: string }; // knowledge, PUBLIC, org A
let itemPublicB: { id: string }; // knowledge, PUBLIC, org B (an Agent item from another org)
// linked part
let linkedOrg: { id: string }; // knowledge, ORGANIZATION, org A
let linkedPublic: { id: string }; // knowledge, PUBLIC, org A
let linkedOrgB: { id: string }; // knowledge, ORGANIZATION, org B
// own part
let own: { id: string }; // app class, visibility null, org A
let ownUnrelated: { id: string }; // another App's app memory: never listed

const keyId = new Map<string, string>();
const keyCtx = (appId: string): Context =>
  ({ db, appId, appKeyId: keyId.get(appId), roles: [], clientId: `app:${appId}` }) as unknown as Context;
const list = async (args: { filter?: Filter; orgRef?: string; limit?: number } = {}) => {
  const page = await Q.memories(null, { limit: 100, ...args }, keyCtx(app.id));
  return { ids: page.items.map((m) => m.id).sort(), total: page.total };
};
const sorted = (...ids: string[]) => [...ids].sort();

async function mem(name: string, o: { org: { id: string; urn: string }; cls?: string; visibility?: 'ORGANIZATION' | 'PUBLIC' | null; appId?: string }) {
  return db.memory.create({
    data: {
      id: generateId(), name, urn: `${o.org.urn}:${name}-${generateId().slice(-6)}`, class: (o.cls ?? 'knowledge') as never,
      visibility: o.visibility === undefined ? (o.cls && o.cls !== 'knowledge' ? null : 'ORGANIZATION') : o.visibility, organizationId: o.org.id, appId: o.appId ?? null,
    } satisfies Prisma.MemoryUncheckedCreateInput,
  });
}
const grantRead = (memoryId: string, issuer: string = alice) => insertGrantUnguarded({ appId: app.id, userId: issuer } as World, {
  user_id: null, grantee_app_id: app.id, issuer_user_id: issuer, action: 'memory.read', action_values: { memory: memoryId },
  activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: issuer,
} as never);

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  keyId.clear();
  org = (await createDbOrgAndGraph(db, { orgName: 'flt5529a', graphName: 'base' })).org;
  orgB = (await createDbOrgAndGraph(db, { orgName: 'flt5529b', graphName: 'base' })).org;
  alice = (await db.user.create({ data: { id: generateId(), githubId: 5_529_001, githubUsername: 'alice', handle: `alice-${generateId().slice(-6)}` } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: alice, role: 'READER' } });
  await db.orgMember.create({ data: { organizationId: orgB.id, userId: alice, role: 'READER' } });
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'OrgApp', urn: `${org.urn}:orgapp` } satisfies Prisma.AppUncheckedCreateInput });
  await db.appMember.create({ data: { appId: app.id, userId: alice, role: 'member' } });
  const agent = await db.agent.create({ data: { id: generateId(), name: 'OrgAgent', urn: `${org.urn}:agent`, organizationId: org.id } satisfies Prisma.AgentUncheckedCreateInput });
  agentId = agent.id;
  await db.appAgent.create({ data: { appId: app.id, agentId } });
  const item = async (m: { id: string }) => db.agentMemoryItem.create({ data: { agentId, memoryId: m.id, role: 'read' } });
  itemPublic = await mem('itempub', { org, visibility: 'PUBLIC' });
  itemPublicB = await mem('itempubb', { org: orgB, visibility: 'PUBLIC' });
  for (const m of [itemPublic, itemPublicB]) await item(m);
  linkedOrg = await mem('linkedorg', { org });
  linkedPublic = await mem('linkedpub', { org, visibility: 'PUBLIC' });
  linkedOrgB = await mem('linkedb', { org: orgB });
  for (const m of [linkedOrg, linkedPublic, linkedOrgB]) await grantRead(m.id);
  own = await mem('own', { org, cls: 'app', visibility: null, appId: app.id });
  const other = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Other', urn: `${org.urn}:other` } satisfies Prisma.AppUncheckedCreateInput });
  ownUnrelated = await mem('ownother', { org, cls: 'app', visibility: null, appId: other.id });
  const k = await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k' } });
  await db.$executeRawUnsafe(
    `INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), k.id, alice);
  keyId.set(app.id, k.id);
});

describe('#5529 baseline: the unfiltered key list (control)', () => {
  it('lists the three parts and nothing of another App', async () => {
    const out = await list();
    expect(out.ids).toEqual(sorted(itemPublic.id, itemPublicB.id, linkedOrg.id, linkedPublic.id, linkedOrgB.id, own.id));
    expect(out.total).toBe(6);
    expect(out.ids).not.toContain(ownUnrelated.id);
  });
});

describe('#5529 orgRef narrows every part of the key arm (red on main)', () => {
  it('orgRef = the App\'s org keeps only that org\'s rows on the item, linked and own parts; total agrees', async () => {
    const out = await list({ orgRef: org.urn });
    expect(out.ids).toEqual(sorted(itemPublic.id, linkedOrg.id, linkedPublic.id, own.id));
    expect(out.total).toBe(4);
    expect(out.ids).not.toContain(itemPublicB.id);
    expect(out.ids).not.toContain(linkedOrgB.id);
  });

  it('orgRef = another org the key is not in answers an empty page, as does an unresolvable ref (no existence oracle)', async () => {
    expect(await list({ orgRef: orgB.urn })).toEqual({ ids: [], total: 0 });
    expect(await list({ orgRef: 'no-such-org-5529' })).toEqual({ ids: [], total: 0 });
  });

  it('orgRef composes by AND with memoryClasses and visibility', async () => {
    const out = await list({ orgRef: org.urn, filter: { visibility: 'PUBLIC' } });
    expect(out.ids).not.toContain(itemPublicB.id);
    expect(out.ids).not.toContain(linkedOrgB.id);
    const cls = await list({ orgRef: org.urn, filter: { memoryClasses: ['app'] } });
    expect(cls).toEqual({ ids: [own.id], total: 1 });
  });
});

describe('#5529 memoryClasses and visibility apply on all three parts, total agrees (controls)', () => {
  it('memoryClasses [app] leaves only the own part', async () => {
    expect(await list({ filter: { memoryClasses: ['app'] } })).toEqual({ ids: [own.id], total: 1 });
  });
  it('memoryClasses [knowledge] drops the own app row', async () => {
    const out = await list({ filter: { memoryClasses: ['knowledge'] } });
    expect(out.ids).not.toContain(own.id);
    expect(out.total).toBe(out.ids.length);
    expect(out.ids).toEqual(sorted(itemPublic.id, itemPublicB.id, linkedOrg.id, linkedPublic.id, linkedOrgB.id));
  });
  it('visibility ORGANIZATION leaves the linked ORGANIZATION rows (items are PUBLIC, own has none)', async () => {
    const out = await list({ filter: { visibility: 'ORGANIZATION' } });
    expect(out.ids).toEqual(sorted(linkedOrg.id, linkedOrgB.id));
    expect(out.total).toBe(2);
  });
  it('limit 0 counts only, with the filter applied', async () => {
    const page = await Q.memories(null, { limit: 0, filter: { memoryClasses: ['app'] } }, keyCtx(app.id));
    expect(page).toEqual({ items: [], total: 1 });
  });
});

describe('#5529 visibility PUBLIC on a key is the marketplace slice (unchanged), still narrowed by orgRef', () => {
  // SDL: visibility PUBLIC selects the public marketplace (appId null, user-owned and per-user rows out), which any caller may
  // read, so it widens no access. The fixtures put every PUBLIC row of the key's reach in that slice; the own app row is
  // never in it.
  it('lists the PUBLIC rows of the three-part list and no other, total agrees; orgRef narrows it to the App\'s org', async () => {
    expect(await list({ filter: { visibility: 'PUBLIC' } })).toEqual({ ids: sorted(itemPublic.id, itemPublicB.id, linkedPublic.id), total: 3 });
    expect(await list({ orgRef: org.urn, filter: { visibility: 'PUBLIC' } })).toEqual({ ids: sorted(itemPublic.id, linkedPublic.id), total: 2 });
  });
});

describe('#5529 the linked part keeps main\'s default system-class hide (blind P2-1, local and QA P2 at d8751946)', () => {
  // A system-class memory reaches the linked part only as a live installed Agent's systemMemoryId, named by a memory.read
  // grant whose issuer reads it in their own right (an org OWNER). Built that way, main hides it from the unfiltered list and
  // lists it under memoryClasses: ['system']; a revert of the hide on that loop goes red here.
  it('is hidden by default, listed under memoryClasses [system], and total agrees', async () => {
    const owner = (await db.user.create({ data: { id: generateId(), githubId: 5_529_002, githubUsername: 'owner', handle: `own-${generateId().slice(-6)}` } })).id;
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner, role: 'OWNER' } });
    const sys = await mem('sysmem', { org, cls: 'system', visibility: null });
    await db.agent.update({ where: { id: agentId }, data: { systemMemoryId: sys.id } });
    await grantRead(sys.id, owner);
    expect((await list()).ids).not.toContain(sys.id);
    expect((await list({ filter: { memoryClasses: ['knowledge'] } })).ids).not.toContain(sys.id);
    expect(await list({ filter: { memoryClasses: ['system'] } })).toEqual({ ids: [sys.id], total: 1 });
  });
});

describe('#5529 sharedWithMe and ownedByMe answer an empty page for a key, on every part', () => {
  it.each([['sharedWithMe'], ['ownedByMe']] as const)('%s: true is {items: [], total: 0}; false changes nothing', async (field) => {
    expect(await list({ filter: { [field]: true } })).toEqual({ ids: [], total: 0 });
    expect(await list({ filter: { [field]: true, memoryClasses: ['app'] } })).toEqual({ ids: [], total: 0 });
    expect((await list({ filter: { [field]: false } })).total).toBe(6);
  });
});

describe('#5529 filters only narrow: nothing outside the unfiltered list ever appears', () => {
  it('every filter combination answers a subset of the unfiltered ids', async () => {
    const all = new Set((await list()).ids);
    const combos: Array<{ filter?: Filter; orgRef?: string }> = [
      { filter: { memoryClasses: ['app', 'knowledge'] } }, { filter: { visibility: 'ORGANIZATION' } }, { filter: { visibility: 'PUBLIC' } },
      { orgRef: org.urn }, { orgRef: org.urn, filter: { memoryClasses: ['knowledge'], visibility: 'ORGANIZATION' } },
    ];
    for (const c of combos) {
      const out = await list(c);
      expect(out.total).toBe(out.ids.length);
      for (const id of out.ids) {
        expect(all.has(id)).toBe(true);
      }
    }
  });
});
