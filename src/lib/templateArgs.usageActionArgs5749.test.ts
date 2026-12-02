/**
 * #5749 (cor:dmo:080:02; Holger's ruling QAP A, 2026-12-02): the `action-run` usage event stores an object or array
 * argument as compact JSON, in the same string map, cut at USAGE_ACTION_ARG_JSON_MAX characters with a visible marker.
 * A string, number, boolean, null or absent argument records as before. Plain strings are NOT bounded here: the ruling
 * bounds the JSON form only (QBN, the string cut, is open), so no pin fixes a long string either way.
 *
 * The unit pins judge `usageActionArgs`; the door pins check that both recorders (GraphQL `runTask`, MCP
 * `hadron_run_action` / `hadron_run_task`) store its answer. The reader side is unchanged and stays pinned by
 * resolvers.usageEventsIdentity3688.test.ts (`actionArgs` null on a row that is not the caller's own, ruling 0246).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb } from '../test/helpers.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../mcp/server.js';
import type { AuthContext } from '../middleware/auth.js';
import { generateId } from './id.js';
import { drainNodeUsage } from './usageRecorder.js';
import { USAGE_ACTION_ARG_JSON_MAX, usageActionArgs } from './templateArgs.js';

vi.mock('./bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const MARK = '…[cut]';

describe('#5749 usageActionArgs: object and array arguments are recorded as compact JSON', () => {
  it('1. an object records its JSON, not [object Object]', () => {
    expect(usageActionArgs({ a: { a: { b: 1 } } })).toEqual({ a: '{"a":{"b":1}}' });
  });

  it('2. an array of objects records its compact JSON, nested values kept', () => {
    expect(usageActionArgs({ l: [{ x: 1 }, { y: [2] }] })).toEqual({ l: '[{"x":1},{"y":[2]}]' });
  });

  it('3. an object with its own toString key records its JSON and does not throw', () => {
    expect(usageActionArgs({ o: { toString: 'x', n: 1 } })).toEqual({ o: '{"toString":"x","n":1}' });
  });

  it('4. a JSON form over the bound is cut with the marker; one exactly at the bound is not', () => {
    const exact = { s: 'x'.repeat(USAGE_ACTION_ARG_JSON_MAX - '{"s":""}'.length) };
    const exactJson = JSON.stringify(exact);
    expect(exactJson.length).toBe(USAGE_ACTION_ARG_JSON_MAX);
    expect(usageActionArgs({ o: exact })).toEqual({ o: exactJson });
    const over = { s: 'x'.repeat(USAGE_ACTION_ARG_JSON_MAX) };
    expect(usageActionArgs({ o: over })).toEqual({ o: JSON.stringify(over).slice(0, USAGE_ACTION_ARG_JSON_MAX) + MARK });
    expect(USAGE_ACTION_ARG_JSON_MAX).toBe(1000);
  });

  it('keeps recording a scalar, null and absent value as before, and passes no args through', () => {
    expect(usageActionArgs({ s: 'str', n: 3, b: false, nil: null, u: undefined })).toEqual({ s: 'str', n: '3', b: 'false', nil: '', u: '' });
    expect(usageActionArgs(undefined)).toBeUndefined();
  });
});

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
