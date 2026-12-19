import type { Memory } from '../../../../../generated/prisma/index.js';
import { requireOrgAction } from '../../../../auth/lib/auth/orgAction.js';
import { isInstallMemoryRow } from '../../../lib/auth/installMemoryRow.js';
import { GraphQLError } from 'graphql';
import { forbiddenError } from '../../../../../shared/lib/refusals.js';
import { memoryAccessRules } from '../../../lib/auth/memoryAccessRules.js';
import { platformAdminActsOnUserOwnedMemory } from '../../../lib/auth/platformAdminMemoryActs.js';
import type { Context } from './resolvers.helpers.js';

/** #5688: the deleteMemory authorization, shared with the caller's capability field. */
export async function requireMemoryDeleteAccess(authCtx: Context, current: Memory): Promise<void> {
  if (isInstallMemoryRow(current)) {
    // #2044, R45: whoever manages the App (its owner, an OWNER-role member,
    // an org admin) deletes its install memory by hand, also after the App
    // was soft-deleted. Not content access: the record is all this opens.
    if (!(await memoryAccessRules().installedRow.fencedAudience({ ctx: authCtx, row: current })).delete) {
      throw forbiddenError('Forbidden: only whoever manages the App can delete its install memory');
    }
    return;
  }
  if (current.class === 'personal' || current.class === 'private') {
    if (!authCtx.userId || current.userId !== authCtx.userId) {
      throw forbiddenError(`Forbidden: only the owner can delete a ${current.class} memory`);
    }
  } else if (current.ownerUserId !== null) {
    // spec 047: a user-owned memory is deletable only by its owner, and (#1734) by a platform admin acting as themselves.
    if (authCtx.userId !== current.ownerUserId && !platformAdminActsOnUserOwnedMemory(authCtx, current)) {
      throw forbiddenError('Forbidden: only its owner or a platform admin can delete this memory');
    }
  } else {
    // Org-owned (the XOR CHECK guarantees ownerUserId is null here ⇒ org is
    // set); assert it explicitly rather than fall back to an empty org id.
    if (current.organizationId === null) {
      throw new Error('Invariant: org-owned memory has no organizationId');
    }
    // Grant-model gate (design:grant-model P2a) — was requireOrgRole(ADMIN).
    await requireOrgAction(authCtx, current.organizationId, 'memory.delete');
  }
}

/** The post-gate refusal shared with deleteMemory; install memories are the exception. */
export function isUndeletableSystemMemory(memory: Memory): boolean {
  return memory.class === 'system' && !isInstallMemoryRow(memory);
}

/**
 * #7052 (cor:api:260:01): the refusal for deleting an Agent's system memory, raised on purpose, so it carries its own code and its
 * message reaches the client; a plain Error would be masked as INTERNAL_SERVER_ERROR. Both throw sites (the resolver, after the
 * authorization, and `deleteMemoryInTx`, again under the row lock) use this one function.
 */
export function undeletableSystemMemoryError(): GraphQLError {
  return new GraphQLError('Cannot delete an agent system memory directly. Delete the owning agent instead.', {
    extensions: { code: 'BAD_USER_INPUT' },
  });
}
