/**
 * #1632 S2b-2 (hrn:node:hadronmemory.com:specs:cor:dmo:130:08, :02, :03; cor:aut:040:06) — the server-hosted signing
 * ceremony's logic, below the HTTP routes (`src/modules/core/api/signingCeremonyRoutes.ts`).
 *
 * Two passkey assertions, two single-use DB ceremonies (never a JWT):
 *
 *  1. PROOF (`SIGN_PROOF`). `openProofCeremony` mints a ceremony for this browser whose challenge is bound to the
 *     request id AND the ceremony id, so a proof opened for one request proves nothing at another. The assertion
 *     over it (`proveForSigning`) names the viewer: the credential's OWNER, never the authenticator's userHandle.
 *     Only then does anything about the node leave the server, and only if the viewer may read it and, when the
 *     request names a signer, is that person. The proof ceremony is spent either way a success lands; a refusal
 *     rolls everything back, so nothing is half-spent.
 *  2. SIGN (`SIGN`). A proven, eligible viewer gets ONE signing ceremony, bound once to them (the ceremony binding
 *     CHECK) and to this request by its challenge: SHA-256 of the v3 payload bytes. A new proof in the same
 *     browser retires the earlier signing ceremony. `completeSigning` consumes it and completes the request in the
 *     SAME transaction, so every refusal rolls back the consume, the signature, the counter and the end state.
 *
 * #6153: this is the half of the ceremony about WHAT is signed (the request, the node, who may read and write its
 * memory, the approval hash), moved here from `auth/lib/signing/signingCeremony.ts`. Proving who signs stays there:
 * every statement on `passkey_ceremonies` and `passkey_credentials` is `auth`'s operation, called from here in the
 * same place of the same transaction (decision D5: a module calls an in-transaction operation of a module below).
 *
 * Every refusal that could tell a stranger something is the one `CeremonyRefused`. Eligibility is rechecked at
 * completion and decline under the locks (writer of the memory, named signer, open, unencrypted, unchanged).
 */
import type { Prisma, PrismaClient } from '../../../../generated/prisma/index.js';
import type { Context } from '../../api/graphql/schema/resolvers.helpers.js';
import { isMemoryReadableCached, requireMemoryWriteAccess } from '../../api/graphql/schema/resolvers.helpers.js';
import { lockAuthorityAnchors } from '../../../auth/lib/auth/authorityAnchors.js';
import { computeApprovalHash } from '../approvalHash.js';
import { approvalFieldsOf } from '../nodeApproval.js';
import { locateIncludeTags } from '../includes/parseIncludeTags.js';
import { decideCeremonyAssertion } from '../../../auth/lib/passkeys/ceremony.js';
import type { AssertionParts } from '../../../auth/lib/signing/verify.js';
import { signatureChallenge } from '../../../auth/lib/signing/challenge.js';
import {
  CeremonyRefused, liveSigningCeremony, openSigningCeremonyInTransaction, spendSigningCeremonyInTransaction, verifySigningProof,
} from '../../../auth/lib/signing/signingCeremony.js';
import { signaturePayloadBytes } from './payload.js';
import {
  completeSigningRequestInTransaction, declineSigningRequestInTransaction, effectiveRequestState, SigningRefusal,
} from './requests.js';
import { lineDiff, type DiffLine } from './lineDiff.js';
import { safeNodeUrnV2 } from '../../../../shared/lib/urnEmit.js';
import { loadSignatureStatuses } from './status.js';

/** A context for the shared access gates, run on the transaction's own client (never a second pool connection). */
async function gateContext(tx: Prisma.TransactionClient, userId: string): Promise<Context | null> {
  const user = await tx.user.findFirst({ where: { id: userId, deletedAt: null }, select: { id: true, roles: true } });
  return user ? ({ db: tx, userId: user.id, roles: user.roles } as unknown as Context) : null;
}

/** Whether `userId` may write `memoryId` (the signer policy, `maySignInMemory`), asked on `tx`. */
const mayWriteIn = (tx: Prisma.TransactionClient) => async (userId: string, memoryId: string): Promise<boolean> => {
  try {
    await requireMemoryWriteAccess({ db: tx, userId, roles: [] } as unknown as Context, memoryId);
    return true;
  } catch {
    return false;
  }
};

export interface CeremonyView {
  node: { urn: string; title: string; abstract: string | null; contentSegments: Array<{ text: string; include: boolean }> };
  revision: number;
  requester: { name: string; via: string | null };
  expiresAt: string;
  namedSigner: boolean;
  previous: null | { revision: number; kept: false } | { revision: number; kept: true; diff: { title: DiffLine[]; abstract: DiffLine[]; content: DiffLine[] } };
}

export type ProofResult =
  | { outcome: 'open'; view: CeremonyView; canSign: boolean; /** Server-chosen browser nonce for the route's cookie; never sent in the body. */ sessionNonce?: string }
  | { outcome: 'ended'; state: string };

