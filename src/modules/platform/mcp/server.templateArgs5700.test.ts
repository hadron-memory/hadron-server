/**
 * #5700 (cor:api:060:05 one assembly; cor:agt:010:04 rule 3, "the same templating a model hop's prompt uses") —
 * structured `args` render the same in a prompt at every render door.
 *
 * `runTask` flattened every argument with `String(v ?? '')`, so `{{a.b}}` rendered empty and an object rendered
 * `[object Object]`, while the GraphQL `renderRunNode` preview rendered a non-string as JSON (and `null` as `null`).
 * The rule pinned here, in the shared assembler: a nested value resolves by its dotted name, a whole object or array
 * renders as compact JSON, a number or boolean as its text, and a null or absent value renders empty.
 *
 * The MCP render pins call the tool handlers; the input schema that admits those values over the transport is pinned
 * on its own, below.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../shared/test/helpers.js';
import { serveAgentBootPrompt } from '../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../composition/api/graphql/schema/resolvers.js';
import { createTestableMcpServer } from '../../../composition/mcp/server.js';
import { executeAppRun, type RunExecutionDeps } from '../jobs/appRuns.js';
import { makeProdRunDeps } from '../jobs/appRunDeps.js';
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

type Args = Record<string, unknown>;
type Door = (loc: string, args?: Args) => Promise<string>;

const viaRunTask: Door = async (loc, args) =>
  (await resolvers.Mutation.runTask({}, { nodeRef: nodeUrn(loc), args }, ctx())) as string;
const viaPreview: Door = async (loc, args) =>
  (await resolvers.Query.renderRunNode({}, { nodeRef: nodeUrn(loc), args }, ctx())) as string;
const viaMcp = (tool: 'hadron_run_action' | 'hadron_run_task'): Door => (loc, args) =>
  createTestableMcpServer(auth()).callToolText(tool, { urn: nodeUrn(loc), ...(args ? { args } : {}) });

const doors: Array<[string, Door]> = [
  ['runTask (render only)', viaRunTask],
  ['renderRunNode', viaPreview],
  ['hadron_run_action', viaMcp('hadron_run_action')],
  ['hadron_run_task (render path)', viaMcp('hadron_run_task')],
];

async function task(loc: string, content: string): Promise<void> {
  await db.node.create({ data: { id: generateId(), memoryId: memId, loc, name: 'T', nodeType: 'task', isRunnable: true, content, tags: [] } });
}
/** Render `content` through `door` and return the node's compiled body, without the heading line. */
async function body(door: Door, content: string, args?: Args): Promise<string> {
  const loc = `tasks:t-${generateId()}`;
  await task(loc, content);
  const text = await door(loc, args);
  expect(text.startsWith('# Node: T\n\n')).toBe(true);
  return text.slice('# Node: T\n\n'.length);
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'ta-org', urn: 'ta-org' } });
  orgId = org.id;
  const owner = await db.user.create({ data: { githubId: 570001, githubUsername: 'ta-owner', roles: ['ADMIN'] } });
  ownerId = owner.id;
  await db.orgMember.create({ data: { organizationId: orgId, userId: ownerId, role: 'ADMIN' } });
  const created = (await resolvers.Mutation.createMemory({}, { orgRef: orgId, name: 'ta-tasks' }, ctx())) as { id: string };
  const mem = await db.memory.findUniqueOrThrow({ where: { id: created.id }, select: { id: true, urn: true } });
  memId = mem.id;
  memUrn = mem.urn;
});

