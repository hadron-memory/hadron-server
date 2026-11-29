import { GraphQLError } from 'graphql';
import type { Prisma } from '../../generated/prisma/index.js';
import { requireMemoryWriteAccess, type Context } from '../../api/graphql/schema/resolvers.helpers.js';
import { AssetUploadError, type AssetCallerContextV2 } from './beginAssetUpload.js';

/** Keep an Asset write and its authorization on the same side of a transfer. */
export async function requireCurrentAssetMemoryWrite(
  tx: Prisma.TransactionClient,
  caller: AssetCallerContextV2,
  memoryId: string,
): Promise<{
  id: string; isEncrypted: boolean; organizationId: string | null; ownerUserId: string | null;
  /** #5506: the per-Agent columns, so a door can read the counts-for owner (`countsForOwnerOf`) from this row. */
  userId: string | null; userMemoryOfAgentId: string | null;
}> {
  const rows = await tx.$queryRaw<Array<{
    id: string; is_encrypted: boolean; organization_id: string | null; owner_user_id: string | null;
    user_id: string | null; user_memory_of_agent_id: string | null;
  }>>`
    SELECT id, is_encrypted, organization_id, owner_user_id, user_id, user_memory_of_agent_id FROM memories
    WHERE id = ${memoryId} AND deleted_at IS NULL FOR SHARE
  `;
  const memory = rows[0];
  if (!memory) {
    throw new AssetUploadError('PERMISSION_DENIED', 'caller does not have write access to target memory');
  }
  try {
    await requireMemoryWriteAccess({
      db: tx, userId: caller.userId, appId: caller.appId,
      roles: caller.roles, organizationId: caller.organizationId,
      sessionId: caller.sessionId, impersonation: caller.impersonation,
    } as Context, memoryId);
  } catch (error) {
    if (error instanceof GraphQLError && error.extensions?.code === 'FORBIDDEN') {
      throw new AssetUploadError('PERMISSION_DENIED', 'caller does not have write access to target memory');
    }
    throw error;
  }
  return {
    id: memory.id, isEncrypted: memory.is_encrypted,
    organizationId: memory.organization_id, ownerUserId: memory.owner_user_id,
    userId: memory.user_id, userMemoryOfAgentId: memory.user_memory_of_agent_id,
  };
}
