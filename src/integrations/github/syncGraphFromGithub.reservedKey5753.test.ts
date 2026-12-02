/** #5753: a Git sync skips a file whose node data, or an outgoing edge's data or condition, holds a `__proto__` key, and reports it. RED on main: Prisma drops the key and the sync says nothing. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join } from 'path';
import { mkdirSync, writeFileSync } from 'fs';
import { db } from '../db/client.js';
import { cleanDb, createDbOrgAndGraph, makeTmpDir } from '../../test/helpers.js';
import { describeSyncOutcome, syncGraphFromGithub, type MemoryWithOrg } from './syncGraphFromGithub.js';

vi.mock('child_process', () => ({ execFile: vi.fn((...args: unknown[]) => {
  (args.at(-1) as Function)(null, { stdout: '', stderr: '' });
}) }));
vi.mock('./githubApp.js', () => ({
  getInstallationToken: vi.fn(async () => 'fake-token'),
  toHttpsUrl: vi.fn((source: string) => source),
}));
let graphsPath: string;
let cleanup: () => void;
let graph: MemoryWithOrg;
vi.mock('../../config.js', async (original) => ({
  ...await original<typeof import('../../config.js')>(),
  get GRAPHS_PATH() { return graphsPath; },
}));
const root = () => join(graphsPath, 'test-org', 'proto-memory');
const file = (name: string, body: string, front = '') => {
  mkdirSync(root(), { recursive: true });
  writeFileSync(join(root(), `${name}.md`), `---\nname: ${name}\n${front}---\n${body}\n`);
};
const sidecar = (name: string, yaml: string) => {
  mkdirSync(join(root(), `.${name}`), { recursive: true });
  writeFileSync(join(root(), `.${name}`, 'edges.yaml'), yaml);
};
const at = (loc: string) => db.node.findFirst({ where: { memoryId: graph.id, loc } });
const edgesFrom = async (loc: string) => db.edge.findMany({ where: { source: { memoryId: graph.id, loc } }, orderBy: { id: 'asc' } });
const report = async () => JSON.parse((await db.memory.findUniqueOrThrow({ where: { id: graph.id } })).lastSyncReport!);
const ENTRY = (loc: string) => ({ kind: 'reserved_key', loc, code: 'JSON_KEY_RESERVED' });

beforeEach(async () => {
  ({ dir: graphsPath, cleanup } = makeTmpDir());
  await cleanDb(db);
  const { org, graph: created } = await createDbOrgAndGraph(db, { orgName: 'test-org', graphName: 'proto-memory' });
  await db.organization.update({ where: { id: org.id }, data: { githubInstallationId: 12345 } });
  graph = await db.memory.update({ where: { id: created.id }, data: {
    urn: 'test-org:proto-memory', source: 'git@github.com:test/repo.git', readBranch: 'main',
  }, include: { organization: true } });
});
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const PLACES: Array<[string, (loc: string) => void]> = [
  ['node data', (loc) => file(loc, 'b', 'data:\n  a:\n    __proto__:\n      x: 1\n')],
  ['a frontmatter edge data', (loc) => file(loc, 'b', 'nodes:\n  - id: other\n    rel: r\n    data:\n      list:\n        - __proto__: 1\n')],
  ['a frontmatter edge condition', (loc) => file(loc, 'b', 'nodes:\n  - id: other\n    rel: r\n    condition:\n      "==":\n        - __proto__: 1\n        - 2\n')],
  ['an edges.yaml edge data', (loc) => { file(loc, 'b'); sidecar(loc, '- id: other\n  rel: r\n  data:\n    __proto__: 1\n'); }],
  ['an edges.yaml edge condition', (loc) => { file(loc, 'b'); sidecar(loc, '- id: other\n  rel: r\n  condition:\n    and:\n      - __proto__: 1\n'); }],
];

describe('#5753 git sync, reserved JSON key', () => {
  for (const [place, write] of PLACES) {
    it(`skips a NEW file with the key in ${place}, writes its clean neighbour, reports version 4`, async () => {
      file('ok', 'fine');
      write('bad');
      const result = await syncGraphFromGithub(graph);
      expect(result.error).toBeUndefined();
      expect(await at('ok')).not.toBeNull();
      expect(await at('bad')).toBeNull();
      expect(await report()).toMatchObject({ version: 4, outcome: 'partial', entries: [ENTRY('bad')] });
      expect(describeSyncOutcome(result)).toContain('JSON_KEY_RESERVED');
    });

    it(`keeps the stored node and its outgoing edges of a file that gains the key in ${place}`, async () => {
      file('other', 'o');
      file('bad', 'v1', 'data:\n  k: 1\n');
      await syncGraphFromGithub(graph);
      const target = (await at('other'))!;
      await db.edge.create({ data: { id: 'e5753', sourceId: (await at('bad'))!.id, targetId: target.id, name: 'r', loc: 'bad:r:other', memoryId: graph.id } });
      const before = await at('bad');
      const edgesBefore = await edgesFrom('bad');
      write('bad');
      await syncGraphFromGithub(graph);
      expect(await at('bad')).toEqual(before);
      expect(await edgesFrom('bad')).toEqual(edgesBefore);
      expect((await report()).entries).toEqual([ENTRY('bad')]);
    });
  }

  it('a run with no such file still writes the version it wrote before', async () => {
    file('a', 'x', 'data:\n  k: 1\n');
    file('b', 'y');
    const clean = await syncGraphFromGithub(graph);
    expect(clean.error).toBeUndefined();
    expect((await db.memory.findUniqueOrThrow({ where: { id: graph.id } })).lastSyncReport).toBeNull();
  });

  it('a key spelled as a plain string value or a different key is not refused', async () => {
    file('a', 'x', 'data:\n  note: __proto__\n  proto: 1\n');
    await syncGraphFromGithub(graph);
    expect((await at('a'))!.data).toEqual({ note: '__proto__', proto: 1 });
  });
});