describe.each(doors)('#5700 %s: structured args in a prompt', (_name, door) => {
  it('A1: {{a.b}} resolves to the nested value', async () => {
    expect(await body(door, 'A=[{{a.b}}]', { a: { b: 'x' } })).toBe('A=[x]');
  });

  it('A2: a deeper path resolves, and a nested number, boolean and array element render as text', async () => {
    const out = await body(door, '{{a.b.c}} {{a.n}} {{a.t}} {{a.f}} {{a.z}} {{l.1}}', {
      a: { b: { c: 'leaf' }, n: 3, t: true, f: false, z: 0 },
      l: ['p', 'q'],
    });
    expect(out).toBe('leaf 3 true false 0 q');
  });

  it('A3: a whole object or array renders as compact JSON, escaped by {{ }} and raw by {{{ }}}', async () => {
    const args = { a: { b: 'x' }, l: ['x', 'y'], n: { o: { p: [1, null] } }, e: [] };
    expect(await body(door, '{{{a}}}|{{{l}}}|{{{n.o}}}|{{{e}}}', args)).toBe('{"b":"x"}|["x","y"]|{"p":[1,null]}|[]');
    expect(await body(door, '{{a}}', args)).toBe('{&quot;b&quot;:&quot;x&quot;}');
  });

  it('A4: a plain string, number and boolean render unchanged', async () => {
    expect(await body(door, '{{s}} {{n}} {{b}} {{{h}}} {{h}}', { s: 'str', n: 3, b: false, h: '<i>' })).toBe('str 3 false <i> &lt;i&gt;');
  });

  it('A5: a null or absent value renders empty, whole or nested, with no refusal', async () => {
    const out = await body(door, '[{{nil}}][{{a.nil}}][{{a.zz}}][{{zz.b}}][{{missing}}][{{a.constructor}}][{{a.toString}}][{{s.b}}]', {
      nil: null, a: { nil: null }, s: 'str',
    });
    expect(out).toBe('[][][][][][][][]');
  });

  it('A6: an argument wins over a node of the same name in a {{x.y}} lookup', async () => {
    await db.node.create({ data: { id: generateId(), memoryId: memId, loc: 'a', name: 'a', nodeType: 'info', content: '', data: { b: 'from-node', c: 'node-only' }, tags: [] } });
    expect(await body(door, '[{{a.b}}][{{a.c}}]', { a: { b: 'from-arg' } })).toBe('[from-arg][]');
    expect(await body(door, '[{{a.b}}][{{a.c}}]')).toBe('[from-node][node-only]');
  });

  it('a section over an object or a non-empty array renders once, and over null it is skipped', async () => {
    const out = await body(door, '{{#a}}A{{b}}{{/a}} {{#l}}L{{/l}} {{^nil}}N{{/nil}}', { a: { b: 'x' }, l: [1, 2, 3], nil: null });
    expect(out).toBe('Ax L N');
  });

  it('a section over false or 0 still renders, because a scalar argument is its text', async () => {
    expect(await body(door, '{{#f}}F{{/f}}{{#z}}Z{{/z}}{{#o.f}}O{{/o.f}}', { f: false, z: 0, o: { f: false } })).toBe('FZO');
  });

  it('a top-level __proto__ argument is never a source of other names', async () => {
    const args = JSON.parse('{"__proto__":{"ghost":"from-proto"},"s":"str"}') as Args;
    if (_name.startsWith('hadron_')) {
      // #5751: the MCP run tools refuse the key itself, after the read gate and before the render (gate ruling,
      // issuecomment-7346424529); the GraphQL doors, out of that issue's scope, drop it at the render.
      const loc = `tasks:t-${generateId()}`;
      await task(loc, '[{{ghost}}][{{s}}]');
      expect(await door(loc, args)).toBe('[json_key_reserved] args.__proto__: the key __proto__ cannot be stored. Nothing was changed.');
      return;
    }
    expect(await body(door, '[{{ghost}}][{{s}}]', args)).toBe('[][str]');
  });

  it('a key that names a coercion hook is data like any other', async () => {
    const a = { toString: 'ts', valueOf: 'vo', __proto__x: 'p' };
    expect(await body(door, '{{a.toString}} {{a.valueOf}} {{{a}}}', { a })).toBe(`ts vo ${JSON.stringify(a)}`);
  });
});

