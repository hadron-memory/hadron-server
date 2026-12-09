/**
 * #6153: the slot-reader check. An entry point that can read a slot of a module's register loads the composition by
 * a static import. Fixture trees pin what counts as reaching a reader and what counts as loading the composition.
 *
 * NO TEST HERE READS THE REAL TREE'S OUTCOME, for the reason `check-boundaries.test.ts` gives: this suite runs in the
 * required `test` job and the check itself is a workflow step that is not a required check. The one exception reads
 * only the launch surfaces, to pin that the server's own entry is among the launched files (see 'the real tree').
 */
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchedFiles, slotReach } from './check-slot-readers.mjs';

const roots: string[] = [];
function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'slot-readers-'));
  roots.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

/** A register, a reader of it, a caller of the reader, and the composition that fills it. */
const BASE = {
  'src/shared/lib/needs.ts': 'export function defineNeeds(m: string, d: object) { return { use: (s: string) => () => {}, each: (s: string) => [], provide() {} }; }\n',
  'src/modules/core/needs.ts': "import { defineNeeds } from '../../shared/lib/needs.js';\nexport const coreNeeds = defineNeeds('core', { ask: { required: true } });\nexport type Removal = { id: string };\n",
  'src/modules/core/lib/removal.ts': "import { coreNeeds } from '../needs.js';\nexport async function assertMayRemove() { await coreNeeds.use('ask')(); }\nexport function unrelated() { return 1; }\n",
  'src/modules/core/lib/door.ts': "import { assertMayRemove } from './removal.js';\nexport async function removeMemory() { await assertMayRemove(); }\nexport const NAME = 'door';\n",
  'src/composition/hooks.ts': "import { coreNeeds } from '../modules/core/needs.js';\ncoreNeeds.provide();\n",
};
const reach = (files: Record<string, string>) => slotReach(fixture({ ...BASE, ...files }));

describe('what the check finds in a tree', () => {
  it('the registers (`defineNeeds`), the declarations that read a slot, and the entry points', () => {
    const r = reach({
      'scripts/a.ts': 'console.log(1);\n',
      'prisma/seed.ts': 'console.log(2);\n',
      'src/modules/core/jobs/sweep.ts': "export function sweep() {}\nif (isProcessEntry(import.meta.url)) sweep();\n",
      'scripts/a.test.ts': "import { removeMemory } from '../src/modules/core/lib/door.js';\nawait removeMemory();\n",
    });
    expect(r.registers).toEqual(['src/modules/core/needs.ts#coreNeeds']);
    expect(r.readers).toEqual(['src/modules/core/lib/removal.ts#assertMayRemove']);
    expect(r.entries).toEqual(['prisma/seed.ts', 'scripts/a.ts', 'src/modules/core/jobs/sweep.ts']);
    expect(r.reaching).toEqual([]);
    expect(r.uncomposed).toEqual([]);
  });

  it('`each` on a register is a read too; `provide` is not, and neither is `use` on something that is no register', () => {
    const r = reach({
      'src/modules/core/lib/more.ts': "import { coreNeeds } from '../needs.js';\nexport function all() { return coreNeeds.each('ask'); }\nexport function fill() { coreNeeds.provide(); }\nconst other = { use: () => 1 };\nexport function notOne() { return other.use(); }\n",
    });
    expect(r.readers).toEqual(['src/modules/core/lib/more.ts#all', 'src/modules/core/lib/removal.ts#assertMayRemove']);
  });
});

