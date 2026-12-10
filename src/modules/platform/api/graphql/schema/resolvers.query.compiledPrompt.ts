/**
 * `compiledPromptProvenance`: the provenance a compiled boot prompt revision recorded, for a caller who may read it.
 *
 * Moved verbatim out of `core`'s `nodeQueries` (resolvers.query.node.ts) (#6153): a compiled boot prompt and its
 * provenance are `platform`'s (`lib/bootPrompt.ts`, `lib/bootCompile/provenance.ts`), and the memory layer imports
 * nothing from the modules above it. The composed `Query` map spreads this map; the field, its gates and its answers
 * are unchanged.
 */
import { type Context, pageArgs, pageEnvelope } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { nodeRevisionsScope } from '../../../../core/api/graphql/schema/resolvers.query.node.js';
import { liveReadSnapshotContext } from '../../../../auth/api/graphql/schema/authorizedTx.js';
import { readCompiledRevision } from '../../../lib/bootCompile/provenance.js';
import { isCompiledBootPrompt } from '../../../lib/bootPrompt.js';
import { Prisma } from '../../../../../generated/prisma/index.js';

export const compiledPromptQueries = {
    /** #2046 P5: provenance belongs to a compiled revision, never its latest derived edge. */
    compiledPromptProvenance: async (
      _: unknown,
      args: { nodeRef: string; revNo: number; limit?: number | null; offset?: number | null },
      ctx: Context,
    ) => ctx.db.$transaction(async (tx) => {
      // One read-only snapshot for admission, revision identity, and pruning observations.
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      const fresh = await liveReadSnapshotContext(ctx, tx);
      const scope = await nodeRevisionsScope(fresh, args.nodeRef);
      if (!scope) return null;
      const node = await tx.node.findUnique({ where: { id: scope.nodeId }, select: { role: true } });
      if (!isCompiledBootPrompt(node)) return null;
      if (!Number.isInteger(args.revNo) || args.revNo < 1) return null;
      // Numbered snapshots are unique by (nodeId, revNo). Unknown snapshot ownership
      // cannot authorize this provenance read, even when the live node is readable.
      const historical = await tx.nodeRevision.findUnique({
        where: { nodeId_revNo: { nodeId: scope.nodeId, revNo: args.revNo } }, select: { memoryId: true },
      });
      if (historical && (!historical.memoryId || !scope.canRead(historical.memoryId))) return null;
      const revision = await readCompiledRevision(tx, scope.nodeId, args.revNo);
      if (!revision) return null;
      const { take, skip } = pageArgs(args);
      const occurrences = revision.provenance.occurrences.slice(skip, skip + Math.min(100, take));
      // Only the requested page's source revision identities are looked up. No source body or
      // related entity object is exposed; recorded IDs/hashes/settings are the compiled artifact.
      const ids = [...new Set(occurrences.map((o) => o.nodeId))];
      const sourceScopes = new Map(await Promise.all(ids.map(async (id) =>
        [id, await nodeRevisionsScope(fresh, id)] as const)));
      const readableIds = ids.filter((id) => sourceScopes.get(id));
      const readableOccurrences = occurrences.filter((o) => sourceScopes.get(o.nodeId));
      const [current, history] = await Promise.all([
        tx.node.findMany({ where: { id: { in: readableIds } }, select: { id: true, revSeq: true } }),
        readableOccurrences.length ? tx.nodeRevision.findMany({
          where: { OR: readableOccurrences.map((o) => ({ nodeId: o.nodeId, revNo: o.revNo })) },
          select: { nodeId: true, revNo: true, memoryId: true },
        }) : Promise.resolve([]),
      ]);
      const currentRevs = new Map(current.map((n) => [n.id, n.revSeq]));
      // Numbered snapshots are unique by (nodeId, revNo); no row-order selection.
      const retained = new Map(history.map((row) => [`${row.nodeId}:${row.revNo}`, row]));
      const pruningStatus = (o: typeof occurrences[number]) => {
        const sourceScope = sourceScopes.get(o.nodeId);
        if (!sourceScope) return null;
        if (currentRevs.get(o.nodeId) === o.revNo) return false;
        const snapshot = retained.get(`${o.nodeId}:${o.revNo}`);
        if (snapshot && (!snapshot.memoryId || !sourceScope.canRead(snapshot.memoryId))) return null;
        return !snapshot;
      };
      const items = occurrences.map((o) => ({
        order: o.order, depth: o.depth, parent: o.parent, kind: o.kind,
        nodeId: o.nodeId, revNo: o.revNo, hash: o.hash,
        replacesNodeId: o.replacesNodeId ?? null,
        position: o.position ? { line: o.position.line, column: o.position.column } : null,
        selection: { rev: o.selection.rev, approved: o.selection.approved, signed: o.selection.signed },
        pruned: pruningStatus(o),
      }));
      return { nodeId: revision.nodeId, revNo: revision.revNo, contentHash: revision.contentHash,
        pruned: revision.pruned, version: revision.provenance.version,
        ...pageEnvelope(items, revision.occurrenceCount, skip) };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead }),
};
