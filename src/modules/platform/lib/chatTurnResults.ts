import type { Prisma } from '../../../generated/prisma/index.js';
import type { EncryptionKey } from '../../../shared/lib/crypto.js';
import { isAuthenticatedDataEnvelope } from '../../core/lib/nodeCrypto.js';

/**
 * #1418: a memory being encrypted clears the plaintext stored answers of its chats' server-owned turns and judges
 * (`chat_turns.result`, written while the memory was not encrypted). An answer already sealed under the memory's key (a
 * turn that ran after the flag flipped) is kept. The rows, their states and message ids stay, so a replay still answers,
 * without the reply text. Called by both encryption passes, in their transaction, for each chat root they convert.
 * Returns how many answers it cleared.
 */
export async function clearChatTurnResults(tx: Prisma.TransactionClient, chatRootNodeId: string, key: EncryptionKey): Promise<number> {
  const rows = await tx.chatTurn.findMany({ where: { chatRootNodeId }, select: { id: true, result: true } });
  const plaintext = rows.filter((r) => r.result != null && !isAuthenticatedDataEnvelope(r.result, key)).map((r) => r.id);
  if (plaintext.length === 0) return 0;
  return tx.$executeRaw`UPDATE chat_turns SET result = NULL WHERE id = ANY(${plaintext}::text[])`;
}