describe('an entry point that can reach a reader', () => {
  it('is named when it does not load the composition, with the chain that reaches the reader', () => {
    const r = reach({ 'scripts/delete.ts': "import { removeMemory } from '../src/modules/core/lib/door.js';\nasync function main() { await removeMemory(); }\nmain();\n" });
    expect(r.uncomposed).toEqual(['scripts/delete.ts']);
    expect(r.reaching[0].path).toEqual([
      'scripts/delete.ts#<top>', 'scripts/delete.ts#main', 'src/modules/core/lib/door.ts#removeMemory', 'src/modules/core/lib/removal.ts#assertMayRemove',
    ]);
  });

  it('is fine when it imports the composition statically, directly or through a file it imports statically', () => {
    const direct = reach({ 'scripts/delete.ts': "import '../src/composition/hooks.js';\nimport { removeMemory } from '../src/modules/core/lib/door.js';\nawait removeMemory();\n" });
    expect(direct.reaching.map((x) => [x.entry, x.composed])).toEqual([['scripts/delete.ts', true]]);
    expect(direct.uncomposed).toEqual([]);
    const through = reach({
      'scripts/setup.ts': "import '../src/composition/hooks.js';\nexport const ready = true;\n",
      'scripts/delete.ts': "import { ready } from './setup.js';\nimport { removeMemory } from '../src/modules/core/lib/door.js';\nif (ready) await removeMemory();\n",
    });
    expect(through.uncomposed).toEqual([]);
  });

  it('is named when it loads the composition only by a later `import()`: the slot may be read before that', () => {
    const r = reach({ 'scripts/delete.ts': "import { removeMemory } from '../src/modules/core/lib/door.js';\nawait removeMemory();\nawait import('../src/composition/hooks.js');\n" });
    expect(r.uncomposed).toEqual(['scripts/delete.ts']);
  });

  it('is reached through an `import()` of the reader, through a re-export and through a namespace import', () => {
    const lazy = reach({ 'scripts/a.ts': "const { removeMemory } = await import('../src/modules/core/lib/door.js');\nawait removeMemory();\n" });
    expect(lazy.uncomposed).toEqual(['scripts/a.ts']);
    const reexport = reach({
      'src/modules/core/index.ts': "export { removeMemory } from './lib/door.js';\n",
      'scripts/a.ts': "import { removeMemory } from '../src/modules/core/index.js';\nawait removeMemory();\n",
    });
    expect(reexport.uncomposed).toEqual(['scripts/a.ts']);
    const namespace = reach({ 'scripts/a.ts': "import * as door from '../src/modules/core/lib/door.js';\nawait door.removeMemory();\n" });
    expect(namespace.uncomposed).toEqual(['scripts/a.ts']);
  });
});

describe('a read of a slot, however the register is reached', () => {
  it('through a namespace import of the register\'s file', () => {
    const r = reach({ 'scripts/a.ts': "import * as needs from '../src/modules/core/needs.js';\nawait needs.coreNeeds.use('ask')();\n" });
    expect(r.readers).toContain('scripts/a.ts#<top>');
    expect(r.uncomposed).toEqual(['scripts/a.ts']);
  });

  it('through an alias or a destructuring of the register', () => {
    const alias = reach({ 'scripts/a.ts': "import { coreNeeds } from '../src/modules/core/needs.js';\nconst n = coreNeeds;\nawait n.use('ask')();\n" });
    expect(alias.uncomposed).toEqual(['scripts/a.ts']);
    const destructured = reach({ 'scripts/a.ts': "import { coreNeeds } from '../src/modules/core/needs.js';\nconst { use } = coreNeeds;\nawait use('ask')();\n" });
    expect(destructured.uncomposed).toEqual(['scripts/a.ts']);
  });

  it('filling or listing a register is not a read, through a namespace either', () => {
    const r = reach({
      'scripts/a.ts': "import * as needs from '../src/modules/core/needs.js';\nimport { coreNeeds } from '../src/modules/core/needs.js';\nneeds.coreNeeds.provide();\nconsole.log(coreNeeds.providers(), coreNeeds.unfilled(), coreNeeds.clearForTests());\n",
    });
    expect(r.reaching).toEqual([]);
  });
});

