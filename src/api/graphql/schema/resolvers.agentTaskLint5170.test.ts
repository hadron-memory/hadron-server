/**
 * #5170 — the role-task set linter (default, no-model run) on GraphQL `agentTaskLint` and MCP
 * `hadron_agent_task_lint`. Acceptance 1-6 and 9 of the issue; 7 (`--deep`) and 8 (the CLI's text/--json/exit
 * code) are not this slice. Every pin fails on main, where the field and tool do not exist.
 *
 * Fixture: agent `eng` with a system memory and a `tasks` index; the reader takes part in an App that installs
 * it. `secret` is a personal memory of someone else: the reader may not read it.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb } from '../../../test/helpers.js';
import { resolvers, type Context } from './resolvers.js';
import { createTestableMcpServer } from '../../../mcp/server.js';
import * as embedding from '../../../lib/embedding/index.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
vi.mock('../../../lib/embedding/index.js', async (orig) => {
  const real = await orig<typeof import('../../../lib/embedding/index.js')>();
  return { ...real, getEmbeddingClient: vi.fn(real.getEmbeddingClient) };
});

const Q = resolvers.Query as any;
type Finding = { severity: string; rule: string; taskUrns: string[]; quote: string | null; message: string };
type Report = { taskCount: number; errorCount: number; findings: Finding[] };

let n: number;
let org: { id: string; urn: string };
let reader: string;
let owner: string;
let eng: { id: string; mem: string; memUrn: string };
let secret: { id: string; urn: string };
let indexId: string;
let edgeN = 0;

const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });
const lint = async (userId = reader) => (await Q.agentTaskLint({}, { ref: eng.id }, ctx(userId))) as Report;
const mcp = (tool: string, params: Record<string, unknown>) =>
  createTestableMcpServer({ userId: reader, roles: ['READER'], clientId: `user:${reader}` }).callToolText(tool, params);
const urn = (loc: string) => `hrn:node:${eng.memUrn}:${loc}`;
const rules = (r: Report) => r.findings.map((f) => f.rule);
const body = (extra = '') => `# T\n\n## Purpose / When to use\nx\n## Inputs\nx\n## Prerequisites\nx\n## Procedure\nx\n## Output\nx\n## Gotchas\nx\n${extra}`;
const ABSTRACT = (s: string) => `Task: ${s}\nSymptoms: ${s}`;

async function task(loc: string, opts: { abstract?: string; content?: string; trigger?: string | null; memoryId?: string; properties?: object } = {}) {
  const memoryId = opts.memoryId ?? eng.mem;
  const t = await db.node.create({
    data: { memoryId, loc, name: loc, nodeType: 'task', abstract: opts.abstract ?? ABSTRACT(`unique ${loc} words`), content: opts.content ?? body(), isRunnable: true, properties: (opts.properties ?? {}) as object },
  });
  if (opts.trigger !== null) await link(t.id, opts.trigger ?? `when ${loc}`);
  return t.id;
}
async function link(sourceId: string, name: string) {
  await db.edge.create({ data: { memoryId: eng.mem, sourceId, targetId: indexId, name, loc: `e${++edgeN}` } });
}

beforeEach(async () => {
  await cleanDb(db);
  vi.mocked(embedding.getEmbeddingClient).mockClear();
  n = Math.floor(Math.random() * 1_000_000);
  org = await db.organization.create({ data: { name: 'Lint', urn: `lint5170-${n}.example` }, select: { id: true, urn: true } });
  reader = (await db.user.create({ data: { handle: `lt-reader-${n}`, roles: ['READER'] } })).id;
  owner = (await db.user.create({ data: { handle: `lt-owner-${n}`, roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: org.id, userId: reader, role: 'READER' } });
  const memUrn = `${org.urn}:eng-system`;
  const mem = await db.memory.create({ data: { class: 'system', organizationId: org.id, name: 'eng system', urn: memUrn } });
  const a = await db.agent.create({ data: { organizationId: org.id, name: 'eng', urn: `${org.urn}:eng`, visibility: 'ORGANIZATION', systemMemoryId: mem.id } });
  eng = { id: a.id, mem: mem.id, memUrn };
  const app = await db.app.create({ data: { name: 'App', urn: `${org.urn}:app`, organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: a.id } });
  await db.appMember.create({ data: { appId: app.id, userId: reader, role: 'member' } });
  indexId = (await db.node.create({ data: { memoryId: mem.id, loc: 'tasks', name: 'tasks', content: 'index' } })).id;
  await db.agent.update({ where: { id: a.id }, data: { tasksIndexRef: indexId } });
  secret = await db.memory.create({ data: { class: 'personal', userId: owner, ownerUserId: owner, name: 'secret', urn: `${org.urn}:secret-${n}` }, select: { id: true, urn: true } });
});

describe('#5170 agentTaskLint', () => {
  it('1: two tasks under the same trigger produce a same-trigger finding naming both', async () => {
    await task('tasks:a', { trigger: 'when a PR is ready' });
    await task('tasks:b', { trigger: ' When a PR  is ready ' });
    const r = await lint();
    const f = r.findings.filter((x) => x.rule === 'same-trigger');
    expect(f).toHaveLength(1);
    expect(f[0].taskUrns).toEqual([urn('tasks:a'), urn('tasks:b')]);
  });

  it('2: near-identical abstracts produce a near-duplicate with a score; different tasks produce none', async () => {
    await task('tasks:a', { abstract: ABSTRACT('open a pull request when the change is ready for review') });
    await task('tasks:b', { abstract: ABSTRACT('open a pull request when the change is ready for review today') });
    await task('tasks:c', { abstract: ABSTRACT('rotate the signing keys of a production database cluster') });
    const f = (await lint()).findings.filter((x) => x.rule === 'near-duplicate');
    expect(f).toHaveLength(1);
    expect(f[0].taskUrns).toEqual([urn('tasks:a'), urn('tasks:b')]);
    expect(f[0].message).toMatch(/overlap 0\.\d\d/);
  });

  it('3: a body link to a soft-deleted node is a dead-link naming the link', async () => {
    const gone = await db.node.create({ data: { memoryId: eng.mem, loc: 'tasks:gone', name: 'gone', content: 'x', isRunnable: true, deletedAt: new Date() } });
    void gone;
    await task('tasks:a', { content: body(`See [old](${urn('tasks:gone')}).`) });
    const f = (await lint()).findings.filter((x) => x.rule === 'dead-link');
    expect(f).toHaveLength(1);
    expect(f[0]).toMatchObject({ severity: 'ERROR', taskUrns: [urn('tasks:a')], quote: urn('tasks:gone') });
  });

  it('4: a runnable task with no index edge is an orphan; adding the edge clears it', async () => {
    const id = await task('tasks:a', { trigger: null });
    expect(rules(await lint())).toContain('orphan');
    await link(id, 'when a');
    expect(rules(await lint())).not.toContain('orphan');
  });

  it('5: two enabled exports of one name for one host are an export-name-collision error', async () => {
    const props = { exports: { claudeSkill: { name: 'same-skill', enable: true, description: 'Use when x' } } };
    await task('tasks:a', { properties: props });
    await task('tasks:b', { properties: props });
    const r = await lint();
    const f = r.findings.filter((x) => x.rule === 'export-name-collision');
    expect(f.map((x) => x.taskUrns[0]).sort()).toEqual([urn('tasks:a'), urn('tasks:b')]);
    expect(f.every((x) => x.severity === 'ERROR')).toBe(true);
    expect(r.errorCount).toBe(2);
  });

  it('5b: a switched-off declaration reserves no name', async () => {
    await task('tasks:a', { properties: { exports: { claudeSkill: { name: 's', enable: true, description: 'd' } } } });
    await task('tasks:b', { properties: { exports: { claudeSkill: { name: 's', enable: false, description: 'd' } } } });
    expect(rules(await lint())).not.toContain('export-name-collision');
  });

  it('6: the default run calls no model and gives byte-identical output twice', async () => {
    await task('tasks:a', { abstract: ABSTRACT('same words here for both tasks') });
    await task('tasks:b', { abstract: ABSTRACT('same words here for both tasks') });
    const one = await lint();
    const two = await lint();
    expect(JSON.stringify(two)).toBe(JSON.stringify(one));
    expect(vi.mocked(embedding.getEmbeddingClient)).not.toHaveBeenCalled();
  });

  it('9: a link into an unreadable memory is byte-identical to a link to a missing node, and an unreadable task is never named', async () => {
    const hidden = await db.node.create({ data: { memoryId: secret.id, loc: 'private:note', name: 'Top secret title', content: 'x' } });
    void hidden;
    const unreadable = `hrn:node:${secret.urn}:private:note`;
    const missing = urn('tasks:never-existed');
    await task('tasks:a', { content: body(`See ${unreadable}.`) });
    const withUnreadable = await lint();
    await db.node.deleteMany({ where: { loc: 'tasks:a', memoryId: eng.mem } });
    await task('tasks:a', { content: body(`See ${missing}.`) });
    const withMissing = await lint();
    const norm = (r: Report, u: string) => JSON.stringify(r).split(u).join('<LINK>');
    expect(norm(withUnreadable, unreadable)).toBe(norm(withMissing, missing));
    expect(JSON.stringify(withUnreadable)).not.toContain('Top secret title');
    expect(withUnreadable.findings.filter((f) => f.rule === 'dead-link')).toHaveLength(1);

    // A task in the unreadable memory that an index edge lists is not named either.
    const foreign = await task('private:task', { memoryId: secret.id, trigger: null });
    await db.edge.create({ data: { memoryId: secret.id, sourceId: foreign, targetId: indexId, name: 'when secret', loc: 'xe' } });
    const after = await lint();
    expect(JSON.stringify(after)).not.toContain('private:task');
    expect(after.taskCount).toBe(withUnreadable.taskCount);
  });

  it('refuses an unknown or unreadable Agent alike', async () => {
    const stranger = (await db.user.create({ data: { handle: `lt-stranger-${n}`, roles: ['READER'] } })).id;
    const unknown = await Q.agentTaskLint({}, { ref: '01a0000000000000000000000000dead' }, ctx(reader)).catch((e: Error) => e.message);
    const unreadable = await Q.agentTaskLint({}, { ref: eng.id }, ctx(stranger)).catch((e: Error) => e.message);
    expect(typeof unknown).toBe('string');
    expect(unreadable.replace(eng.id, 'X')).toBe((unknown as string).replace('01a0000000000000000000000000dead', 'X'));
  });

  it('MCP hadron_agent_task_lint returns the same findings as GraphQL', async () => {
    await task('tasks:a', { trigger: 'dup' });
    await task('tasks:b', { trigger: 'dup' });
    const r = await lint();
    const text = await mcp('hadron_agent_task_lint', { agentRef: eng.id });
    expect(text).toContain(`${r.findings.length} finding(s), ${r.errorCount} error(s)`);
    for (const f of r.findings) expect(text).toContain(`[${f.severity.toLowerCase()}] ${f.rule} — ${f.taskUrns.join(', ')}`);
  });
});
