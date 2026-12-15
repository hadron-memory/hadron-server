import { beforeEach, describe, expect, it, vi } from 'vitest';

const transport = vi.hoisted(() => ({ chunks: [] as string[] }));
vi.mock('./execGit.js', () => ({
  execGit: vi.fn(async (_args: string[], options: { onStdout: (chunk: string) => void }) => {
    for (const chunk of transport.chunks) options.onStdout(chunk);
    return { stdout: '', stderr: '' };
  }),
}));

import { refuseStagedCheckoutLinks } from './stagedCheckoutLinks.js';

const oid = '0'.repeat(40);
const record = (mode: string, path: string) => `:000000 ${mode} ${oid} ${oid} A\0${path}\0`;
const ordinary = record('100644', ':100644 120000 ordinary-name');
const linked = ordinary + record('120000', 'link');

beforeEach(() => { transport.chunks = []; });

describe('staged mode decisions are independent of stream partitions', () => {
  it('admits an ordinary path resembling a raw link header at every two-chunk boundary', async () => {
    for (let cut = 0; cut <= ordinary.length; cut += 1) {
      transport.chunks = [ordinary.slice(0, cut), ordinary.slice(cut)];
      await expect(refuseStagedCheckoutLinks('/synthetic-checkout'), `ordinary cut ${cut}`).resolves.toBeUndefined();
    }
  });

  it('refuses a staged link at every two-chunk boundary, including every mode digit', async () => {
    for (let cut = 0; cut <= linked.length; cut += 1) {
      transport.chunks = [linked.slice(0, cut), linked.slice(cut)];
      await expect(refuseStagedCheckoutLinks('/synthetic-checkout'), `link cut ${cut}`).rejects.toThrow('Checkout path refused');
    }
  });

  it.each([['ordinary', ordinary, false], ['link', linked, true]] as const)(
    'handles one-character chunks for %s records', async (_name, text, refuses) => {
      transport.chunks = [...text];
      if (refuses) await expect(refuseStagedCheckoutLinks('/synthetic-checkout')).rejects.toThrow('Checkout path refused');
      else await expect(refuseStagedCheckoutLinks('/synthetic-checkout')).resolves.toBeUndefined();
    },
  );

  it.each([
    ':000000 100644 unfinished',
    `:000000 100644 ${oid} ${oid} A\0missing-path-terminator`,
    `not-a-raw-header\0ordinary\0`,
    `:000000 100644 ${oid} ${oid} A${' '.repeat(300)}\0ordinary\0`,
  ])('refuses malformed or incomplete records across one-character chunks', async text => {
    transport.chunks = [...text];
    await expect(refuseStagedCheckoutLinks('/synthetic-checkout')).rejects.toThrow('Checkout path refused');
  });
});
