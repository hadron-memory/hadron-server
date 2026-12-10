/**
 * hadron-server#6153: the schema text is in several files, and every schema check reads the list of them
 * (scripts/sdl-part-files.mjs). A part that is not in the list is checked by nobody, so the list must name every
 * `typeDefs.ts` under an `api/graphql/schema` folder, and each must hold a `#graphql` literal.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildSchema } from 'graphql';
import { SDL_PART_FILES } from './sdl-part-files.mjs';
import { movedLinesAreNotAdded } from './check-sdl-spec-citations.mjs';

const REPO = join(__dirname, '..');

function partsInTree(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(join(REPO, dir))) {
    const path = `${dir}/${entry}`;
    if (statSync(join(REPO, path)).isDirectory()) partsInTree(path, out);
    else if (path.endsWith('/api/graphql/schema/typeDefs.ts')) out.push(path);
  }
  return out;
}

describe('the list of schema part files', () => {
  it('names every typeDefs.ts of the tree, and nothing else', () => {
    expect([...SDL_PART_FILES].sort()).toEqual(partsInTree('src').sort());
  });

  it('each part holds one #graphql template literal', () => {
    for (const file of SDL_PART_FILES) {
      const source = readFileSync(join(REPO, file), 'utf8');
      expect(source.split('`#graphql').length - 1, file).toBe(1);
    }
  });

  it('the parts together are one schema; no part defines a type another part defines', async () => {
    const { typeDefs } = await import('../src/composition/api/graphql/schema/typeDefs.js');
    expect(() => buildSchema(typeDefs)).not.toThrow();
  });
});

describe('a line that moved between parts is not an added line (the citation check)', () => {
  const lines = ['  "see cor:acl:040:02"', '  "a new line citing cor:acl:040:03"'];
  const onAdded = [{ line: 1, citation: 'cor:acl:040:02' }, { line: 2, citation: 'cor:acl:040:03' }];
  it('keeps a line the base did not have, in any part', () => {
    expect(movedLinesAreNotAdded(onAdded, lines, new Set(['"see cor:acl:040:02"']))).toEqual([onAdded[1]]);
  });
  it('keeps both when the base had neither', () => {
    expect(movedLinesAreNotAdded(onAdded, lines, new Set())).toEqual(onAdded);
  });
});