describe('what counts as loading the composition: only an import that is really executed', () => {
  const READ = "import { removeMemory } from '../src/modules/core/lib/door.js';\nawait removeMemory();\n";
  const WITH_EXPORT = { 'src/composition/hooks.ts': "import { coreNeeds } from '../modules/core/needs.js';\ncoreNeeds.provide();\nexport type Marker = 1;\nexport function provideAll() {}\n" };
  const composed = (head: string) => reach({ ...WITH_EXPORT, 'scripts/a.ts': `${head}\n${READ}` }).reaching.map((x) => x.composed);

  it('a bare import does, and an import of which a name is used as a value does', () => {
    expect(composed("import '../src/composition/hooks.js';")).toEqual([true]);
    expect(composed("import { provideAll } from '../src/composition/hooks.js';\nprovideAll();")).toEqual([true]);
    expect(composed("import * as hooks from '../src/composition/hooks.js';\nhooks.provideAll();")).toEqual([true]);
  });

  it('an import whose names are all types does not: the compiler erases it', () => {
    expect(composed("import { type Marker } from '../src/composition/hooks.js';\nconst m: Marker = 1;\nconsole.log(m);")).toEqual([false]);
    expect(composed("import type { Marker } from '../src/composition/hooks.js';\nconst m: Marker = 1;\nconsole.log(m);")).toEqual([false]);
  });

  it('an import whose names are never used as values does not: the compiler erases that too', () => {
    expect(composed("import { provideAll } from '../src/composition/hooks.js';")).toEqual([false]);
    expect(composed("import { provideAll } from '../src/composition/hooks.js';\ntype P = typeof provideAll;\nconst p: P | null = null;\nconsole.log(p);")).toEqual([false]);
  });

  it('a link in the middle of the chain is held to the same rule', () => {
    const through = (setup: string) => reach({
      ...WITH_EXPORT, 'scripts/setup.ts': setup,
      'scripts/a.ts': `import { ready } from './setup.js';\nconsole.log(ready);\n${READ}`,
    }).reaching.map((x) => x.composed);
    expect(through("import '../src/composition/hooks.js';\nexport const ready = true;\n")).toEqual([true]);
    expect(through("import { type Marker } from '../src/composition/hooks.js';\nexport const ready = true;\nexport type M = Marker;\n")).toEqual([false]);
    expect(through("export * from '../src/composition/hooks.js';\nexport const ready = true;\n")).toEqual([true]);
    expect(through("export { provideAll } from '../src/composition/hooks.js';\nexport const ready = true;\n")).toEqual([true]);
    expect(through("export type { Marker } from '../src/composition/hooks.js';\nexport const ready = true;\n")).toEqual([false]);
    expect(through("export { type Marker } from '../src/composition/hooks.js';\nexport const ready = true;\n")).toEqual([false]);
  });

  it('a JavaScript file is not compiled, so an import it never uses still runs', () => {
    const r = reach({
      ...WITH_EXPORT,
      'scripts/a.mjs': "import { provideAll } from '../src/composition/hooks.js';\nimport { removeMemory } from '../src/modules/core/lib/door.js';\nawait removeMemory();\n",
    });
    expect(r.reaching.map((x) => [x.entry, x.composed])).toEqual([['scripts/a.mjs', true]]);
  });
});

const READ_AT_TOP = "import { removeMemory } from './modules/core/lib/door.js';\nawait removeMemory();\n";

