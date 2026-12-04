import type { PrismaClient } from '../../generated/prisma/index.js';
import { randomBytes, createHash } from 'node:crypto';
import { mergeUsers as consolidate, type MergeUsersArgs } from '../../modules/auth/controller/operations/mergeUsers.js';

/** Synthetic pre-approved proof for tests of pre-existing transfer behavior, not auth tests. */
export async function approvedMergeProof(db: PrismaClient, sourceUserId: string, targetUserId: string, requestedBy = targetUserId): Promise<string> {
  const proof = randomBytes(32).toString('hex');
  const at = new Date();
  await db.userMergeConsent.create({ data: {
    proofHash: createHash('sha256').update(proof).digest('hex'), sourceUserId, targetUserId,
    requestedBy, createdAt: at, expiresAt: new Date(at.getTime() + 900_000),
    sourceLoginAt: at, sourceLoginMethod: 'email', targetLoginAt: at, targetLoginMethod: 'email',
  } });
  return proof;
}

/** Supply an admin executor when old bookkeeping tests omit an actor, plus the consent prerequisite. */
export async function mergeUsers(db: PrismaClient, args: MergeUsersArgs) {
  const actorUserId = args.actorUserId ?? (await db.user.create({ data: { roles: ['ADMIN'] } })).id;
  return consolidate(db, { ...args, actorUserId, consentProof: args.consentProof ?? await approvedMergeProof(db, args.sourceUserId, args.targetUserId, actorUserId) });
}
