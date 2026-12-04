/**
 * #5198 (cor:sec:040:05, Holger 2026-11-26 answer 2): the `degraded` code of a findNodes whose `where` or `sortProperty` names
 * the `data` column over an encrypted memory. That column is ciphertext at rest, so the memory cannot be answered and is left
 * out; the answer says so (with `encryptedLeftOut` naming it) instead of a silent empty. The name is Proposed, for Holger.
 */
export const ENCRYPTED_DATA_LEFT_OUT = 'encrypted_data_left_out';

/**
 * #5650: the encrypted-data notice a search answer carries, read once for the surfaces that project node search (findObjects and
 * hadron_find_objects). `findNodes`' inferred return type does not declare the two fields, so this reads them by narrowing and
 * keys on EITHER the code in `degraded` or a non-empty list: an answer with one and not the other still reports, never a silent
 * empty. Null when the answer carries neither. A rename of the fields is caught by the #5650 and #5198 pins, which go red.
 */
export function encryptedNoticeOf(result: unknown): { degraded: string; encryptedLeftOut: string[] } | null {
  if (result === null || typeof result !== 'object') return null;
  const r = result as { degraded?: unknown; encryptedLeftOut?: unknown };
  const degraded = typeof r.degraded === 'string' ? r.degraded : '';
  const left = Array.isArray(r.encryptedLeftOut) ? r.encryptedLeftOut.filter((u): u is string => typeof u === 'string') : [];
  if (left.length === 0 && !degraded.split(',').includes(ENCRYPTED_DATA_LEFT_OUT)) return null;
  return { degraded: degraded || ENCRYPTED_DATA_LEFT_OUT, encryptedLeftOut: left };
}
