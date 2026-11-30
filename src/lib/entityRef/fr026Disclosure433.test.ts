/**
 * #433 (Holger, 2026-11-22: "reword the disclosure now"): FR_026_DISCLOSURE understated what an encrypted memory with an opted-in vector
 * index keeps in the database. Its points (b) and (c) said inversion can only PARTIALLY reconstruct text, but `node_embeddings.chunk_text`
 * holds the VERBATIM text of every indexed content chunk, unencrypted (embedNodes.ts passes `chunkText: ch.text`, vectors.ts
 * `upsertChunkVectors` inserts it with no encryption branch). The wording is the acceptance, so it is pinned here exactly, and each point
 * by what it must say, so a later edit that softens one fails a named pin. The four points stay four (3009-encrypted-refusal-codes pins
 * the count on the wire); point (d) names the chunk text because revoking really deletes whole `node_embeddings` rows (the revoke pin is
 * in 033-us5-encrypted.test.ts). The disclosure is conditional on the index including content passages, because an abstract-only index
 * (the default source) stores no chunk text: saying otherwise would overstate it the other way.
 *
 * No behaviour or storage change, and no re-consent for memories that acknowledged the older wording (the ruling's scope).
 */
import { describe, expect, it } from 'vitest';
import { EncryptedVectorIndexNotAcknowledgedError, FR_026_DISCLOSURE } from './errors.js';
import { typeDefs } from '../../api/graphql/schema/typeDefs.js';

const [a, b, c, d] = FR_026_DISCLOSURE;

// #5094 (option (a) of #4904): chunk_text is no longer stored for an encrypted memory, so point (b), which said it was, is
// reworded; (a), (c) and (d) are unchanged (the gate's scope). The #433 sentence is asserted absent below.
describe('#5094 FR_026_DISCLOSURE says that no passage text is stored for an encrypted memory', () => {
  it('is exactly this text, four points', () => {
    expect(FR_026_DISCLOSURE).toEqual([
      '(a) Stored vectors are plaintext — they are NOT encrypted at rest the way the content column is.',
      '(b) The passage text of an encrypted memory is not stored: when the index includes content passages (embeddingSource contentChunks or both), node_embeddings keeps each chunk\'s vector and its character offsets and no copy of the text. Embedding inversion can additionally reconstruct source text, partially, from a vector alone.',
      '(c) Anyone with database access is therefore a potential viewer of the stored vectors and of whatever inversion recovers from them, even though the content column itself is encrypted.',
      '(d) The opt-in is revocable; revoking stops further indexing AND removes the memory\'s already-stored vectors.',
    ]);
    expect(FR_026_DISCLOSURE).toHaveLength(4);
  });

  it('(b) says the text is not stored, names the condition, and no longer says it is stored unencrypted', () => {
    expect(b).toMatch(/passage text of an encrypted memory is not stored/);
    expect(b).toMatch(/contentChunks or both/);
    expect(b).toMatch(/no copy of the text/);
    expect(b).not.toMatch(/ALSO stored UNENCRYPTED/);
    expect(b).not.toMatch(/in full, readable form/);
    expect(b).not.toMatch(/verbatim text of each indexed chunk/);
  });

  it('(c) names the vectors and inversion exposure without claiming stored passage text', () => {
    expect(c).not.toMatch(/partial content/);
    expect(c).toMatch(/stored vectors and of whatever inversion recovers from them/);
    expect(c).not.toMatch(/full text of every indexed chunk/);
    expect(c).toMatch(/even though the content column itself is encrypted/);
  });

  it('(a) is unchanged and (d) says revocation removes the vectors', () => {
    expect(a).toMatch(/NOT encrypted at rest/);
    expect(d).toMatch(/AND removes the memory's already-stored vectors\./);
    expect(d).not.toMatch(/chunk text/);
  });

  it('the refusal message quotes every point, and the error carries the same four on `disclosure`', () => {
    const err = new EncryptedVectorIndexNotAcknowledgedError('hrn:mem:o:m');
    for (const point of FR_026_DISCLOSURE) expect(err.message).toContain(point);
    expect(err.message).toContain('no copy of the text');
    expect(err.message).not.toContain('UNENCRYPTED');
    expect(err.disclosure).toEqual([...FR_026_DISCLOSURE]);
  });

  it('the SDL that quotes the constant says the passage text is not stored (Memory.vectorIndexEncryptedAckAt and updateMemory)', () => {
    const sdl = typeDefs as unknown as string;
    const at = sdl.indexOf('vectorIndexEncryptedAckAt: DateTime');
    expect(at).toBeGreaterThan(0);
    expect(sdl.slice(at - 900, at)).toMatch(/passage text is\s+not stored for an encrypted memory/);
    expect(sdl.slice(at - 900, at)).not.toMatch(/verbatim chunk text/);
    const um = sdl.indexOf('Spec 033 FR-026: enabling');
    expect(um).toBeGreaterThan(0);
    expect(sdl.slice(um, um + 900)).toMatch(/passage\s+text is not stored for an encrypted memory/);
    expect(sdl.slice(um, um + 1400)).not.toMatch(/verbatim (chunk )?text/);
    expect(sdl.slice(um, um + 1400)).toContain(c);
    expect(sdl.slice(um, um + 1400)).toContain(d);
  });
});
