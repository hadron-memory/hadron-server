/**
 * #5750 (follow-up of #5700 / PR #5716's BLIND F2 and F3; hrn:node:hadronmemory.com:specs:cor:api:060:05 one assembly
 * for every render surface, hrn:node:hadronmemory.com:specs:cor:dmo:150:08 what a read's variables are).
 *
 * F2: the view `compileTemplate` builds kept `Object.prototype`, so a top-level `{{toString}}`, `{{constructor}}` or
 * `{{hasOwnProperty}}` with no such variable rendered an inherited member (`[object Object]`, `false`) instead of
 * empty, and `{{constructor.x}}` never looked up a node at loc `constructor` (`ref in view` was true for it).
 *
 * F3: `args` nested past any depth reached `templateArgs`' recursion, which throws `RangeError` (a server fault) at a
 * few thousand levels. A payload nested more than 32 levels is now refused `BAD_USER_INPUT` / `[bad_user_input]` with
 * one fixed message, after the caller's access check and before any render, run mint or usage event, at all four doors.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { typeDefs } from '../../../composition/api/graphql/schema/typeDefs.js';
import { formatGraphQLError } from '../../../composition/api/graphql/formatError.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import type { AuthContext } from '../../auth/middleware/auth.js';
import { generateId } from '../../../shared/lib/id.js';
import { drainNodeUsage } from '../../analytics/lib/usageRecorder.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';

vi.mock('../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));
vi.mock('../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));

const server = new ApolloServer<Context>({ typeDefs, resolvers, formatError: formatGraphQLError });

let orgId: string;
let ownerId: string;
let strangerId: string;
let memId: string;
let memUrn: string;
let appId: string;

const ctxOf = (userId: string): Context => ({ db, roles: [], userId, clientId: `user:${userId}` });
const authOf = (userId: string): AuthContext => ({ userId, roles: [], clientId: `user:${userId}` });
const nodeUrn = (loc: string): string => `hrn:node:${memUrn}:${loc}`;

type Args = Record<string, unknown>;
/** What a door answered: the rendered text, or the refusal's code and message. */
type Answer = { text: string } | { code: string; message: string };
type Door = (loc: string, args: Args | undefined, userId?: string) => Promise<Answer>;

async function gql(query: string, variables: Record<string, unknown>, userId: string): Promise<Answer> {
  const res = await server.executeOperation({ query, variables }, { contextValue: ctxOf(userId) });
  if (res.body.kind !== 'single') throw new Error('expected a single result');
  const { data, errors } = res.body.singleResult;
  if (errors?.length) return { code: String(errors[0].extensions?.code), message: errors[0].message };
  return { text: Object.values(data ?? {})[0] as string };
}
const viaRunTask: Door = (loc, args, userId = ownerId) =>
  gql('mutation($n: String!, $a: JSON) { runTask(nodeRef: $n, args: $a) }', { n: nodeUrn(loc), a: args }, userId);
const viaRunTaskExecute: Door = (loc, args, userId = ownerId) =>
  gql('mutation($n: String!, $a: JSON, $app: ID) { runTask(nodeRef: $n, args: $a, appRef: $app) }', { n: nodeUrn(loc), a: args, app: appId }, userId);
const viaPreview: Door = (loc, args, userId = ownerId) =>
  gql('query($n: String!, $a: JSON) { renderRunNode(nodeRef: $n, args: $a) }', { n: nodeUrn(loc), a: args }, userId);
const viaMcp = (tool: 'hadron_run_action' | 'hadron_run_task', extra: Args = {}): Door => async (loc, args, userId = ownerId) => {
  const result = await createTestableMcpServer(authOf(userId)).callTool(tool, { urn: nodeUrn(loc), ...(args ? { args } : {}), ...extra });
  const text = result.content.filter((c: { type: string }) => c.type === 'text').map((c: { text: string }) => c.text).join('\n');
  return (result as { isError?: boolean }).isError ? { code: 'MCP_REFUSAL', message: text } : { text };
};

