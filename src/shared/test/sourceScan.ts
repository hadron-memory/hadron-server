/**
 * Shared helpers for the static "door inventory" tests (#5434 `countsForDoors5434.test.ts`, #5506 `assetBytesDoors5506.test.ts`), which read
 * the production source and pin which files call what. #5542 item 1: they used to walk `'src'` relative to the process's working
 * directory and each carried its own copy of `withoutComments`. The tree is now resolved from this file's own location, so a run from
 * another directory scans the same files, and an empty or missing scan names this helper and the directory instead of letting an
 * inventory compare `{}` against `{}` and pass.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HELPER = 'src/shared/test/sourceScan.ts';
/** The repository root: this file is `<root>/src/test/sourceScan.ts`. */
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** `src` with line and block comments removed, so a comment that names a helper is not a call of it. */
export const withoutComments = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

const walk = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? (f === 'generated' ? [] : walk(p)) : [p];
});

/**
 * Every production TypeScript file under `src`, as repo-relative `src/...` paths with forward slashes (no test files, nothing under
 * `src/test/`, nothing generated). Throws, naming this helper and the directory it scanned, when the scan finds nothing.
 */
export function productionFiles(): string[] {
  const dir = join(ROOT, 'src');
  let all: string[];
  try {
    all = walk(dir);
  } catch (err) {
    throw new Error(`${HELPER}: cannot scan ${dir}: ${(err as Error).message}`);
  }
  const files = all.map((p) => relative(ROOT, p).split(sep).join('/'))
    .filter((p) => p.endsWith('.ts') && !p.endsWith('.test.ts') && !/^src\/(?:modules\/[^/]+|shared|composition|tools\/gh)\/test\//.test(p));
  if (files.length === 0) throw new Error(`${HELPER}: no production files under ${dir}; the scan is not reading the source tree`);
  return files;
}

/** The text of a repo-relative path from {@link productionFiles} (or any `src/...` path). A missing file names the path and this helper. */
export function readSource(repoPath: string): string {
  try {
    return readFileSync(join(ROOT, repoPath), 'utf8');
  } catch (err) {
    throw new Error(`${HELPER}: cannot read ${repoPath}: ${(err as Error).message}`);
  }
}

/** {@link readSource} with comments removed. */
export const readCode = (repoPath: string): string => withoutComments(readSource(repoPath));
