import { checkoutPathExists, readCheckoutFile } from '../localFs/confinedCheckoutPath.js';
import { InvalidRootMemoryError, rootLocForMemory } from '../localFs/loadNodeFromFs.js';
import { join, dirname } from 'path';
import { parse } from 'yaml';
// #6153: keep the builders in core; this re-export preserves the mirror's mock surface.
export { buildNodeFrontmatter } from '../../../../modules/core/lib/nodeFrontmatterBuilders.js';

/**
 * Split a loc into safe path segments. A loc maps directly onto filesystem
 * paths that feed `writeFileSync`, `mkdirSync`, and — critically —
 * `rmSync(recursive)`, so a malformed loc is a real hazard: an empty segment
 * (from `a::b` or a trailing `:`) collapses `'.' + last` to `'.'` and would
 * make the sidecar path resolve to a *parent* directory (a `:` loc resolves to
 * the repo root), turning cleanup into a catastrophic recursive delete; a `..`
 * segment or a segment containing a slash/backslash can escape `localPath` on write.
 *
 * Valid non-root locs never contain empty / `.` / `..` or slash/backslash-bearing segments, so this
 * is defense-in-depth: throw loudly rather than silently write or delete the
 * wrong path. Shared by `nodeFilePath` and `orphanedLegacyPaths` so both reject
 * the same inputs consistently.
 */
function locToSegments(loc: string): string[] {
  const parts = loc.split(':');
  for (const p of parts) {
    // #3264: a `.git` segment (any case) would address repository metadata. No valid loc atom
    // can start with a dot (validateLoc), so this only reaches corrupt or legacy stored data.
    if (p === '' || p === '.' || p === '..' || /[/\\]/.test(p) || p.toLowerCase() === '.git') {
      throw new Error(
        `Unsafe loc "${loc}": empty, '.', '..', '.git', or path-separator segments are not allowed`,
      );
    }
  }
  return parts;
}

/**
 * On-disk path for a node's markdown file. Parents and leaves use the
 * identical rule — a node with children is written as `<seg>.md` *beside* its
 * `<seg>/` folder (no `README.md`), so a node's path never changes when it
 * gains or loses children (no git-rename churn). Children land in the sibling
 * folder naturally because they write their own `<seg>/<childSeg>.md`. The
 * empty-loc root node maps to the repo-root `README.md`.
 *
 *   srv:msg:010:02     → <root>/srv/msg/010/02.md
 *   srv:msg:010:02:04  → <root>/srv/msg/010/02/04.md   (child lands in 02/)
 *   ''                 → <root>/README.md
 *
 * Throws on a malformed loc (empty / `.` / `..` or path-separator segment) — see `locToSegments`.
 */
export function nodeFilePath(localPath: string, loc: string, memoryUrn?: string): string {
  // Compound legacy memories can still export ordinary non-root nodes;
  // only a valid single slug identifies a root README (#1228).
  let rootLoc: string | undefined;
  if (memoryUrn) {
    try { rootLoc = rootLocForMemory(memoryUrn); } catch (err) {
      if (!(err instanceof InvalidRootMemoryError)) throw err;
    }
  }
  if (loc === '' || loc === rootLoc) {
    const hadronRoot = join(localPath, '.hadron', 'README.md');
    return checkoutPathExists(localPath, hadronRoot) ? hadronRoot : join(localPath, 'README.md');
  }
  return join(localPath, ...locToSegments(loc)) + '.md';
}

/**
 * The legacy on-disk locations a node may still occupy from the old export
 * format, to be removed when re-exporting in the new layout:
 *   - the old parent file `<...loc>/README.md`
 *   - the old edge sidecar dir `<parent>/.<lastSeg>/`
 *
 * Removing the sidecar is mandatory, not cosmetic: the importer gives a
 * sidecar `edges.yaml` *precedence* over frontmatter `nodes:`
 * (`loadNodeFromFs`), so a leftover sidecar would mask freshly-exported
 * edges. Callers pass only non-empty locs (the empty-loc root is handled
 * separately and must never be treated as orphaned).
 *
 * Throws on a malformed loc — `locToSegments` guards the sidecar path, which would
 * otherwise collapse onto a parent dir. Callers clean `sidecar` only through
 * `removeLegacySidecar` (#3264), never recursively.
 */
export function orphanedLegacyPaths(
  localPath: string,
  loc: string,
): { readme: string; sidecar: string } {
  const parts = locToSegments(loc);
  const last = parts[parts.length - 1];
  return {
    readme: join(localPath, ...parts, 'README.md'),
    sidecar: join(localPath, ...parts.slice(0, -1), '.' + last),
  };
}

/**
 * The node id recorded in an on-disk file's frontmatter, or null when the file
 * is absent, carries no frontmatter, or carries no `id`.
 *
 * This is the mirror's answer to "whose file is this?" — the question that has
 * to be asked before DELETING a path (#1095). A move mirror runs after its
 * transaction commits, so by the time it removes the loc a node vacated, some
 * other node may already have been created there and mirrored its own file to
 * that exact path. Removing it blind would erase a live node from the repo and
 * let the next repo-wins sync act on the absence. A null answer is deliberately
 * NOT treated as a match: an id-less file was written by a human or another
 * tool, and is not the mirror's to delete either.
 */
export function readNodeFileId(mdPath: string, checkoutRoot = dirname(mdPath)): string | null {
  if (!checkoutPathExists(checkoutRoot, mdPath)) return null;
  try {
    const existing = readCheckoutFile(checkoutRoot, mdPath);
    // Tolerate CRLF (Windows / git core.autocrlf) as well as LF.
    const fmMatch = existing.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) return null;
    const meta = parse(fmMatch[1]);
    if (meta && typeof meta === 'object' && !Array.isArray(meta)) {
      const id = (meta as Record<string, unknown>).id;
      return typeof id === 'string' ? id : null;
    }
  } catch (err) {
    if ((err as { code?: string }).code === 'UNSAFE_PATH' || (err as { code?: string }).code === 'ELOOP') throw err;
    // Malformed frontmatter — we cannot claim the file, so we don't.
  }
  return null;
}

/**
 * Carry over frontmatter keys the exporter doesn't manage (`urn`, `author`)
 * from an existing on-disk file, so rewriting a node doesn't drop fields a
 * human or another tool added. No-op when the file doesn't exist yet.
 */
export function preserveUnmanagedFrontmatter(
  frontmatter: Record<string, unknown>,
  mdPath: string,
  checkoutRoot = dirname(mdPath),
): void {
  if (!checkoutPathExists(checkoutRoot, mdPath)) return;
  try {
    const existing = readCheckoutFile(checkoutRoot, mdPath);
    // Tolerate CRLF (Windows / git core.autocrlf) as well as LF.
    const fmMatch = existing.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!fmMatch) return;
    // parse() yields null for empty frontmatter and a scalar/array for
    // malformed YAML; only a plain object is safe to index.
    const existingMeta = parse(fmMatch[1]);
    if (existingMeta && typeof existingMeta === 'object') {
      for (const key of ['urn', 'author']) {
        const val = (existingMeta as Record<string, unknown>)[key];
        if (val != null && frontmatter[key] == null) {
          frontmatter[key] = val;
        }
      }
    }
  } catch (err) {
    if ((err as { code?: string }).code === 'UNSAFE_PATH' || (err as { code?: string }).code === 'ELOOP') throw err;
    // Malformed existing frontmatter — nothing to preserve.
  }
}
