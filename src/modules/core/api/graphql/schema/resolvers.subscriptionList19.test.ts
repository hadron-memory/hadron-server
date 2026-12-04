/**
 * Query.memories lists a subscribed memory through the same subscription branch the shared read gate uses
 * (subscribedMemoryWhere, src/lib/auth/memorySubscriptionAccess.ts). Synthetic fixtures only.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { canReadMemoryRecord, getAccessibleMemoryIds } from './resolvers.helpers.js';
import { getOrgReadableMemoryIds } from '../../../lib/auth/orgReadableMemory.js';

let ownerOrgId: string;
let subOrgId: string;
let otherOrgId: string;
let userId: string;
let rows: Record<string, Awaited<ReturnType<typeof db.memory.create>>>;

const ctx = (extra: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...extra });

async function list(c: Context) {
  return (resolvers.Query as any).memories({}, { limit: 100 }, c, {}) as Promise<{ total: number; items: Array<{ id: string }> }>;
}
const subscribe = (memoryId: string, organizationId = subOrgId, deletedAt: Date | null = null) =>
  db.memorySubscription.create({ data: { memoryId, organizationId, role: 'READER', deletedAt } as any });

beforeEach(async () => {
  await cleanDb(db);
  ownerOrgId = (await db.organization.create({ data: { name: 'Owner', urn: 'sub19-owner.test' } })).id;
  subOrgId = (await db.organization.create({ data: { name: 'Subscriber', urn: 'sub19-sub.test' } })).id;
  otherOrgId = (await db.organization.create({ data: { name: 'Other', urn: 'sub19-other.test' } })).id;
  userId = (await db.user.create({ data: { githubId: 190001, handle: 'sub19-user', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: subOrgId, userId, role: 'READER' } });
  const app = await db.app.create({ data: { name: 'Sub19 app', urn: 'sub19-owner.test:app', organizationId: ownerOrgId } });
  const agent = await db.agent.create({ data: { name: 'Sub19 agent', urn: 'sub19-owner.test:agent', organizationId: ownerOrgId } });
  const mk = (name: string, data: Record<string, unknown>) =>
    db.memory.create({ data: { name, urn: `sub19-owner.test:${name}`, organizationId: ownerOrgId, class: 'knowledge', visibility: 'PUBLIC', ...data } as any });
  rows = {
    live: await mk('live', {}),
    liveB: await mk('liveb', {}),
    tombstoned: await mk('tombstoned', { visibility: 'ORGANIZATION' }),
    tombstonedPublic: await mk('tombstonedpublic', {}),
    appScoped: await mk('appscoped', { appId: app.id }),
    holding: await mk('holding', { userMemoryOfAgentId: agent.id }),
    system: await mk('system', { class: 'system', visibility: null, appId: null }),
    own: await db.memory.create({ data: { name: 'own', urn: 'sub19-sub.test:own', organizationId: subOrgId, class: 'knowledge', visibility: 'ORGANIZATION' } }),
  };
  await subscribe(rows.live.id);
  await subscribe(rows.liveB.id);
  await subscribe(rows.tombstoned.id, subOrgId, new Date());
  await subscribe(rows.tombstonedPublic.id, subOrgId, new Date());
  await subscribe(rows.appScoped.id);
  await subscribe(rows.system.id);
  await subscribe(rows.holding.id);
});

describe('hadron-internal#19: Query.memories subscription branch', () => {
  it('lists live subscriptions and own-org rows, nothing else, with count equal to the list', async () => {
    const out = await list(ctx());
    expect(out.items.map(r => r.id).sort()).toEqual([rows.live.id, rows.liveB.id, rows.own.id].sort());
    expect(out.total).toBe(3);
  });

  it('a tombstoned subscription contributes neither a row nor a count', async () => {
    const out = await list(ctx());
    expect(out.items.map(r => r.id)).not.toContain(rows.tombstoned.id);
    expect(out.items.map(r => r.id)).not.toContain(rows.tombstonedPublic.id);
    const countOnly = await (resolvers.Query as any).memories({}, { limit: 0 }, ctx(), {});
    expect(countOnly.total).toBe(3);
    expect(countOnly.items).toEqual([]);
  });

  it('keeps list order and paging stable around the filtered rows', async () => {
    const all = (await list(ctx())).items.map(r => r.id);
    const page = await (resolvers.Query as any).memories({}, { limit: 1, offset: 1 }, ctx(), {});
    expect(page.total).toBe(all.length);
    expect(page.items.map((r: { id: string }) => r.id)).toEqual(all.slice(1, 2));
  });

  it('never lists an app-scoped, per-user-holding or system row through a subscription', async () => {
    const ids = (await list(ctx())).items.map(r => r.id);
    for (const key of ['appScoped', 'holding', 'system']) expect(ids).not.toContain(rows[key].id);
  });

  it('every listed row passes the shared point-read gate for the same principal', async () => {
    const c = ctx();
    for (const item of (await list(c)).items) {
      const row = await db.memory.findUniqueOrThrow({ where: { id: item.id } });
      expect(await canReadMemoryRecord(c, row), row.name).toBe(true);
    }
  });

  it('the subscription branch agrees with the shared read set for live and tombstoned rows', async () => {
    const shared = new Set(await getOrgReadableMemoryIds(db, userId));
    const listed = new Set((await list(ctx())).items.map(r => r.id));
    for (const key of ['live', 'liveB']) {
      expect(listed.has(rows[key].id), key).toBe(true);
      expect(shared.has(rows[key].id), key).toBe(true);
    }
    for (const key of ['tombstoned', 'appScoped', 'system', 'holding']) {
      expect(listed.has(rows[key].id), key).toBe(false);
      expect(shared.has(rows[key].id), key).toBe(false);
    }
    expect((await getAccessibleMemoryIds(ctx()))).not.toContain(rows.tombstoned.id);
  });

  it('a revoked org membership lists nothing through the subscription', async () => {
    await db.orgMember.updateMany({ where: { userId, organizationId: subOrgId }, data: { deletedAt: new Date() } });
    const ids = (await list(ctx())).items.map(r => r.id);
    expect(ids).not.toContain(rows.live.id);
    expect(ids).not.toContain(rows.own.id);
  });

  it('impersonation bounded to another org lists no subscription of the unshared org', async () => {
    await db.orgMember.create({ data: { organizationId: otherOrgId, userId, role: 'READER' } });
    const ids = (await list(ctx({ impersonation: { orgId: otherOrgId } } as any))).items.map(r => r.id);
    expect(ids).not.toContain(rows.live.id);
    expect(ids).not.toContain(rows.tombstoned.id);
  });
});
