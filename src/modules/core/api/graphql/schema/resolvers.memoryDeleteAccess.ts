import type { Memory } from '../../../../../generated/prisma/index.js';
import { requireOrgAction } from '../../../../auth/lib/auth/orgAction.js';
import { isInstallMemoryRow } from '../../../lib/auth/installMemoryRow.js';
import { forbiddenError } from '../../../../../shared/lib/refusals.js';
import { memoryAccessRules } from '../../../lib/auth/memoryAccessRules.js';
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
    // spec 047: a user-owned memory is deletable only by its owner.
    if (authCtx.userId !== current.ownerUserId) {
      throw forbiddenError('Forbidden: only the owner can delete this memory');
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
