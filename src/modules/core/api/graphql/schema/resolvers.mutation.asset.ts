import { projectAuthContext } from '../../../../auth/lib/auth/principalProjection.js';
// assetMutations — extracted from resolvers.ts Mutation (split step 2). No behavior change.
import {
  beginAssetUploadV2,
  type BeginAssetUploadV2Input,
} from '../../../controller/operations/beginAssetUpload.js';
import { completeAssetUpload } from '../../../controller/operations/completeAssetUpload.js';
import {
  createAssetReferenceNode,
  type CreateAssetReferenceNodeInput,
} from '../../../controller/operations/createAssetReferenceNode.js';
import { softDeleteAsset } from '../../../controller/operations/softDeleteAsset.js';
import { setAssetPublicLink } from '../../../lib/asset/publicLink.js';
import type { ActInstruction } from '../../../../platform/lib/auth/instructedAct.js';
import { restoreAsset } from '../../../controller/operations/restoreAsset.js';
import {
  type Context,
  isOrgAdminFor,
} from './resolvers.helpers.js';
import { forbiddenError, unauthenticatedError } from '../../../../../shared/lib/refusals.js';

export const assetMutations = {
    // v2 (spec 006): memory-addressed begin.
    beginAssetUploadV2: async (
      _: unknown,
      { input: wire }: { input: Omit<BeginAssetUploadV2Input, 'memoryId'> & { memoryRef: string } },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      // #5080: the wire name is `memoryRef`; the controller keeps `memoryId`.
      const { memoryRef, ...rest } = wire;
      const input: BeginAssetUploadV2Input = { ...rest, memoryId: memoryRef };
      const ticket = await beginAssetUploadV2(
        ctx.db,
        { ...projectAuthContext(ctx), userId: ctx.userId },
        input,
      );
      return {
        uploadId: ticket.uploadId,
        putUrl: ticket.putUrl,
        putHeaders: ticket.putHeaders,
        expiresAt: ticket.expiresAt.toISOString(),
        storageKey: ticket.storageKey,
        maxSizeBytes: ticket.maxSizeBytes,
        allowedMimeType: ticket.allowedMimeType,
      };
    },

    // Attach an existing asset to the graph as a `reference` node.
    // Impersonation is denied for the same reason as the rest of the
    // asset surface (#876): the ad-hoc caller principal cannot carry
    // ctx.impersonation, and this is a WRITE into the target's memory.
    createAssetReferenceNode: async (
      _: unknown,
      { input }: { input: CreateAssetReferenceNodeInput },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      if (ctx.impersonation) throw forbiddenError();
      return createAssetReferenceNode(
        ctx.db,
        { ...projectAuthContext(ctx), userId: ctx.userId },
        ctx,
        input,
      );
    },

    completeAssetUpload: async (
      _: unknown,
      { input }: { input: { uploadId: string } },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      return completeAssetUpload(
        ctx.db,
        { ...projectAuthContext(ctx), userId: ctx.userId },
        input,
      );
    },

    setAssetPublicLink: async (
      _: unknown,
      { assetRef, enabled, instruction }: { assetRef: string; enabled: boolean; instruction?: ActInstruction | null },
      ctx: Context,
    ) => setAssetPublicLink(ctx, assetRef, enabled, instruction),

    softDeleteAsset: async (
      _: unknown,
      { assetId }: { assetId: string },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      return softDeleteAsset(
        ctx.db,
        { ...projectAuthContext(ctx), userId: ctx.userId },
        { assetId },
        isOrgAdminFor,
      );
    },

    restoreAsset: async (
      _: unknown,
      { assetId }: { assetId: string },
      ctx: Context,
    ) => {
      if (!ctx.userId) throw unauthenticatedError();
      return restoreAsset(
        ctx.db,
        { ...projectAuthContext(ctx), userId: ctx.userId },
        { assetId },
        isOrgAdminFor,
      );
    },

};
