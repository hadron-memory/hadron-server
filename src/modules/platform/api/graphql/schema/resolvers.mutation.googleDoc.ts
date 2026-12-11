/**
 * `exportNodeToGoogleDoc`: writes a node's content to a Google Doc through the caller's own Drive connection.
 *
 * Moved verbatim out of `core`'s `nodeMutations` (resolvers.mutation.node.ts) (#6153): mailbox and Drive connections
 * are `platform`'s, and the memory layer imports nothing from the modules above it. The composed `Mutation` map
 * spreads this map; the field, its gates and its answers are unchanged.
 */
import { type Context, getAccessibleMemoryIds, requireCallerIdentity } from '../../../../core/api/graphql/schema/resolvers.helpers.js';
import { mapToolDriveFile, runOwnedEmailOperation } from './resolvers.helpers.connection.js';
import { GraphQLError } from 'graphql';
import { NodeNotFoundError } from '../../../../../shared/lib/entityRef/errors.js';
import type { ToolDriveFile } from '../../../lib/emailClient.js';
import { decryptNodeFields, getMemoryEncryptionInfo } from '../../../../core/lib/nodeCrypto.js';
import { resolveNodeContent } from '../../../../core/lib/includes/resolveNodeContent.js';
import { resolveNodeRefForCaller } from '../../../../core/api/graphql/schema/resolvers.nodeRefAccess.js';
import { sessionKeyCache } from '../../../../core/lib/sessionKeyCache.js';

export const googleDocMutations = {
    // #749 — export a node's markdown as a NEW Google Doc via the drive
    // capability tool. Reads the node (same gate as nodeExport: accessible
    // memory, decrypted content, content falls back to `# name`), then runs
    // the owner-only `create-doc` operation on the caller's drive
    // connection (create-doc has no ConnectionGrant scope mapping, so App /
    // headless callers are denied fail-closed — decision 2, #749). The doc
    // is always NEW: the tool's drive.file scope cannot touch existing
    // files, and no update surface exists.
    exportNodeToGoogleDoc: async (
      _: unknown,
      {
        nodeRef,
        connectionRef,
        folderId,
        title,
      }: { nodeRef: string; connectionRef: string; folderId?: string | null; title?: string | null },
      ctx: Context,
    ) => {
      requireCallerIdentity(ctx);
      let nodeId: string;
      try {
        ({ id: nodeId } = await resolveNodeRefForCaller(ctx, nodeRef));
      } catch (e) {
        if (e instanceof NodeNotFoundError) {
          throw new GraphQLError('Node not found', { extensions: { code: 'NODE_NOT_FOUND' } });
        }
        throw e;
      }
      const node = await ctx.db.node.findUnique({ where: { id: nodeId } });
      if (!node || node.deletedAt) {
        throw new GraphQLError('Node not found', { extensions: { code: 'NODE_NOT_FOUND' } });
      }
      const accessibleIds = await getAccessibleMemoryIds(ctx);
      if (!accessibleIds.includes(node.memoryId)) {
        // Denied and not-found are indistinguishable on purpose (nodeById parity).
        throw new GraphQLError('Node not found', { extensions: { code: 'NODE_NOT_FOUND' } });
      }
      // A locked encrypted node must be a typed refusal, never a silent
      // ciphertext export — decryptNodesBatch's leave-as-ciphertext posture
      // would ship the encrypted blob to Google as "markdown" (PR-751 Codex
      // review). Require the key, then decryptNodeFields does the work.
      const memEncInfo = await getMemoryEncryptionInfo(ctx.db, node.memoryId);
      if (memEncInfo.isEncrypted && !sessionKeyCache.getByMemoryId(node.memoryId)) {
        throw new GraphQLError(
          `SESSION_EXPIRED: memory ${node.memoryId} is encrypted but no active session key is available.`,
          { extensions: { code: 'SESSION_EXPIRED', memoryId: node.memoryId } },
        );
      }
      decryptNodeFields(node, memEncInfo);
      // A Google Doc is a read for a human: includes resolve with the exporter's
      // access (cor:dmo:150:03); variables stay as stored, as before.
      const exported = await resolveNodeContent(ctx, node, { mode: 'includes', surface: 'export' });
      const markdown = exported && exported.trim().length > 0 ? exported : `# ${node.name}`;

      const { file } = await runOwnedEmailOperation<{ file: ToolDriveFile }>(ctx, connectionRef, 'create-doc', {
        title: title?.trim() || node.name,
        markdown,
        folderId: folderId ?? undefined,
      });
      return mapToolDriveFile(file);
    },
};
