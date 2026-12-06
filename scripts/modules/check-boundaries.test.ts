/**
 * #6153: the module boundary check. The counts per file may only fall. A fixture tree pins the counting rules and the
 * three verdicts (holds, rose, stale); the real tree pins that the stored baseline matches the checkout and that the
 * `import` total is the report's own number.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KINDS, compare, countTree, mocksOf, parseBaseline, renderBaseline } from './check-boundaries.mjs';
import { buildReport } from './report-boundaries.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..');
const SCRIPT = join(HERE, 'check-boundaries.mjs');

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'boundary-check-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const run = (root: string, ...args: string[]) => spawnSync('node', [SCRIPT, '--root', root, ...args], { encoding: 'utf8' });
const baselineOf = (root: string) => readFileSync(join(root, 'scripts/modules/boundary-baseline.tsv'), 'utf8');
const rows = (counts: Map<string, number>) => Object.fromEntries([...counts].sort());

const TREE: Record<string, string> = {
  'src/shared/lib/db.ts': 'export const db = 1;\n',
  'src/modules/auth/lib/user.ts': "import { db } from '../../../shared/lib/db.js';\nexport const user = db;\n",
  // core -> auth is allowed. core -> platform is not: two files, one of them type-only, and one named twice.
  'src/modules/core/lib/node.ts':
    "import { user } from '../../auth/lib/user.js';\nimport { app } from '../../platform/lib/app.js';\nimport { app as again } from '../../platform/lib/app.js';\n" +
    "import type { Run } from '../../platform/lib/run.js';\nexport const node = [user, app, again] as unknown as Run;\n",
  'src/modules/platform/lib/app.ts': "import { node } from '../../core/lib/node.js';\nexport const app = node;\n",
  'src/modules/platform/lib/run.ts': 'export type Run = { id: string };\n',
  'src/modules/platform/test/factory.ts': 'export const makeApp = () => 1;\n',
  'src/modules/team/lib/host.ts': "export const load = () => import('../../core/lib/node.js');\n",
  'src/composition/server.ts': "import { app } from '../modules/platform/lib/app.js';\nexport const server = app;\n",
  // A core test: platform's source file counts; composition, a test helper and another test file do not.
  'src/modules/core/lib/node.test.ts':
    "import { server } from '../../../composition/server.js';\nimport { makeApp } from '../../platform/test/factory.js';\n" +
    "import { app } from '../../platform/lib/app.js';\nimport { user } from '../../auth/lib/user.js';\nimport './other.test.js';\n" +
    "vi.mock('../../platform/lib/run.js', () => ({}));\nvi.doMock(\"../../auth/lib/user.js\");\nvi.mock(import('../../team/lib/host.js'));\n" +
    "vi.mock('../../../shared/lib/db.js');\nvi.mock('../../../composition/server.js');\nvi.mock('./node.js');\n" +
    "// vi.mock('../../platform/lib/app.js');\nexport const t = [server, makeApp, app, user];\n",
  'src/modules/core/lib/other.test.ts': 'export const o = 1;\n',
  // A platform test may import core (below it) and mocks it: the import is free, the mock of another module counts.
  'src/modules/platform/lib/app.test.ts': "import { node } from '../../core/lib/node.js';\nvi.mock('../../core/lib/node.js');\nexport const t = node;\n",
};

describe('#6153 module boundary check', () => {
  it('counts imported files per file, by the three rules', () => {
    const root = fixture(TREE);
    try {
      expect(rows(countTree(root).counts)).toEqual({
        'import\tsrc/modules/core/lib/node.ts': 2,
        'test-import\tsrc/modules/core/lib/node.test.ts': 1,
        'test-mock\tsrc/modules/core/lib/node.test.ts': 3,
        'test-mock\tsrc/modules/platform/lib/app.test.ts': 1,
      });
      expect(countTree(root).why.get('test-mock\tsrc/modules/core/lib/node.test.ts')).toEqual([
        'src/modules/auth/lib/user.ts',
        'src/modules/platform/lib/run.ts',
        'src/modules/team/lib/host.ts',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reads vi.mock and vi.doMock in their three forms and leaves a commented one out', () => {
    expect(mocksOf("vi.mock('./a.js');\n  vi.doMock(\"../b.js\", () => ({}));\nvi.mock(import('./c.js'));\n// vi.mock('./d.js');\n * vi.mock('./e.js')\nvi.mock('pkg');\n")).toEqual(['./a.js', '../b.js', './c.js']);
  });

  it('holds when every count equals its stored number, and --rebuild writes exactly that', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      expect(run(root).status, 'no baseline is an error, not a pass').toBe(2);
      expect(run(root, '--rebuild').status).toBe(0);
      expect(baselineOf(root)).toBe(
        'kind\tfile\tcount\nimport\tsrc/modules/core/lib/node.ts\t2\ntest-import\tsrc/modules/core/lib/node.test.ts\t1\n' +
          'test-mock\tsrc/modules/core/lib/node.test.ts\t3\ntest-mock\tsrc/modules/platform/lib/app.test.ts\t1\n',
      );
      const again = run(root);
      expect(again.status).toBe(0);
      expect(again.stdout).toContain('Module boundaries hold');
      expect(again.stdout).toContain('Totals: import 2, test-import 1, test-mock 4.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails when a count rises, for an old file and for a file with no row, and names what it reaches', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      // an old file gains a tie
      writeFileSync(join(root, 'src/modules/core/lib/node.ts'), TREE['src/modules/core/lib/node.ts'] + "import '../../team/lib/host.js';\n");
      // a new file starts with one
      writeFileSync(join(root, 'src/modules/auth/lib/fresh.ts'), "import { node } from '../../core/lib/node.js';\nexport const f = node;\n");
      const r = run(root);
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('2 counts ROSE');
      expect(r.stdout).toContain('src/modules/core/lib/node.ts\n    imports of a folder its own folder may not import: 2 stored, 3 now.');
      expect(r.stdout).toContain('      src/modules/team/lib/host.ts');
      expect(r.stdout).toContain('src/modules/auth/lib/fresh.ts\n    imports of a folder its own folder may not import: 0 stored, 1 now.');
      const json = JSON.parse(run(root, '--json').stdout);
      expect(json.ok).toBe(false);
      expect(json.rises.map((x: { file: string }) => x.file)).toEqual(['src/modules/auth/lib/fresh.ts', 'src/modules/core/lib/node.ts']);
      // --lower cannot hide a rise: it changes nothing here and the check still fails
      const before = baselineOf(root);
      expect(run(root, '--lower').status).toBe(1);
      expect(baselineOf(root)).toBe(before);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails on a stored number the tree no longer reaches, and --lower keeps the gain without raising anything', () => {
    const root = fixture(TREE);
    try {
      mkdirSync(join(root, 'scripts/modules'), { recursive: true });
      run(root, '--rebuild');
      // one tie leaves node.ts; the platform test is deleted; the core test gains a mock (a rise that --lower must not accept)
      writeFileSync(join(root, 'src/modules/core/lib/node.ts'), "import { app } from '../../platform/lib/app.js';\nexport const node = app;\n");
      rmSync(join(root, 'src/modules/platform/lib/app.test.ts'));
      const stale = run(root);
      expect(stale.status).toBe(1);
      expect(stale.stdout).toContain('2 stored numbers are higher than the tree');
      expect(stale.stdout).toContain('import\tsrc/modules/core/lib/node.ts\t2 -> 1');
      expect(stale.stdout).toContain('test-mock\tsrc/modules/platform/lib/app.test.ts\t1 -> 0');
      expect(stale.stdout).toContain('node scripts/modules/check-boundaries.mjs --lower');
      expect(run(root, '--lower').status).toBe(0);
      expect(baselineOf(root)).toBe(
        'kind\tfile\tcount\nimport\tsrc/modules/core/lib/node.ts\t1\ntest-import\tsrc/modules/core/lib/node.test.ts\t1\ntest-mock\tsrc/modules/core/lib/node.test.ts\t3\n',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('refuses a baseline it cannot read instead of reading a typo as zero', () => {
    expect(() => parseBaseline('file\tcount\n')).toThrow(/first line/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\t0\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimports\tsrc/a.ts\t1\n')).toThrow(/line 2/);
    expect(() => parseBaseline('kind\tfile\tcount\nimport\tsrc/a.ts\t1\nimport\tsrc/a.ts\t2\n')).toThrow(/repeats/);
    const rowsIn = parseBaseline('kind\tfile\tcount\ntest-mock\tsrc/b.test.ts\t2\nimport\tsrc/a.ts\t1\n');
    expect(renderBaseline(rowsIn)).toBe('kind\tfile\tcount\nimport\tsrc/a.ts\t1\ntest-mock\tsrc/b.test.ts\t2\n');
    expect(compare(new Map([['import\tsrc/a.ts', 1]]), rowsIn)).toEqual({ rises: [], falls: [{ kind: 'test-mock', file: 'src/b.test.ts', stored: 2, now: 0 }] });
  });

  it('the stored baseline matches this checkout, and its import total is the report\'s number', () => {
    const { counts } = countTree(REPO_ROOT);
    const baseline = parseBaseline(readFileSync(join(HERE, 'boundary-baseline.tsv'), 'utf8'));
    const { rises, falls } = compare(counts, baseline);
    expect(rises, 'a count rose: see `node scripts/modules/check-boundaries.mjs`').toEqual([]);
    expect(falls, 'a stored number is stale: run `node scripts/modules/check-boundaries.mjs --lower`').toEqual([]);
    const importTotal = [...counts].filter(([k]) => k.startsWith('import\t')).reduce((n, [, c]) => n + c, 0);
    expect(importTotal).toBe(buildReport(REPO_ROOT).notAllowed);
    expect(KINDS).toEqual(['import', 'test-import', 'test-mock']);
  });
});