const renderDoors: Array<[string, Door]> = [
  ['runTask (render)', viaRunTask],
  ['renderRunNode', viaPreview],
  ['hadron_run_action', viaMcp('hadron_run_action')],
  ['hadron_run_task (render)', viaMcp('hadron_run_task')],
];
const depthDoors: Array<[string, Door, 'graphql' | 'mcp']> = [
  ['runTask (render)', viaRunTask, 'graphql'],
  ['runTask (appRef)', viaRunTaskExecute, 'graphql'],
  ['renderRunNode', viaPreview, 'graphql'],
  ['hadron_run_action', viaMcp('hadron_run_action'), 'mcp'],
  ['hadron_run_task (render)', viaMcp('hadron_run_task'), 'mcp'],
  ['hadron_run_task (appRef)', (loc, args, userId) => viaMcp('hadron_run_task', { appRef: appId })(loc, args, userId), 'mcp'],
];

async function task(loc: string, content: string, memoryId = memId): Promise<void> {
  await db.node.create({ data: { id: generateId(), memoryId, loc, name: 'T', nodeType: 'task', isRunnable: true, content, tags: [] } });
}

function rendered(answer: Answer): string {
  if (!('text' in answer)) throw new Error(`expected a render, got ${answer.code}: ${answer.message}`);
  expect(answer.text.startsWith('# Node: T\n\n')).toBe(true);
  return answer.text.slice('# Node: T\n\n'.length);
}

/** `{ a: <value> }` whose deepest value sits at `levels` (the top-level argument's value is level 1). Built without recursion. */
function nested(levels: number): Args {
  let value: unknown = 'leaf';
  for (let level = levels; level > 1; level--) value = level % 2 ? [value] : { k: value };
  return { a: value };
}

const DEPTH_MESSAGE = 'args nest deeper than 32 levels';

async function sideEffects(): Promise<{ actionRuns: number; runs: number }> {
  await drainNodeUsage(db);
  return {
    actionRuns: await db.usageEvent.count({ where: { type: 'action-run' } }),
    runs: await db.appRun.count(),
  };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'tv-org', urn: 'tv-org' } });
  orgId = org.id;
  const owner = await db.user.create({ data: { githubId: 575001, githubUsername: 'tv-owner' } });
  ownerId = owner.id;
  const stranger = await db.user.create({ data: { githubId: 575002, githubUsername: 'tv-stranger' } });
  strangerId = stranger.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'ADMIN' } });
  const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'tv-app', urn: 'tv-org::tv-app' } });
  appId = app.id;
  await db.appMember.create({ data: { appId, userId: ownerId, role: 'admin' } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: 'tv-org::runner', name: 'runner' } });
  await db.appAgent.create({ data: { appId, agentId: agent.id } });
  await serveAgentBootPrompt(db, agent.id, 'You run tasks.');
  const mem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'tv-org:tv-app-mem', name: 'tv-app-mem', class: 'app', appId } });
  memId = mem.id;
  memUrn = mem.urn;
});

describe.each(renderDoors)('#5750 F2 %s: a top-level name never resolves an inherited member', (_name, door) => {
  it('(a) {{toString}}, {{constructor}} and {{hasOwnProperty}} with no such argument render empty', async () => {
    await task('tasks:proto', '[{{toString}}][{{constructor}}][{{hasOwnProperty}}][{{valueOf}}][{{__proto__}}]');
    expect(rendered(await door('tasks:proto', undefined))).toBe('[][][][][]');
    expect(rendered(await door('tasks:proto', { other: 'x' }))).toBe('[][][][][]');
  });

  it('(a) an argument of that name is read like any other', async () => {
    await task('tasks:proto', '[{{toString}}][{{constructor}}]');
    expect(rendered(await door('tasks:proto', { toString: 'x', constructor: 'y' }))).toBe('[x][y]');
  });

  it('a nested missing value still renders empty (#5700 A5 unchanged)', async () => {
    await task('tasks:nested', '[{{a.constructor}}][{{a.toString}}][{{a.zz}}]');
    expect(rendered(await door('tasks:nested', { a: { b: 'x' } }))).toBe('[][][]');
  });

  it('{{constructor.x}} looks up the node at loc constructor, and a deleted one stays hidden', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: memId, loc: 'constructor', name: 'c', nodeType: 'info', content: '', data: { x: 'y' }, tags: [] } });
    await task('tasks:ref', 'C=[{{constructor.x}}]');
    expect(rendered(await door('tasks:ref', undefined))).toBe('C=[y]');
    await db.node.updateMany({ where: { memoryId: memId, loc: 'constructor' }, data: { deletedAt: new Date() } });
    expect(rendered(await door('tasks:ref', undefined))).toBe('C=[]');
  });

  it('an argument named hasOwnProperty leaves the next variable rendering, in a section too', async () => {
    await task('tasks:hop', '[{{hasOwnProperty}}][{{v}}]{{#s}}[{{hasOwnProperty}}][{{v}}]{{/s}}');
    expect(rendered(await door('tasks:hop', { hasOwnProperty: 'x', v: 'y', s: { k: 1 } }))).toBe('[x][y][x][y]');
  });
});

