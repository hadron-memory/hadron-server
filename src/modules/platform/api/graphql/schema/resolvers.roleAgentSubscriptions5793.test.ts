/** #5793: role-Agent ticker names are managed as Agent configuration, not App membership. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn() }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn() }));
const M = resolvers.Mutation as any;
const Q = resolvers.Query as any;
const asUser = (userId: string): Context => ({ db, userId, roles: ['READER'] });
let admin: Context;
let outsider: Context;
let agentId: string;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Role ticks', urn: 'role-ticks5793.com' } });
  const owner = await db.user.create({ data: { id: generateId(), githubId: 579301, githubUsername: 'role-ticks-admin' } });
  const other = await db.user.create({ data: { id: generateId(), githubId: 579302, githubUsername: 'role-ticks-outsider' } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
  admin = asUser(owner.id);
  outsider = asUser(other.id);
  agentId = (await M.createAgent({}, { orgRef: org.id, name: 'Role ticks', personaRole: 'worker' }, admin)).id;
});

describe('#5793 role-Agent ticker subscriptions', () => {
  it('lets an Agent administrator add and list a ticker name without an App ticker', async () => {
    await M.addAgentTickerSubscription({}, { agentRef: agentId, name: 'Team tick' }, admin);
    expect(await Q.agentTickerSubscriptions({}, { agentRef: agentId }, admin)).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Team tick' })]),
    );
  });

  it('refuses a non-manager without changing the Agent list', async () => {
    await expect(M.addAgentTickerSubscription({}, { agentRef: agentId, name: 'Unauthorized' }, outsider)).rejects.toThrow();
    expect(await Q.agentTickerSubscriptions({}, { agentRef: agentId }, admin)).toEqual([]);
  });
});
