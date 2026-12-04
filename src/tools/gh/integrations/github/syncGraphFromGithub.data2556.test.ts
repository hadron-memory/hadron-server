/** #2556: real file-Git import; synthetic credentials never leave the process. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import type { Prisma } from '../../../../generated/prisma/index.js';
import { generateId } from '../../../../shared/lib/id.js';
import { writeNodeFile } from './writeNodeToGit.js';
import { loadNodeFromFs } from '../localFs/loadNodeFromFs.js';

const SOURCE = 'https://github.com/synthetic/data2556.git';
const env = vi.hoisted(() => ({ root: '', bare: '' }));
vi.mock('../../../../shared/config.js', async (original) => ({
  ...(await original<typeof import('../../../../shared/config.js')>()),
  get GRAPHS_PATH() { return env.root; },
}));
vi.mock('./githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => 'synthetic'),
  toHttpsUrl: (source: string) => source,
}));
vi.mock('./execGit.js', () => ({
  execGit: vi.fn(async (args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}) => ({
    stdout: execFileSync('git', [
      '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
      '-c', `url.${env.bare}.insteadOf=${SOURCE}`, ...args,
    ], { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '',
  })),
}));
import { pushMemoryToGit } from './pushMemoryToGit.js';
import { syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

const IDENT = { GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test' };
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...IDENT }, stdio: ['ignore', 'pipe', 'pipe'] });
const payload = { nullValue: null, falseValue: false, nested: [[], {}, { unicode: '🧪', text: 'true', multiline: 'a\n---\nb' }], decimal: '12345678901234567890' };
let seed: string;
let graph: MemoryWithOrg;
const commit = () => { git(seed, 'add', '-A'); git(seed, 'commit', '--allow-empty', '-m', 'fixture'); git(seed, 'push', 'origin', 'main'); };
const file = (loc: string, nodeType: string, data: Prisma.InputJsonValue = payload) => writeNodeFile(seed, {
  id: generateId(), loc, name: loc, nodeType, data, content: null, tags: [], role: null, isRunnable: null, isPlaceholder: false, authorshipKind: null, authoredByTask: null, authoredByRevision: null, outgoingEdges: [],
}, undefined, false);

beforeEach(async () => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null'); vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
  env.root = mkdtempSync(join(tmpdir(), 'hadron-2556-'));
  env.bare = join(env.root, 'remote.git'); seed = join(env.root, 'seed');
  git(env.root, 'init', '--bare', '-b', 'main', env.bare);
  git(env.root, 'clone', env.bare, seed);
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Import fixture', urn: 'data2556-org', githubInstallationId: 123 } });
  graph = await db.memory.create({ data: { id: generateId(), organizationId: org.id, name: 'Import', urn: 'data2556-org:fresh', class: 'knowledge', source: SOURCE }, include: { organization: true } });
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(env.root, { recursive: true, force: true }); });

it('imports every exported bodyless data node with exact type and payload into a fresh memory', async () => {
  file('datasets:first', 'data'); file('datasets:second', 'data', { ...payload, second: true });
  file('custom', 'third-party-widget'); commit();
  const result = await syncGraphFromGithub(graph);
  expect(result.error).toBeUndefined();
  const rows = await db.node.findMany({ where: { memoryId: graph.id }, orderBy: { loc: 'asc' } });
  expect(rows.map(({ loc, nodeType, data, content }) => ({ loc, nodeType, data, content }))).toEqual([
    { loc: 'custom', nodeType: 'third-party-widget', data: payload, content: null },
    { loc: 'datasets:first', nodeType: 'data', data: payload, content: null },
    { loc: 'datasets:second', nodeType: 'data', data: { ...payload, second: true }, content: null },
  ]);
});

it('preserves existing type and payload when both keys are absent, by id and by loc', async () => {
  const existing = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'kept', name: 'Kept', nodeType: 'data', data: payload, ownerRepo: 'synthetic/data2556' } });
  writeFileSync(join(seed, 'kept.md'), `---\nid: ${existing.id}\nname: Kept\n---\n`); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: existing.id } })).toMatchObject({ nodeType: 'data', data: payload });
  writeFileSync(join(seed, 'kept.md'), '---\nname: Kept\n---\n'); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: existing.id } })).toMatchObject({ nodeType: 'data', data: payload });
});

it('applies explicit type and payload on an existing row', async () => {
  await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'changed', name: 'Old', nodeType: 'info', data: { old: true }, ownerRepo: 'synthetic/data2556' } });
  file('changed', 'data'); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  const row = await db.node.findFirstOrThrow({ where: { memoryId: graph.id, loc: 'changed' } });
  expect(row.nodeType).toBe('data'); expect(row.data).toEqual(payload);
});

it('keeps omitted keys absent in both filesystem layouts', async () => {
  writeFileSync(join(seed, 'plain.md'), '---\nname: Plain\n---\n');
  const legacy = join(seed, 'legacy'); mkdirSync(join(legacy, '.node'), { recursive: true });
  writeFileSync(join(legacy, '.node', 'node.yaml'), 'name: Legacy\n');
  for (const path of [join(seed, 'plain.md'), legacy]) {
    const { node } = await loadNodeFromFs(path, seed, 'synthetic/data2556');
    expect(node).not.toHaveProperty('nodeType'); expect(node).not.toHaveProperty('data');
  }
});

it('reads type and data through the legacy layout too', async () => {
  const legacy = join(seed, 'legacy'); mkdirSync(join(legacy, '.node'), { recursive: true });
  writeFileSync(join(legacy, '.node', 'node.yaml'), 'name: Legacy\ntype: data\ndata:\n  enabled: false\n');
  const { node } = await loadNodeFromFs(legacy, seed, 'synthetic/data2556');
  expect(node).toMatchObject({ nodeType: 'data', data: { enabled: false } });
});

it.each(['comment', 'compiled-boot-prompt'])('does not create or convert reserved type %s from a mirror', async (nodeType) => {
  const prior = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'existing', name: 'Kept', nodeType: 'data', data: payload, ownerRepo: 'synthetic/data2556' } });
  file('existing', nodeType); file('new', nodeType); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ nodeType: 'data', data: payload });
  expect(await db.node.findFirst({ where: { memoryId: graph.id, loc: 'new' } })).toBeNull();
});

it.each([false, 0, '', [], {}, null])('imports explicit JSON %j without losing its value', async (data) => {
  writeFileSync(join(seed, 'value.md'), `---\nname: Value\ntype: data\ndata: ${JSON.stringify(data)}\n---\n`); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  const row = await db.node.findFirstOrThrow({ where: { memoryId: graph.id, loc: 'value' } });
  expect(row.nodeType).toBe('data'); expect(row.data).toEqual(data);
});

it('preserves independently omitted fields and applies explicit null on update', async () => {
  const prior = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'kept', name: 'Kept', nodeType: 'data', data: payload, ownerRepo: 'synthetic/data2556' } });
  writeFileSync(join(seed, 'kept.md'), '---\nname: Kept\ntype: record\n---\n'); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ nodeType: 'record', data: payload });
  writeFileSync(join(seed, 'kept.md'), '---\nname: Kept\ndata: null\n---\n'); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ nodeType: 'record', data: null });
});

it.each(['data: .nan', 'data: &cycle [*cycle]'])('refuses malformed metadata without deleting a stored row (%s)', async (metadata) => {
  const prior = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'kept', name: 'Kept', nodeType: 'data', data: payload, ownerRepo: 'synthetic/data2556' } });
  writeFileSync(join(seed, 'kept.md'), `---\nname: Kept\n${metadata}\n---\n`); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeDefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ nodeType: 'data', data: payload });
});

it.each([null, payload])('does not mint a new revision on repeated JSON payload imports (%j)', async (data) => {
  writeFileSync(join(seed, 'kept.md'), `---\nname: Kept\ntype: data\ndata: ${JSON.stringify(data)}\n---\n`); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  const row = await db.node.findFirstOrThrow({ where: { memoryId: graph.id, loc: 'kept' } });
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  const revisions = await db.nodeRevision.count({ where: { nodeId: row.id } });
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.nodeRevision.count({ where: { nodeId: row.id } })).toBe(revisions);
});

it('round-trips a whole memory through bulk push and a fresh database import', async () => {
  writeFileSync(join(seed, '.gitkeep'), ''); commit();
  for (const [loc, data] of [['datasets:first', payload], ['datasets:second', { ...payload, second: true }]] as const) {
    await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc, name: loc, nodeType: 'data', data } });
  }
  const expected = await db.node.findMany({ where: { memoryId: graph.id }, orderBy: { loc: 'asc' }, select: { loc: true, nodeType: true, data: true, content: true } });
  const exported = await pushMemoryToGit(graph.id);
  expect(exported.error).toBeUndefined(); expect(exported.nodeCount).toBe(2);
  const { id: oldId, ...fields } = graph;
  await db.memory.delete({ where: { id: oldId } });
  graph = await db.memory.create({ data: { id: generateId(), organizationId: fields.organizationId, name: fields.name, urn: fields.urn, class: 'knowledge', source: SOURCE }, include: { organization: true } });
  expect(await db.node.count({ where: { memoryId: graph.id } })).toBe(0);
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findMany({ where: { memoryId: graph.id, loc: { startsWith: 'datasets:' } }, orderBy: { loc: 'asc' }, select: { loc: true, nodeType: true, data: true, content: true } })).toEqual(expected);
});

it.each(['null', '""', '42', 'false', '"  "'])('treats foreign type %s as absent on create and update', async (type) => {
  const prior = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'kept', name: 'Kept', nodeType: 'data', data: payload, ownerRepo: 'synthetic/data2556' } });
  for (const loc of ['kept', 'new']) writeFileSync(join(seed, `${loc}.md`), `---\nname: ${loc}\ntype: ${type}\n---\n`);
  commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ nodeType: 'data', data: payload });
  expect(await db.node.findFirstOrThrow({ where: { memoryId: graph.id, loc: 'new' } })).toMatchObject({ nodeType: 'info' });
});

it.each(['frontmatter', 'legacy'])('keeps the legacy link marker separate from nodeType (%s)', async (layout) => {
  const prior = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'kept', name: 'Kept', nodeType: 'data', data: payload, ownerRepo: 'synthetic/data2556' } });
  for (const loc of ['kept', 'new']) {
    const metadata = `name: ${loc}\ntype: link\n`;
    if (layout === 'frontmatter') writeFileSync(join(seed, `${loc}.md`), `---\n${metadata}---\n`);
    else { const dir = join(seed, loc, '.node'); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'node.yaml'), metadata); }
  }
  commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ nodeType: 'data', isLink: true, data: payload });
  expect(await db.node.findFirstOrThrow({ where: { memoryId: graph.id, loc: 'new' } })).toMatchObject({ nodeType: 'info', isLink: true });
});

it.each(['extractionSpec', 'agentExtractionSpec'])('rejects reserved %s fields before create or update without deleting rows', async (key) => {
  const invalid = { [key]: [{ field: 'exception', description: 'reserved' }] };
  const valid = { [key]: [{ field: 'answer', description: 'ordinary' }] };
  file('bad', 'data', invalid); file('good', 'data', valid); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeUndefined();
  expect(await db.node.findFirst({ where: { memoryId: graph.id, loc: 'bad' } })).toBeNull();
  expect((await db.node.findFirstOrThrow({ where: { memoryId: graph.id, loc: 'good' } })).data).toEqual(valid);
  const prior = await db.node.create({ data: { id: generateId(), memoryId: graph.id, loc: 'kept', name: 'Kept', nodeType: 'data', data: payload, ownerRepo: 'synthetic/data2556' } });
  file('kept', 'data', invalid); commit();
  expect((await syncGraphFromGithub(graph)).error).toBeDefined();
  expect(await db.node.findUniqueOrThrow({ where: { id: prior.id } })).toMatchObject({ nodeType: 'data', data: payload });
});

it('applies the extraction-spec validator to the legacy codec too', async () => {
  const dir = join(seed, 'legacy', '.node'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'node.yaml'), 'name: Legacy\ntype: data\ndata:\n  agentExtractionSpec:\n    - field: exceptions[0]\n');
  await expect(loadNodeFromFs(join(seed, 'legacy'), seed, 'synthetic/data2556')).rejects.toThrow(/reserved namespace/);
});

it('refuses a cyclic payload through the explicit guard rather than stack overflow', async () => {
  const path = join(seed, 'cycle.md'); writeFileSync(path, '---\nname: Cycle\ndata: &cycle [*cycle]\n---\n');
  await expect(loadNodeFromFs(path, seed, 'synthetic/data2556')).rejects.toThrow('Node data must be finite, acyclic JSON');
});
