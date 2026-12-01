import { describe, expect, it, vi } from 'vitest';
import { restoreEncryptedChunkTriggers } from './restoreEncryptedChunkTriggers.js';

const both = ['memory_encrypted_chunk_text', 'node_embedding_no_text_when_encrypted'];

describe('migration fixture trigger restoration', () => {
  it('propagates a restoration failure', async () => {
    const list = vi.fn(async () => both);
    await expect(restoreEncryptedChunkTriggers(async () => { throw new Error('restore failed'); }, list)).rejects.toThrow('restore failed');
    expect(list).not.toHaveBeenCalled();
  });

  it('accepts a successful restore only when both triggers exist', async () => {
    await expect(restoreEncryptedChunkTriggers(async () => {}, async () => both)).resolves.toBeUndefined();
    await expect(restoreEncryptedChunkTriggers(async () => {}, async () => [both[0]])).rejects.toThrow('node_embedding_no_text_when_encrypted');
    await expect(restoreEncryptedChunkTriggers(async () => {}, async () => [both[1]])).rejects.toThrow('memory_encrypted_chunk_text');
  });
});
