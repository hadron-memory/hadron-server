/**
 * The node and the edge as the node operations and the file mirror pass them around (hadron-server#6153: moved here
 * from the composition's index.d.ts, which re-exports them; a node is core's idea).
 */
export interface Node {
  id: string;
  memoryId: string;
  loc: string;
  isLink: boolean;
  nodeType: string;
  data: import('../../generated/prisma/index.js').Prisma.JsonValue;
  name: string;
  alias: string | null;
  description: string | null;
  /** Paragraph-length summary. Spec 031. */
  abstract: string | null;
  /** Spec 032 — fingerprint of `content` at the time `abstract` was authored.
   *  Read-tools compare against `computeContentHash(content)` to detect stale
   *  abstracts. System-managed; never accepted from caller input. */
  abstractOriginHash: string | null;
  content: string | null;
  contentHash: string | null;
  tokens: number | null;
  tags: string[];
  ownerRepo: string | null;
  isRunnable: boolean | null;
  isPlaceholder: boolean;
  objectType: string | null;
  createdAt: string;
  updatedAt: string;
  outgoingEdges: Edge[];
  incomingEdges: Edge[];
}

export interface Edge {
  id: string;
  source: Node;
  target: Node;
  label: string;
}
