/**
 * `renderRunNode`: the prompt a runnable node assembles to, for a caller who may read it.
 *
 * Moved verbatim out of `core`'s `nodeQueries` (resolvers.query.node.ts) (#6153): assembling a run prompt is
 * `platform`'s (`lib/runNodeRender.ts`), and the memory layer imports nothing from the modules above it. The composed
 * `Query` map spreads this map; the field, its gates and its answers are unchanged.
 */
import { type Context, isMemoryReadableCached, loadMemoryUrn } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { GraphQLError } from 'graphql';
import { NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import { assembleRunNodePrompt } from '../../../lib/runNodeRender.js';
import { chargeRequestServed } from '../../../../core/lib/includes/resolveNodeContent.js';
import { compileTemplate } from '../../../../core/lib/includes/template.js';
import { decryptNodesBatch } from '../../../../core/lib/nodeCrypto.js';
import { edgeRunOrder } from '../../../../core/lib/edgeOrder.js';
import { foreignIncludeReader } from '../../../../core/lib/includes/foreignIncludeReader.js';
import { recordNodeUsage, toUsageNodeRefs } from '../../../../analytics/lib/usageRecorder.js';
import { resolveNodeRefForCaller } from '../../../../core/api/graphql/schema/resolvers.nodeRefAccess.js';

export const runNodeQueries = {
    /**
     * #818 — render a run node WITHOUT executing it: the GraphQL twin of
     * `hadron_run_action`, which despite the name executes nothing. It loads
     * the node, resolves its dependency edges, and renders with `args`.
     *
     * `runTask` covers the EXECUTE half; nothing exposed the render half, so
     * there was no way to ask "what would this render to?" — needed for a
     * `task run --dry-run`, for reading an action's assembled instructions
     * when the CALLER is the executor, and for debugging template/dependency
     * resolution without side effects.
     *
     * A QUERY, not a mutation (the issue left this open): it is
     * side-effect-free. Unlike the MCP tool it records NO `action-run`
     * UsageEvent — metering a preview would inflate the ledger with actions
     * nobody took. It DOES record `read` events (#1061) for the run node and
     * every dependency inlined into the bundle: not being an execution says
     * nothing about whether content was returned, and it was.
     *
     * Assembles with `assembleRunNodePrompt` — the SAME function `runTask`
     * executes (Mustache via compileTemplate; flow-routing edges skipped),
     * and since #863 the one the MCP run tools call too. A preview that
     * disagrees with the run is worse than none (#858 review, Codex P1).
     */
    renderRunNode: async (
      _: unknown,
      { nodeRef, args }: { nodeRef: string; args?: Record<string, unknown> | null },
      ctx: Context,
    ) => {
      let nodeId: string;
      try {
        ({ id: nodeId } = await resolveNodeRefForCaller(ctx, nodeRef));
      } catch (e) {
        // Genuine miss → NOT_FOUND; a malformed ref propagates as itself.
        if (e instanceof NodeNotFoundError) {
          throw new GraphQLError('Node not found', {
            extensions: { code: 'NODE_NOT_FOUND' },
          });
        }
        throw e;
      }
      const node = await ctx.db.node.findFirst({
        where: { id: nodeId, deletedAt: null },
        include: {
          // #858 review (Codex P2): exclude edges whose TARGET is a tombstone.
          // deleteNode soft-deletes and promises the row drops out of every
          // read surface, but it leaves the edges intact — so an unfiltered
          // include would let a preview resurrect removed instructions. Also
          // skips soft-deleted EDGE rows, which revision-restore can leave
          // behind and every other edge surface excludes.
          outgoingEdges: {
            where: { deletedAt: null, target: { deletedAt: null } },
            include: { target: true },
            // #2967 — run resolution order (cor:dmo:060:03): priority, loc, id; the same
            // order as the MCP run feeder, so a preview predicts the run.
            orderBy: edgeRunOrder(),
          },
        },
      });
      // Denied and missing share one message — no existence oracle.
      const denied = () =>
        new GraphQLError('Node not found', { extensions: { code: 'NODE_NOT_FOUND' } });
      if (!node) throw denied();
      if (!(await isMemoryReadableCached(ctx, node.memoryId))) throw denied();

      // Decrypt the node AND its referenced targets — an encrypted memory
      // would otherwise render ciphertext into the bundle. A dangling edge can
      // still carry a null target defensively (PR #858 review, Copilot).
      type RunEdge = (typeof node.outgoingEdges)[number];
      const liveEdges: RunEdge[] = node.outgoingEdges.filter((e) => e.target != null);
      await decryptNodesBatch(ctx.db, [node, ...liveEdges.map((e) => e.target)] as never);

      // Only inline a referenced node the caller may actually READ. An edge
      // can point across memories (#781), and the bundle must not become a
      // way to read a foreign node's content through a dependency link.
      const visibleEdges: RunEdge[] = [];
      for (const edge of liveEdges) {
        if (await isMemoryReadableCached(ctx, edge.target!.memoryId)) visibleEdges.push(edge);
      }

      // #1061 — a render returns the node's assembled content, so it counts as
      // a read of the run node AND of every dependency inlined into the bundle.
      // Collected from the assembler's own `onTargetInlined` hook rather than
      // from `visibleEdges`: the assembler ALSO skips routing edges and
      // empty-content targets (PR #1062 review — Codex P2, Copilot), so
      // recording the gate's output would count reads for content that never
      // crossed the boundary. Recorded AFTER assembly, so a compileTemplate
      // failure records nothing at all.
      //
      // This resolver deliberately records no `action-run` event — see the doc
      // comment — but that is about metering an execution, not about node
      // reads, which did happen.
      const inlined: unknown[] = [];

      // #858 review (Codex P1): assemble with the SAME function runTask
      // executes — Mustache via compileTemplate, routing edges skipped — not
      // the legacy MCP bundle, which does a literal replaceAll and inlines
      // every edge. A preview that disagrees with the run is worse than none.
      // #4689: foreign URN includes resolve under the caller's own read access (cor:dmo:150:04).
      const foreignReader = foreignIncludeReader(ctx.db, ctx);
      const bundle = await assembleRunNodePrompt(
        { ...node, outgoingEdges: visibleEdges } as never,
        args,
        {
          memoryUrnOf: (memoryId: string) =>
            loadMemoryUrn(ctx, memoryId).then((u: string | null) => u ?? memoryId),
          // #40: each compiled piece is served, so it counts toward the request's aggregate.
          compileTemplate: (content: string, data: Record<string, unknown> | null, memoryId: string) =>
            compileTemplate(content, data, memoryId, ctx.db, {}, undefined, { foreignReader }).then(text => chargeRequestServed(ctx, content, text)),
          // visibleEdges was already filtered through this caller's read gate.
          includeTarget: target => !!target,
          onTargetInlined: (target) => inlined.push(target),
        },
      );
      recordNodeUsage(ctx.db, 'read', toUsageNodeRefs([node, ...inlined]), ctx);
      return bundle;
    },
};
