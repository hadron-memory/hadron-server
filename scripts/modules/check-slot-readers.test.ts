/**
 * #6153: the slot-reader check. An entry point that can read a slot of a module's register loads the composition by
 * a static import. Fixture trees pin what counts as reaching a reader and what counts as loading the composition.
 *
 * NO TEST HERE READS THE REAL TREE, for the reason `check-boundaries.test.ts` gives: this suite runs in the required
 * `test` job and the check itself is a workflow step that is not a required check.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { slotReach } from './check-slot-readers.mjs';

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

  it('loading the register without reading a slot is not a read', () => {
    const r = reach({ 'scripts/a.ts': "import { coreNeeds } from '../src/modules/core/needs.js';\nconsole.log(typeof coreNeeds);\n" });
    expect(r.reaching).toEqual([]);
  });
});