describe.each(['hadron_run_action', 'hadron_run_task'] as const)('#5700 %s: the input schema', (tool) => {
  const schema = () => createTestableMcpServer(auth()).toolParamSchema(tool, 'args');

  it('admits any JSON value as an argument, unchanged', () => {
    const args = { a: { b: 'x' }, l: ['p', 1, null], n: 3, t: true, nil: null, s: 'str' };
    expect(schema().parse(args)).toEqual(args);
  });

  it.each([['a string', 'x'], ['an array', ['x']], ['a number', 3]])('still refuses %s in place of the args object', (_what, value) => {
    expect(() => schema().parse(value)).toThrow();
  });
});

describe('#5700 parity: every render door returns the same bytes for the same node and args', () => {
  it('the four doors agree', async () => {
    await task('tasks:parity', '{{a.b}}|{{a}}|{{{a}}}|{{{l}}}|{{s}}|{{n}}|[{{nil}}]|[{{a.zz}}]|{{#a}}{{b}}{{/a}}');
    const args = { a: { b: 'x', q: '"<' }, l: [{ k: 1 }], s: 'str', n: 7, nil: null };
    const [first, ...rest] = await Promise.all(doors.map(([, door]) => door('tasks:parity', args)));
    expect(first).toContain('x|');
    for (const other of rest) expect(other).toBe(first);
  });
});

describe.each([['runTask', viaRunTask], ['renderRunNode', viaPreview]] as const)('#5700 %s: args that are not a JSON object', (_name, door) => {
  it.each([['a string', 'xy'], ['an array', ['x', 'y']]])('%s is ignored, not read as numbered arguments', async (_what, args) => {
    expect(await body(door, '[{{0}}][{{1}}]', args as unknown as Args)).toBe('[][]');
  });
});

describe('#5700 runTask: what is recorded and executed', () => {
  it('A7: the action-run event still stores string values', async () => {
    await task('tasks:rec', '{{a.b}}');
    await viaRunTask('tasks:rec', { a: { b: 'x' }, n: 3, nil: null });
    await drainNodeUsage(db);
    await vi.waitFor(async () => {
      const event = await db.usageEvent.findFirstOrThrow({ where: { type: 'action-run' } });
      expect(event.actionArgs).toEqual({ a: '{"b":"x"}', n: '3', nil: '' });
    });
  });

  it.each(['hadron_run_action', 'hadron_run_task'] as const)('A7: %s stores string values too', async (tool) => {
    await task('tasks:rec', '{{a.b}}');
    await viaMcp(tool)('tasks:rec', { a: { b: 'x' }, n: 3, nil: null });
    await vi.waitFor(async () => {
      const event = await db.usageEvent.findFirstOrThrow({ where: { type: 'action-run' } });
      expect(event.actionArgs).toEqual({ a: '{"b":"x"}', n: '3', nil: '' });
    });
  });

  it('an executed run renders eventData {a:{b:"x"}} into the model hop prompt', async () => {
    const app = await db.app.create({ data: { id: generateId(), organizationId: orgId, name: 'ta-app', urn: 'ta-org::ta-app' } });
    await db.appMember.create({ data: { appId: app.id, userId: ownerId, role: 'admin' } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: orgId, urn: 'ta-org::runner', name: 'runner' } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agent.id } });
    await serveAgentBootPrompt(db, agent.id, 'You run tasks.');
    const appMem = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: 'ta-org:ta-app-mem', name: 'ta-app-mem', class: 'app', appId: app.id } });
    memId = appMem.id;
    memUrn = appMem.urn;
    await task('tasks:exec', 'A=[{{a.b}}] W=[{{{a}}}]');

    const runId = (await resolvers.Mutation.runTask({}, { nodeRef: nodeUrn('tasks:exec'), appRef: app.id, args: { a: { b: 'x' } } }, ctx())) as string;
    const prompts: string[] = [];
    const deps: RunExecutionDeps = {
      ...makeProdRunDeps(db),
      resolveConfig: vi.fn(async () => ({ config: { provider: 'test', model: 'test' } }) as never),
      llm: vi.fn(async (_resolved: unknown, req: { prompt: string }) => {
        prompts.push(req.prompt);
        return { text: 'done', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } as never;
      }),
      writeOutput: vi.fn(async () => null),
    };
    await executeAppRun(db, runId, deps);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('A=[x] W=[{"b":"x"}]');
  });
});
