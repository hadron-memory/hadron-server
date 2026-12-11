/**
 * The destination of a node write (#6153: moved down from `platform/lib/grants/writeGrant.ts`). It names a loc and a verb of
 * `core`'s node write door, so the type is `core`'s, and `core`'s write gates name it without importing `platform`.
 */

/**
 * What a node write is about to do and where. Passed by the node write door (`writeNodeCore`) and by the run write pre-check; no
 * other verb names one, which is what keeps delete, move, edge and settings writes out of reach. `upsert` is create-or-update.
 */
export interface WriteDestination {
  loc: string;
  verb: 'create' | 'update' | 'upsert';
}
