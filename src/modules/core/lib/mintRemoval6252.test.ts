import { readdir, readFile } from 'node:fs/promises';
import { resolve, relative, sep, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// #6253 emptied the allowlist #6252 kept for the compatibility fields: no non-test source file may read a retained
// mint record or name a removed mint field. A new reader would revive minting. The columns stay until #6254.
const allowed = new Set<string>();
const mintReference = /mintedAt|minted_at|mintStatus|NodeMintStatus|mintMemoryNodes|mintSpecCorpus|beforeNodesMinted|mintedSpecPermanence|restoreUnretireGuard|requireMinted|requireUnminted/;

describe('#6252 mint-removal fence', () => {
  it('leaves no mint reference in any non-test source file', async () => {
    const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
    const offenders: string[] = [];
    async function walk(dir: string): Promise<void> {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        // Test helpers, fixtures and generated Prisma declarations retain historical records.
        if (entry.isDirectory()) {
          if (entry.name !== 'test' && entry.name !== '__fixtures__' && entry.name !== 'generated') await walk(resolve(dir, entry.name));
        } else if (entry.isFile() && /\.(?:[cm]?js|tsx?|graphql)$/.test(entry.name) && !/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) {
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
