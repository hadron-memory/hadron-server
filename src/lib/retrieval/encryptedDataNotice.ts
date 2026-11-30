/**
 * #5198 (cor:sec:040:05, Holger 2026-11-26 answer 2): the `degraded` code of a findNodes whose `where` or `sortProperty` names
 * the `data` column over an encrypted memory. That column is ciphertext at rest, so the memory cannot be answered and is left
 * out; the answer says so (with `encryptedLeftOut` naming it) instead of a silent empty. The name is Proposed, for Holger.
 */
export const ENCRYPTED_DATA_LEFT_OUT = 'encrypted_data_left_out';