describe('the files the repository itself launches are entry points', () => {
  const MAIN = { 'src/main.ts': READ_AT_TOP, 'src/tool.ts': READ_AT_TOP, 'src/built.ts': READ_AT_TOP, 'src/mentioned.ts': READ_AT_TOP };

  it('a file handed to tsx or node in package.json, a Dockerfile, a shell script or a workflow; dist/x.js is src/x.ts', () => {
    const r = reach({
      ...MAIN,
      'package.json': JSON.stringify({ scripts: { dev: 'tsx watch src/main.ts', start: 'node dist/built.js' } }),
      'scripts/start.sh': '#!/bin/sh\nexec node --import tsx src/tool.ts\n',
      '.github/workflows/x.yml': "on:\n  pull_request:\n    paths:\n      - 'src/mentioned.ts'\njobs: {}\n",
    });
    expect(r.launched).toEqual(['src/built.ts', 'src/main.ts', 'src/tool.ts']);
    expect(r.uncomposed).toEqual(['src/built.ts', 'src/main.ts', 'src/tool.ts']);
    // A path a filter merely mentions is not launched, and a file of `src/` nobody launches is no entry point.
    expect(r.entries).not.toContain('src/mentioned.ts');
  });

  it('a launched file that imports the composition is fine', () => {
    const r = reach({
      'src/main.ts': "import './composition/hooks.js';\nimport { removeMemory } from './modules/core/lib/door.js';\nawait removeMemory();\n",
      'Dockerfile': 'FROM node\nCMD ["node", "--import", "tsx", "src/main.ts"]\n',
    });
    expect(r.launched).toEqual(['src/main.ts']);
    expect(r.reaching.map((x) => [x.entry, x.composed])).toEqual([['src/main.ts', true]]);
  });

  // Each launcher below is the only one in its tree: no package.json script names the same file.
  it.each([
    ['CMD in exec form', 'FROM node:22\nCMD ["node", "dist/main.js"]\n'],
    ['ENTRYPOINT in exec form', 'FROM node:22\nENTRYPOINT ["node","--enable-source-maps","dist/main.js"]\n'],
    ['ENTRYPOINT with the file in CMD', 'FROM node:22\nENTRYPOINT ["node"]\nCMD ["dist/main.js"]\n'],
    ['a later stage, after a line continuation', 'FROM node:22 AS build\nCMD ["true"]\nFROM node:22\nENTRYPOINT [ \\\n  "node" ]\nCMD [ "dist/main.js" ]\n'],
  ])('a Dockerfile %s launches its file, and a launched reader that does not load the composition fails the check', (_, dockerfile) => {
    const r = reach({ 'src/main.ts': READ_AT_TOP, 'Dockerfile': dockerfile });
    expect(r.launched).toEqual(['src/main.ts']);
    expect(r.uncomposed).toEqual(['src/main.ts']);
  });

  it('an ENTRYPOINT of one stage is not read with the CMD of another', () => {
    // A `node` image would run a script CMD itself (its own entrypoint), so the later stage is another image.
    const r = reach({ 'src/main.ts': READ_AT_TOP, 'Dockerfile': 'FROM node:22 AS build\nENTRYPOINT ["node"]\nFROM alpine:3\nCMD ["dist/main.js"]\n' });
    expect(r.launched).toEqual([]);
  });

  it('a compose file\'s command, in YAML flow form', () => {
    const r = reach({ 'src/main.ts': READ_AT_TOP, 'docker-compose.yaml': 'services:\n  api:\n    image: node:22\n    command: [node, dist/main.js]\n' });
    expect(r.launched).toEqual(['src/main.ts']);
    expect(r.uncomposed).toEqual(['src/main.ts']);
  });

  // #6273 blind P2: forms the first pattern did not recognise, so they reached neither `launched` nor `unresolved`.
  it.each([
    ['a ./ prefix', { 'package.json': JSON.stringify({ scripts: { start: 'node ./dist/main.js' } }) }],
    ['an absolute path in the image', { 'Dockerfile': 'FROM node:22\nCMD ["node", "/app/dist/main.js"]\n' }],
    ['`node .`, through package.json `main`', { 'package.json': JSON.stringify({ main: 'dist/main.js', scripts: { start: 'node .' } }) }],
    ['a path with no extension', { 'package.json': JSON.stringify({ scripts: { start: 'node dist/main' } }) }],
    ['a compose block sequence', { 'compose.yaml': 'services:\n  api:\n    command:\n      - node\n      - "dist/main.js"\n' }],
    ['a script CMD on a node image, which runs it with node', { 'Dockerfile': 'FROM node:22-alpine\nCMD ["dist/main.js"]\n' }],
    ['a stage that inherits an earlier stage\'s ENTRYPOINT', { 'Dockerfile': 'FROM node:22 AS base\nENTRYPOINT ["node"]\nFROM base\nCMD ["dist/main.js"]\n' }],
  ])('%s launches its file', (_, files) => {
    const r = reach({ 'src/main.ts': READ_AT_TOP, ...files });
    expect(r.unresolved).toEqual([]);
    expect(r.launched).toEqual(['src/main.ts']);
    expect(r.uncomposed).toEqual(['src/main.ts']);
  });

  it('a path under a root the check cannot know is matched by its longest tail, from the root or beside the launcher', () => {
    const r = reach({
      'src/main.ts': READ_AT_TOP,
      'src/tools/a.ts': READ_AT_TOP,
      'src/tools/b.ts': READ_AT_TOP,
      'scripts/lane/helper.mjs': 'console.log(1);\n',
      'scripts/lane/run.sh': '#!/bin/sh\nhere=$(cd "$(dirname "$0")" && pwd)\nnode "$here/helper.mjs"\nnode "$(dirname -- "$0")/helper.mjs" --x\nnode "${ROOT}/src/tools/a.ts"\n',
      'scripts/lane/compose.yaml': 'services:\n  m:\n    command: [node, /mock/helper.mjs]\n    volumes:\n      - ./helper.mjs:/mock/helper.mjs:ro\n',
      'Dockerfile': 'FROM node:22\nWORKDIR /app\nCMD ["node", "/app/src/tools/b.ts"]\n',
      'package.json': JSON.stringify({ scripts: { start: 'node $ROOT/dist/main.js' } }),
    });
    expect(r.unresolved).toEqual([]);
    expect(r.launched).toEqual(['scripts/lane/helper.mjs', 'src/main.ts', 'src/tools/a.ts', 'src/tools/b.ts']);
  });

  it('a launch the check cannot resolve is named as unresolved: a variable, a path outside the tree, `node .` with no `main`', () => {
    const r = reach({
      'package.json': JSON.stringify({ scripts: { here: 'node .', var: 'node --enable-source-maps "$ENTRY"', away: 'node /opt/other/run.js' } }),
    });
    expect(r.launched).toEqual([]);
    expect(r.unresolved).toEqual([
      { surface: 'package.json', target: '.' },
      { surface: 'package.json', target: '$ENTRY' },
      { surface: 'package.json', target: '/opt/other/run.js' },
    ]);
  });

  it('what is no launch of a file is not read as one: an inline script, a version query, a word in prose', () => {
    const r = reach({
      'Dockerfile': 'FROM node:22\nHEALTHCHECK CMD ["node", "-e", "fetch(\'http://x/ready\')"]\n',
      'package.json': JSON.stringify({ scripts: { v: 'node --version', p: 'node -p 1+1' } }),
      '.github/workflows/x.yml': 'jobs:\n  t:\n    name: set up node 22\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          node-version: 22\n',
    });
    expect(r.launched).toEqual([]);
    expect(r.unresolved).toEqual([]);
  });

  it('a launch target that names no file of the tree is returned, not dropped', () => {
    const r = reach({ 'package.json': JSON.stringify({ scripts: { start: 'node dist/gone.js', tool: 'tsx scripts/missing.ts' } }) });
    expect(r.launched).toEqual([]);
    expect(r.unresolved).toEqual([{ surface: 'package.json', target: 'dist/gone.js' }, { surface: 'package.json', target: 'scripts/missing.ts' }]);
  });
});

