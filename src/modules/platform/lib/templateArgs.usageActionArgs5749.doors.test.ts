/**
 * #5749 pin 6: both recorders (GraphQL `runTask`; MCP `hadron_run_action` / `hadron_run_task`) store the JSON form of an
 * object or array argument. The reader side is unchanged and stays pinned by resolvers.usageEventsIdentity3688.test.ts
 * (`actionArgs` null on a row that is not the caller's own, ruling 0246). The pure formatter pins are in
 * templateArgs.usageActionArgs5749.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';
import { drainNodeUsage } from '../../analytics/lib/usageRecorder.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

let orgId: string;
let ownerId: string;
let memId: string;
let memUrn: string;

const ctx = (): Context => ({ db, roles: ['ADMIN'], userId: ownerId, clientId: `user:${ownerId}` });
const auth = (): AuthContext => ({ userId: ownerId, roles: ['ADMIN'], clientId: `user:${ownerId}` });
const nodeUrn = (loc: string): string => `hrn:node:${memUrn}:${loc}`;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'ua-org', urn: 'ua-org' } });
  orgId = org.id;
  const owner = await db.user.create({ data: { githubId: 574901, githubUsername: 'ua-owner', roles: ['ADMIN'] } });
  ownerId = owner.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'ADMIN' } });
  const created = (await resolvers.Mutation.createMemory({}, { orgRef: orgId, name: 'ua-tasks' }, ctx())) as { id: string };
  const mem = await db.memory.findUniqueOrThrow({ where: { id: created.id }, select: { id: true, urn: true } });
  memId = mem.id;
  memUrn = mem.urn;
  await db.node.create({ data: { id: generateId(), memoryId: memId, loc: 'tasks:rec', name: 'T', nodeType: 'task', isRunnable: true, content: '{{a.b}}', tags: [] } });
});

const ARGS = { a: { b: 'x' }, l: [{ k: 1 }], n: 3, nil: null };
const STORED = { a: '{"b":"x"}', l: '[{"k":1}]', n: '3', nil: '' };

describe('#5749 6. both recorders store the JSON form', () => {
  it('GraphQL runTask', async () => {
    await resolvers.Mutation.runTask({}, { nodeRef: nodeUrn('tasks:rec'), args: ARGS }, ctx());
    await drainNodeUsage(db);
    await vi.waitFor(async () => {
      expect((await db.usageEvent.findFirstOrThrow({ where: { type: 'action-run' } })).actionArgs).toEqual(STORED);
    });
  });

  it.each(['hadron_run_action', 'hadron_run_task'] as const)('MCP %s', async (tool) => {
    await createTestableMcpServer(auth()).callToolText(tool, { urn: nodeUrn('tasks:rec'), args: ARGS });
    await vi.waitFor(async () => {
      expect((await db.usageEvent.findFirstOrThrow({ where: { type: 'action-run' } })).actionArgs).toEqual(STORED);
    });
  });

});
