/**
 * #5506 (gate condition 2 and the fail-closed condition): every door that judges the `assetBytes` limit takes its owner from the ONE
 * counts-for function (`countsFor.ts`), so a door left on the stored owner is red here and not silently wrong. The inventory is read from
 * the code, not from the issue's list: every call site of the asset helpers and every file that asks the key with an owner it names.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const withoutComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? (f === 'generated' ? [] : walk(p)) : [p];
});
const production = walk('src').map((p) => p.split(sep).join('/'))
  .filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts') && !p.startsWith('src/test/'));
const src = (p: string) => withoutComments(readFileSync(p, 'utf8'));

/**
 * Calls (not definitions) of each helper, per file. A new call site changes these counts, so its author decides here. The inventory is
 * deliberate: if this fails after a refactor that only moved or reformatted a call, update the map.
 */
const HELPER_CALLS: Record<string, Record<string, number>> = {
  'src/controller/operations/beginAssetUpload.ts': { checkAssetBytesHeadroom: 2 },
  'src/controller/operations/completeAssetUpload.ts': { requireAssetBytesHeadroom: 1 },
  'src/controller/operations/restoreAsset.ts': { requireAssetBytesHeadroom: 1 },
  'src/lib/runner/tools/storeTools.ts': { checkAssetBytesHeadroom: 1, lockMemoryOwner: 1, requireAssetBytesHeadroom: 1 },
  'src/lib/asset/ownerBytes.ts': { lockMemoryOwner: 1, requireAssetBytesHeadroom: 1 },
};
const HELPERS = ['checkAssetBytesHeadroom', 'requireAssetBytesHeadroom', 'lockMemoryOwner'];

describe('#5506 every door judges assetBytes through the counts-for owner', () => {
  it('the call sites of the asset helpers are exactly the listed ones', () => {
    const found: Record<string, Record<string, number>> = {};
    for (const p of production) {
      const s = src(p);
      for (const h of HELPERS) {
        const n = (s.match(new RegExp(`(?<!\\bfunction\\s+)\\b${h}\\s*\\(`, 'g')) ?? []).length;
        if (n) (found[p] ??= {})[h] = n;
      }
    }
    expect(found).toEqual(HELPER_CALLS);
  });

  it('every requireAssetBytesHeadroom call passes the counts-for owner (countsForOwnerOf, or lockMemoryOwner\'s owner)', () => {
    let calls = 0;
    for (const p of Object.keys(HELPER_CALLS)) {
      for (const m of src(p).matchAll(/(?<!\bfunction\s+)\brequireAssetBytesHeadroom\s*\(\s*\w+\s*,\s*([^,]+),/g)) {
        calls++;
        expect(m[1].trim(), p).toMatch(/^(countsForOwnerOf\(\w+\)|owner)$/);
      }
    }
    expect(calls).toBe(4); // CONTROL: the scan reaches every call
    // Where the argument is `owner`, it is the one lockMemoryOwner returned in that function.
    expect(src('src/lib/runner/tools/storeTools.ts')).toMatch(/const \{ found, owner \} = await lockMemoryOwner\(/);
    expect(src('src/lib/asset/ownerBytes.ts')).toMatch(/const \{ found, owner \} = await lockMemoryOwner\(/);
  });

  it('no file builds a stored-owner ref for the limit: memoryOwnerRef is gone and the doors call no ownerRefOf', () => {
    for (const p of production) expect(src(p), p).not.toMatch(/\bmemoryOwnerRef\b/);
    for (const p of Object.keys(HELPER_CALLS)) expect(src(p), p).not.toMatch(/\bownerRefOf\(/);
  });

  it('lockMemoryOwner and the asset write gate select both per-Agent columns, and lockMemoryOwner decides through countsForOwnerOf', () => {
    const owner = src('src/lib/asset/ownerBytes.ts');
    expect(owner).toMatch(/SELECT organization_id, owner_user_id, user_id, user_memory_of_agent_id FROM memories/);
    expect(owner).toMatch(/countsForOwnerOf\(\{/);
    const gate = src('src/controller/operations/assetMemoryWriteGate.ts');
    expect(gate).toMatch(/user_id, user_memory_of_agent_id FROM memories/);
    expect(gate).toMatch(/userMemoryOfAgentId: memory\.user_memory_of_agent_id/);
  });

  it('only the listed files ask the assetBytes key with an owner they name themselves, and the transfer names the counts-for receiver', () => {
    const asks = production.filter((p) => /key:\s*'assetBytes'/.test(src(p))).sort();
    expect(asks).toEqual(['src/api/graphql/schema/resolvers.mutation.memoryTransfer.ts', 'src/lib/asset/ownerBytes.ts']);
    const transfer = src('src/api/graphql/schema/resolvers.mutation.memoryTransfer.ts');
    expect(transfer.match(/owner: receivingCountsForOwner\(/g)).toHaveLength(2); // the dry run's advisory read and the apply
    expect(transfer).toMatch(/countsForOwnerOf\(\{/);
  });

  it('the count uses the SQL form of the same rule on the `memories o` alias; nodeBytes alone stays on the stored owner', () => {
    const keys = src('src/lib/ownerLimits/keys.ts');
    expect(keys.match(/\$\{countedFor\(owner\)\}/g)).toHaveLength(3); // nodes on-demand, nodes totals, assetBytes
    const assetBytes = keys.slice(keys.indexOf('assetBytes: {'), keys.indexOf('nodeBytes: {'));
    expect(assetBytes).toMatch(/JOIN memories o ON o\.id = a\.memory_id\s+WHERE \$\{countedFor\(owner\)\}/);
    const nodeBytes = keys.slice(keys.indexOf('nodeBytes: {'));
    expect(nodeBytes).toMatch(/\$\{ownedBy\(owner\)\}/);
  });
});
