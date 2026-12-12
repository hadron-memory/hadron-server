/**
 * #6153 follow-up (a `nodesUsed` read site the effect-slots mutant run left unpinned, BLIND's note on #6333): `appNodes` and
 * `appNodesPage` announce each node they RETURN through `core`'s effect slot `nodesUsed`, once per list, as a `read`
 * (`finishAppNodes` in core's resolvers.query.node.ts). A row the list leaves out (here: outside `locPrefix`) is not announced.
 * The other three read sites are pinned in core (`core/api/graphql/schema/nodesUsedReadSites6153.test.ts`).
 *
 * A recorder is added to the slot beside the composition's own filler and taken out after each test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { coreNeeds, type NodeUse } from '../../../../core/needs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

const Q = resolvers.Query as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as unknown as Context;
const rowsOf = (r: any): { loc: string }[] => (Array.isArray(r) ? r : r.items);

let seen: Array<{ use: NodeUse; locs: string[] }>;
let putBack: () => void;
let appId: string;
let member: string;

beforeEach(async () => {
  await cleanDb(db);
  putBack = coreNeeds.clearForTests();
  putBack();
  seen = [];
  coreNeeds.provide('nodesUsed', 'fu4-recorder', (_db, use, nodes) => { seen.push({ use, locs: nodes.map((n) => n.loc) }); });
  const sfx = generateId().slice(-8);
  const org = await db.organization.create({ data: { name: 'an6153', urn: `an6153-${sfx}.example` }, select: { id: true, urn: true } });
  member = (await db.user.create({ data: { handle: `an6153m-${sfx}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: member, role: 'READER' } });
  const mem = await db.memory.create({ data: { organizationId: org.id, class: 'knowledge', name: 'M', urn: `${org.urn}:m` } });
  appId = (await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } })).id;
  const agent = await db.agent.create({ data: { name: 'Ag', urn: `${org.urn}:ag`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  await db.agentMemoryItem.create({ data: { agentId: agent.id, memoryId: mem.id, role: 'read-write' } });
  await db.appMember.create({ data: { appId, userId: member, role: 'member' } });
  for (const loc of ['rec.a', 'rec.b', 'other.c']) {
    await db.node.create({ data: { id: generateId(), memoryId: mem.id, loc, name: loc, content: loc } });
  }
});

afterEach(() => putBack());

describe('#6153 the App node lists announce what they return through nodesUsed', () => {
  it.each(['appNodes', 'appNodesPage'] as const)('%s: one read announcement of exactly the returned nodes', async (field) => {
    const out = await Q[field](null, { appRef: appId, filter: { locPrefix: 'rec' } }, asUser(member));
    const returned = rowsOf(out).map((r) => r.loc).sort();
    expect(returned).toEqual(['rec.a', 'rec.b']);
    expect(seen.map((s) => ({ use: s.use, locs: [...s.locs].sort() }))).toEqual([{ use: 'read', locs: returned }]);
  });
});
