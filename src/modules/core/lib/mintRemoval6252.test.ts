import { readdir, readFile } from 'node:fs/promises';
import { resolve, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

// Compatibility fields and their schema must remain until their clients move.
// A new reader of retained mint records outside these files would revive minting.
const allowed = new Set([
  'composition/api/graphql/schema/typeDefs.ts',
  'modules/core/api/graphql/schema/branchNodeFields.ts',
  'modules/core/api/graphql/schema/resolvers.nodeApproval.ts',
  'modules/platform/api/graphql/schema/installMemory.ts',
  'modules/platform/api/graphql/schema/resolvers.inheritedNode.ts',
  'modules/specs/api/graphql/schema/resolvers.specDocument.ts',
]);
const mintReference = /mintedAt|minted_at|mintStatus|NodeMintStatus|mintMemoryNodes|mintSpecCorpus|beforeNodesMinted|mintedSpecPermanence|restoreUnretireGuard|requireMinted|requireUnminted/;

describe('#6252 mint-removal fence', () => {
  it('keeps mint references within the compatibility allowlist', async () => {
    const root = resolve(process.cwd(), 'src');
    const offenders: string[] = [];
    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name !== 'test' && entry.name !== '__fixtures__' && entry.name !== 'generated') await walk(resolve(dir, entry.name));
        } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
          const path = resolve(dir, entry.name);
          const name = relative(root, path).split(sep).join('/');
          if (!allowed.has(name) && mintReference.test(await readFile(path, 'utf8'))) offenders.push(name);
        }
      }
    }
    await walk(root);
    expect(offenders.sort()).toEqual([]);
  });
});