describe('the real tree', () => {
  // The one test that reads the real tree, and it reads only the launch surfaces: if the server's own entry stopped
  // being read off them, every launch form the check depends on would be in doubt, and no fixture would show it.
  it('launches the server\'s entry, src/composition/index.ts', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const { launched } = launchedFiles(root, { has: (f: string) => existsSync(join(root, f)) });
    expect([...launched]).toContain('src/composition/index.ts');
  });
});

describe('an entry point that cannot reach a reader is left alone', () => {
  // `boot.ts` reads a slot in its top-level code, so merely loading it is a read.
  const BOOT = { 'src/modules/core/lib/boot.ts': "import { assertMayRemove } from './removal.js';\nexport type Boot = { id: string };\nexport const READY = true;\nvoid assertMayRemove();\n" };

  it('a type-only import loads nothing, while a value import of the same file runs its top-level code', () => {
    const typeOnly = reach({ ...BOOT, 'scripts/a.ts': "import type { Boot } from '../src/modules/core/lib/boot.js';\nconst x: Boot = { id: '1' };\nconsole.log(x);\n" });
    expect(typeOnly.reaching).toEqual([]);
    const value = reach({ ...BOOT, 'scripts/a.ts': "import { READY } from '../src/modules/core/lib/boot.js';\nconsole.log(READY);\n" });
    expect(value.uncomposed).toEqual(['scripts/a.ts']);
    expect(value.reaching[0].path).toEqual(['scripts/a.ts#<top>', 'src/modules/core/lib/boot.ts#<top>', 'src/modules/core/lib/removal.ts#assertMayRemove']);
  });

  it('importing a file with a reader and using only something else of it is not a read', () => {
    const r = reach({ 'scripts/a.ts': "import { unrelated } from '../src/modules/core/lib/removal.js';\nconsole.log(unrelated());\n" });
    expect(r.reaching).toEqual([]);
    const constant = reach({ 'scripts/a.ts': "import { NAME } from '../src/modules/core/lib/door.js';\nconsole.log(NAME);\n" });
    expect(constant.reaching).toEqual([]);
  });

  it('loading the register\'s file without touching the register is not a read; mentioning the register is (it may be an alias)', () => {
    const loaded = reach({ 'scripts/a.ts': "import '../src/modules/core/needs.js';\nconsole.log(1);\n" });
    expect(loaded.reaching).toEqual([]);
    const mentioned = reach({ 'scripts/a.ts': "import { coreNeeds } from '../src/modules/core/needs.js';\nconsole.log(typeof coreNeeds);\n" });
    expect(mentioned.uncomposed).toEqual(['scripts/a.ts']);
  });
});

describe('a default export', () => {
  it('is reached through a default import, whether it is a named function or an expression', () => {
    const fn = reach({
      'src/modules/core/lib/run.ts': "import { assertMayRemove } from './removal.js';\nexport default async function run() { await assertMayRemove(); }\n",
      'scripts/a.ts': "import run from '../src/modules/core/lib/run.js';\nawait run();\n",
    });
    expect(fn.uncomposed).toEqual(['scripts/a.ts']);
    const expr = reach({
      'src/modules/core/lib/run.ts': "import { assertMayRemove } from './removal.js';\nexport default { go: () => assertMayRemove() };\n",
      'scripts/a.ts': "import runner from '../src/modules/core/lib/run.js';\nawait runner.go();\n",
    });
    expect(expr.uncomposed).toEqual(['scripts/a.ts']);
  });
});

describe('a tree whose files can be imported by another name than a relative path', () => {
  it('is refused: an alias would hide imports from the check', () => {
    expect(() => reach({ 'package.json': JSON.stringify({ imports: { '#lib/*': './src/*' } }) })).toThrow(/imports. map/);
    expect(() => reach({ 'tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@/*': ['src/*'] } } }) })).toThrow(/sets `paths`/);
  });
});