/** The content as a list of segments, each include tag its own flagged segment: tags are shown, never expanded. */
function contentSegments(content: string | null): Array<{ text: string; include: boolean }> {
  if (!content) return [];
  let tags: Array<{ index: number; raw: string }> = [];
  try { tags = locateIncludeTags(content); } catch { tags = []; }
  const out: Array<{ text: string; include: boolean }> = [];
  let at = 0;
  for (const t of tags) {
    if (t.index > at) out.push({ text: content.slice(at, t.index), include: false });
    out.push({ text: t.raw, include: true });
    at = t.index + t.raw.length;
  }
  if (at < content.length) out.push({ text: content.slice(at), include: false });
  return out;
}

async function previousSigned(
  tx: Prisma.TransactionClient, nodeId: string, memoryId: string, requestId: string,
  now: { name: string; abstract: string | null; content: string | null },
): Promise<CeremonyView['previous']> {
  // The baseline is the newest signature that still VERIFIES under the shared status policy: a record that fails
  // verification (a forged row, an unverifiable v1 record) is never shown as "the last signed text".
  const statuses = await loadSignatureStatuses(tx, [nodeId]);
  const verified = (statuses.get(nodeId)?.signatures ?? []).filter((s) => s.signingRequestId !== requestId);
  verified.sort((x, y) => y.verifiedAt.getTime() - x.verifiedAt.getTime() || (x.id < y.id ? 1 : -1));
  const last = verified[0];
  if (!last) return null;
  const rev = await tx.nodeRevision.findFirst({
    where: { nodeId, revNo: last.revision, OR: [{ memoryId: null }, { memoryId }] },
    select: { name: true, abstract: true, content: true },
  });
  // The text was deliberately deleted (history cleared), or lived in a memory this reader may not see.
  if (!rev) return { revision: last.revision, kept: false };
  return {
    revision: last.revision, kept: true,
    diff: { title: lineDiff(rev.name, now.name), abstract: lineDiff(rev.abstract, now.abstract), content: lineDiff(rev.content, now.content) },
  };
}

async function requesterOf(tx: Prisma.TransactionClient, r: { requesterUserId: string | null; requesterAppId: string | null; requesterWorkerId: string | null }) {
  const [user, app, worker] = await Promise.all([
    r.requesterUserId ? tx.user.findUnique({ where: { id: r.requesterUserId }, select: { handle: true } }) : null,
    r.requesterAppId ? tx.app.findUnique({ where: { id: r.requesterAppId }, select: { name: true } }) : null,
    r.requesterWorkerId ? tx.worker.findUnique({ where: { id: r.requesterWorkerId }, select: { name: true } }) : null,
  ]);
  return { name: user?.handle ?? app?.name ?? 'someone', via: worker?.name ?? null };
}

/**
 * The proof step. Verifies the assertion over the request-bound proof challenge OUTSIDE any transaction, then in one
 * transaction: anchors the user, spends the proof ceremony, rechecks read access and the named-signer match, and
 * only then builds the projection and (when the viewer may sign) mints the one signing ceremony. Anything that fails
 * throws `CeremonyRefused` and rolls back, so a refusal spends nothing and moves no counter.
 */
export async function proveForSigning(db: PrismaClient, a: {
  requestId: string; ceremonyId: string; browserNonceHash: string;
  credentialId: Buffer; assertion: AssertionParts; rpId: string; origins: string[];
}): Promise<ProofResult> {
  const { ownerId, verified } = await verifySigningProof(db, a);

  try {
    return await db.$transaction(async (tx) => {
      await lockAuthorityAnchors(tx, [{ kind: 'user', id: ownerId }], 'exclusive');
      const ctx = await gateContext(tx, ownerId);
      if (!ctx) throw new CeremonyRefused();
      const decided = await decideCeremonyAssertion(tx, { ceremonyId: a.ceremonyId, browserNonceHash: a.browserNonceHash, purpose: 'SIGN_PROOF', verified });
      if (!decided || decided.ownerId !== ownerId) throw new CeremonyRefused();

      const row = await tx.signingRequest.findUnique({ where: { id: a.requestId }, include: { node: { select: { memoryId: true, deletedAt: true } } } });
      if (!row || row.node.deletedAt) throw new CeremonyRefused();
      const memoryId = row.node.memoryId;
      // Read access, then the named-signer match: both before any content, both the same refusal as an unknown id.
      if (!(await isMemoryReadableCached(ctx, memoryId))) throw new CeremonyRefused();
      if (row.namedSignerId && row.namedSignerId !== ownerId) throw new CeremonyRefused();

      const state = effectiveRequestState(row, new Date((await tx.$queryRaw<Array<{ now: Date }>>`SELECT hadron_signing_now() AS now`)[0].now));
      if (state !== 'open') return { outcome: 'ended' as const, state: state.toUpperCase() };

      const node = await tx.node.findFirst({ where: { id: row.nodeId, memoryId, deletedAt: null }, select: { loc: true, name: true, abstract: true, content: true } });
      const memory = await tx.memory.findUnique({ where: { id: memoryId }, select: { urn: true, isEncrypted: true } });
      if (!node || !memory || memory.isEncrypted) return { outcome: 'ended' as const, state: 'STALE' };
      // The text shown is the text hashed. A change would already have staled the request; this is the belt to that brace.
      if (computeApprovalHash(approvalFieldsOf(node, null)) !== row.approvalHash) return { outcome: 'ended' as const, state: 'STALE' };

      const view: CeremonyView = {
        node: { urn: safeNodeUrnV2(memory.urn, node.loc), title: node.name, abstract: node.abstract, contentSegments: contentSegments(node.content) },
        revision: row.revision,
        requester: await requesterOf(tx, row),
        expiresAt: row.expiresAt.toISOString(),
        namedSigner: row.namedSignerId !== null,
        previous: await previousSigned(tx, row.nodeId, memoryId, row.id, node),
      };
      const canSign = await mayWriteIn(tx)(ownerId, memoryId);
      if (!canSign) return { outcome: 'open' as const, view, canSign: false };

      // `auth` mints the one signing ceremony, bound to a fresh server-chosen browser value and to this request by its
      // challenge, and retires this browser's earlier one. The challenge is built where it was: between the two.
      const { sessionNonce } = await openSigningCeremonyInTransaction(tx, {
        browserNonceHash: a.browserNonceHash, userId: ownerId,
        challenge: () => signatureChallenge(signaturePayloadBytes(row.payloadVersion, { nodeId: row.nodeId, approvalHash: row.approvalHash, requestId: row.id })),
      });
      return { outcome: 'open' as const, view, canSign: true, sessionNonce };
    });
  } catch (e) {
    if (e instanceof CeremonyRefused) throw e;
    if (e instanceof SigningRefusal) throw new CeremonyRefused();
    throw e;
  }
}

