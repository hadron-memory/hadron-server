/**
 * #6153 — who builds the approval judges, and who calls the approval writer. `core`'s writer
 * (`approveNodeInTransaction`) asks the judges it is given; `platform`'s rules reach it only through
 * `nodeApprovalJudges`, which only the two approval doors build. A new production caller of the writer, or a builder of the
 * judges outside `platform`, is a decision to look at, not a drive-by import: this fails on either.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const srcRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../..');
const repoRoot = resolve(srcRoot, '..');

/** Every production `.ts` file under `src/`: no test file, no test helper folder, no generated code. */
function productionFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['generated', 'test', 'testdata', 'fixtures', '__fixtures__', 'node_modules'].includes(entry.name)) continue;
      productionFiles(path, out);
    } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(path);
    }
  }
  return out;
}

const files = productionFiles(srcRoot).map((path) => ({ path: relative(repoRoot, path), text: readFileSync(path, 'utf8') }));

describe('#6153 — the approval judges and the approval writer', () => {
  it('only platform builds the judges, and only the two approval doors do', () => {
    const importers = files.filter((f) => /from '[^']*\/nodeApprovalJudges\.js'/.test(f.text)).map((f) => f.path);
    expect(importers).toEqual(['src/modules/platform/api/graphql/schema/resolvers.nodeApproval.ts']);
  });

  it('the writer has exactly two production calls, the two doors', () => {
    const calls = files.flatMap((f) => (f.text.match(/\bapproveNodeInTransaction\(/g) ?? []).map(() => f.path))
      .filter((path) => path !== 'src/modules/core/lib/nodeApproval.ts');
    expect(calls).toEqual([
      'src/modules/platform/api/graphql/schema/resolvers.nodeApproval.ts',
      'src/modules/platform/api/graphql/schema/resolvers.nodeApproval.ts',
    ]);
  });

  it('core\'s approval writer imports nothing above core', () => {
    const text = readFileSync(resolve(srcRoot, 'modules/core/lib/nodeApproval.ts'), 'utf8');
    const specifiers = [...text.matchAll(/from '([^']+)'/g)].map((m) => m[1]!);
    expect(specifiers.filter((s) => /\/(platform|proj|team|chatbot|analytics|fed|billing|specs|composition|tools)\//.test(s))).toEqual([]);
  });
});
