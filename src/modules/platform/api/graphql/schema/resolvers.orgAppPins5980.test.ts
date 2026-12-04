/**
 * #5980 (follow-up of #5761; cor:dmo:050:02, :12): three guards of the organization's-App member arm that no pin held.
 * Each describe names the mutant that survived on #5952.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb, createDbAppAgent, createDbAppMember } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { requireAppRead } from '../../../../core/api/graphql/schema/resolvers.helpers.js';

const Q = resolvers.Query as any;
const Agent = (resolvers as any).Agent;
const as = (userId: string, over: Partial<Context> = {}): Context => ({ db, userId, roles: ['READER'], ...over }) as Context;
const user = (handle: string) => db.user.create({ data: { id: generateId(), name: handle, handle, roles: ['READER'] as never } });
const org = async (prefix: string) => {
  const urn = `${prefix}-${generateId().slice(-6)}`;
  return db.organization.create({ data: { id: generateId(), name: prefix, urn } });
};

let app: { id: string; organizationId: string | null; ownerUserId: string | null; deletedAt: Date | null };
let cook: { id: string }, boss: { id: string }, admin: { id: string };
let agentId: string;
let otherOrgId: string;

beforeEach(async () => {
  await cleanDb(db);
  [cook, boss, admin] = await Promise.all(['p5980cook', 'p5980boss', 'p5980admin'].map(user));
  const home = await org('p5980org');
  await db.orgMember.create({ data: { organizationId: home.id, userId: admin.id, role: 'ADMIN' } as never });
  app = await db.app.create({ data: { id: generateId(), name: 'p5980app', urn: `${home.urn}:p5980app`, organizationId: home.id } });
  await createDbAppMember(db, app.id, cook.id, 'cook');
  await createDbAppMember(db, app.id, boss.id, 'owner');
  agentId = (await db.agent.create({ data: { id: generateId(), name: 'P5980Ag', urn: `${home.urn}:p5980ag`, organizationId: home.id, visibility: 'PUBLIC' } })).id;
  await createDbAppAgent(db, app.id, agentId);
  // The outside owner-role member's OWN organization: what an impersonated session is scoped to.
  otherOrgId = (await org('p5980other')).id;
  await db.orgMember.create({ data: { organizationId: otherOrgId, userId: boss.id, role: 'READER' } as never });
});

describe('#5980 item 1 (mutant M11): the apps list\'s agent filter does not take the org-App member arm', () => {
  for (const [label, who] of [['plain', () => cook], ['owner-role', () => boss]] as const) {
    it(`${label} outside member: total 0, items []`, async () => {
      // The control: without the filter the member lists the App, so the empty answer below is the filter's.
      expect((await Q.apps({}, {}, as(who().id))).items.map((a: any) => a.id)).toEqual([app.id]);
      const page = await Q.apps({}, { filter: { agentRef: agentId } }, as(who().id));
      expect(page.total).toBe(0);
      expect(page.items).toEqual([]);
    });
  }
  it('the organization\'s ADMIN still finds it by agent', async () => {
    const page = await Q.apps({}, { filter: { agentRef: agentId } }, as(admin.id));
    expect(page.items.map((a: any) => a.id)).toEqual([app.id]);
  });
});

/** The real client with `orgMember` reads failing: a fault in the organization arm, not a denial. */
const faultingOrgArm = (fault: Error) => new Proxy(db, {
  get(target, key) {
    if (key !== 'orgMember') return Reflect.get(target, key);
    const failing = async () => { throw fault; };
    return { findFirst: failing, findUnique: failing, findMany: failing };
  },
}) as typeof db;

describe('#5980 item 2 (mutant M1/G4): requireAppRead falls through to the member arm on a denial only', () => {
  it('a fault in the organization arm propagates for a member who the member arm would admit', async () => {
    await expect(requireAppRead(as(cook.id), app)).resolves.toMatchObject({ via: 'member' }); // the member arm admits them
    const fault = new Error('p5980: connection lost');
    await expect(requireAppRead(as(cook.id, { db: faultingOrgArm(fault) }), app)).rejects.toBe(fault);
  });
});

/** The real client, recording the `where` of every `app.findMany`. */
function recordingAppWheres() {
  const wheres: any[] = [];
  const client = new Proxy(db, {
    get(target, key) {
      if (key !== 'app') return Reflect.get(target, key);
      return { findMany: (args: any) => { wheres.push(args.where); return db.app.findMany(args); } };
    },
  }) as typeof db;
  return { client, wheres };
}

describe('#5980 item 3 (mutant M12): the install lists\' prefilter drops the owner-member arm under impersonation', () => {
  for (const field of ['apps', 'appAgents'] as const) {
    it(`Agent.${field}: the where clause holds the organization scope only`, async () => {
      // The control: unimpersonated, the same read carries the member arm.
      const plain = recordingAppWheres();
      await Agent[field]({ id: agentId }, {}, as(boss.id, { db: plain.client }));
      expect(plain.wheres[0].OR.filter((c: any) => c.ownerUserId === null && c.members)).toHaveLength(1);
      const imp = recordingAppWheres();
      await Agent[field]({ id: agentId }, {}, as(boss.id, { db: imp.client, impersonation: { orgId: otherOrgId } as never }));
      expect(imp.wheres[0].OR).toEqual([{ organizationId: { in: [otherOrgId] } }]);
    });
  }
});

describe('#5980 item 4, the fifth site (#5965\'s list admission record): its role read needs a live organization', () => {
  it('the apps list\'s one member-role read carries the live-organization predicate', async () => {
    const wheres: any[] = [];
    const client = new Proxy(db, {
      get(target, key) {
        if (key !== 'appMember') return Reflect.get(target, key);
        return new Proxy(db.appMember, {
          get(members, op) {
            if (op !== 'findMany') return Reflect.get(members, op);
            return (args: any) => { wheres.push(args.where); return db.appMember.findMany(args); };
          },
        });
      },
    }) as typeof db;
    expect((await Q.apps({}, {}, as(cook.id, { db: client }))).items.map((a: any) => a.id)).toEqual([app.id]);
    expect(wheres.filter((w) => w.appId?.in).map((w) => w.app)).toEqual([
      { deletedAt: null, ownerUserId: null, organizationId: { not: null }, organization: { deletedAt: null } },
    ]);
  });
});