/**
 * `/challenge`: the signing challenge of the ONE live signing ceremony this proof minted, read back and never
 * minted again. It answers only for the browser that holds it and only while the ceremony's challenge still names THIS
 * request; anything else is the one refusal. Nothing here proves or changes anything.
 */
export async function currentSigningChallenge(db: PrismaClient, a: { requestId: string; browserNonceHash: string; rpId: string }): Promise<{
  ceremonyId: string; challenge: string; rpId: string; allowCredentials: string[];
}> {
  const row = await db.signingRequest.findUnique({ where: { id: a.requestId } });
  if (!row) throw new CeremonyRefused();
  let challenge: Buffer;
  try { challenge = signatureChallenge(signaturePayloadBytes(row.payloadVersion, { nodeId: row.nodeId, approvalHash: row.approvalHash, requestId: row.id })); }
  catch { throw new CeremonyRefused(); }
  const live = await liveSigningCeremony(db, { browserNonceHash: a.browserNonceHash, challenge, rpId: a.rpId });
  return { ceremonyId: live.ceremonyId, challenge: challenge.toString('base64url'), rpId: a.rpId, allowCredentials: live.allowCredentials };
}

/** Lock and check a SIGN ceremony for this request and browser, spend it, and return who it was bound to. */
async function spendSigningCeremony(
  tx: Prisma.TransactionClient, a: { requestId: string; ceremonyId: string; browserNonceHash: string },
): Promise<{ signerId: string; memoryId: string }> {
  const row = await tx.signingRequest.findUnique({ where: { id: a.requestId }, include: { node: { select: { memoryId: true } } } });
  if (!row) throw new CeremonyRefused();
  // `auth` takes the signer's user anchor, locks the ceremony, checks it is bound to this request by its challenge
  // (built under those locks, where it was) and consumes it (#3737 lock order: `auth/lib/signing/signingCeremony.ts`).
  const { signerId } = await spendSigningCeremonyInTransaction(tx, {
    ceremonyId: a.ceremonyId, browserNonceHash: a.browserNonceHash,
    challenge: () => signatureChallenge(signaturePayloadBytes(row.payloadVersion, { nodeId: row.nodeId, approvalHash: row.approvalHash, requestId: row.id })),
  });
  return { signerId, memoryId: row.node.memoryId };
}

/**
 * Complete: the signing assertion, in the SAME transaction as the ceremony's consume (a refusal rolls back the
 * consume, the signature, the counter and the end state). A ceremony problem is `CeremonyRefused`; everything the
 * completion itself refuses stays a typed `SigningRefusal` for the route to map.
 */
export async function completeSigning(db: PrismaClient, a: {
  requestId: string; ceremonyId: string; browserNonceHash: string; credentialId: Buffer; assertion: AssertionParts;
}): Promise<void> {
  await db.$transaction(async (tx) => {
    const { signerId, memoryId } = await spendSigningCeremony(tx, a);
    await completeSigningRequestInTransaction(tx, a.requestId, {
      memoryId, signerId, credentialId: a.credentialId, assertion: a.assertion, mayWrite: mayWriteIn(tx),
    });
  });
}

/** Decline: the proven signer's own signing ceremony turns the request down. */
export async function declineSigning(db: PrismaClient, a: { requestId: string; ceremonyId: string; browserNonceHash: string }): Promise<void> {
  await db.$transaction(async (tx) => {
    const { signerId, memoryId } = await spendSigningCeremony(tx, a);
    await declineSigningRequestInTransaction(tx, a.requestId, { memoryId, signerId, mayWrite: mayWriteIn(tx) });
  });
}