describe('#5750 F2 (b): an ordinary node read renders the same view', () => {
  const read = async (loc: string): Promise<string> =>
    createTestableMcpServer(authOf(ownerId)).callToolText('hadron_get_node', { urn: nodeUrn(loc) });

  it('a node whose content is {{toString}}, with no such data key, renders empty', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: memId, loc: 'notes:proto', name: 'P', nodeType: 'info', content: 'X=[{{toString}}][{{constructor}}]', data: { other: 1 }, tags: [] } });
    const text = await read('notes:proto');
    expect(text).toContain('X=[][]');
    expect(text).not.toContain('[object');
  });

  it('{{constructor.x}} in a node read resolves the node at loc constructor', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: memId, loc: 'constructor', name: 'c', nodeType: 'info', content: '', data: { x: 'y' }, tags: [] } });
    await db.node.create({ data: { id: generateId(), memoryId: memId, loc: 'notes:ref', name: 'R', nodeType: 'info', content: 'C=[{{constructor.x}}]', tags: [] } });
    expect(await read('notes:ref')).toContain('C=[y]');
  });
});

describe.each(depthDoors)('#5750 F3 %s: args nested past 32 levels', (_name, door, surface) => {
  const expectRefused = (answer: Answer) => {
    if (surface === 'graphql') expect(answer).toEqual({ code: 'BAD_USER_INPUT', message: DEPTH_MESSAGE });
    else expect(answer).toEqual({ code: 'MCP_REFUSAL', message: `[bad_user_input] ${DEPTH_MESSAGE}` });
  };

  it('33 levels are refused, and nothing is rendered, recorded or minted', async () => {
    await task('tasks:deep', 'A=[{{a}}]');
    expectRefused(await door('tasks:deep', nested(33)));
    expect(await sideEffects()).toEqual({ actionRuns: 0, runs: 0 });
  });

  it('5000 levels are the same refusal, never a server fault', async () => {
    await task('tasks:deep', 'A=[{{a}}]');
    expectRefused(await door('tasks:deep', nested(5000)));
    expect(await sideEffects()).toEqual({ actionRuns: 0, runs: 0 });
  });

  it('the bound holds through arrays and on a node with no template', async () => {
    await task('tasks:plain', 'no placeholders here');
    expectRefused(await door('tasks:plain', { l: [nested(32).a] }));
  });

  it('a root array is no arguments at all (as templateArgs reads it), however deep, so it is not refused', async () => {
    await task('tasks:rootarr', 'A=[{{a}}]');
    const answer = await door('tasks:rootarr', [nested(40).a] as unknown as Args);
    // A render door answers the text with the argument absent; an appRef door mints a run and answers something else, never the refusal.
    if ('text' in answer && answer.text.startsWith('# Node: T')) expect(rendered(answer)).toBe('A=[]');
    else expect('code' in answer ? answer.message : '').not.toContain(DEPTH_MESSAGE);
  });

  it('32 levels are not refused', async () => {
    await task('tasks:deep', 'A=[{{a}}]');
    const answer = await door('tasks:deep', nested(32));
    expect('code' in answer ? `${answer.code}: ${answer.message}` : 'answered').toBe('answered');
  });

  it('an unreadable node answers its existing not-found, never the depth refusal', async () => {
    await task('tasks:deep', 'A=[{{a}}]');
    const shallow = await door('tasks:deep', { a: 'x' }, strangerId);
    const deep = await door('tasks:deep', nested(33), strangerId);
    expect('code' in shallow).toBe(true);
    expect(deep).toEqual(shallow);
    expect(await sideEffects()).toEqual({ actionRuns: 0, runs: 0 });
  });
});
