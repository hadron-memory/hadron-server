// #5300 items 2-4: direct tests of the derived-slug core (src/lib/derivedSlug.ts). The doors' pins are in
// resolvers.derivedSlugRace5300.test.ts and resolvers.derivedSlug5203.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  atomsUnderRoot,
  DERIVED_SLUG_MAX_N,
  DERIVED_SLUG_RACE_ATTEMPTS,
  derivedSlugCandidate,
  derivedSlugProbePrefix,
  isReservedSlug,
  isUrnUniqueViolationOf,
  nextFreeDerivedSlug,
  retryDerivedSlugRace,
} from './derivedSlug.js';
import { isValidSlug } from './urn.js';

afterEach(() => vi.restoreAllMocks());

/** A probe over a fixed taken set that records every prefix it was asked for. */
function probeOver(taken: string[]) {
  const prefixes: string[] = [];
  const probe = async (prefix: string) => {
    prefixes.push(prefix);
    return taken.filter((s) => s.startsWith(prefix));
  };
  return { probe, prefixes };
}

describe('#5300 item 4 derivedSlugCandidate: 64-character trimming', () => {
  it('a base that fits is suffixed as is; n=1 is the bare base', () => {
    expect(derivedSlugCandidate('iris', 1)).toBe('iris');
    expect(derivedSlugCandidate('iris', 2)).toBe('iris-2');
    expect(derivedSlugCandidate('iris', 1000)).toBe('iris-1000');
  });

  it('a 64-character base is trimmed to fit the suffix, and every candidate stays within 64', () => {
    const base = 'a'.repeat(64);
    for (const n of [2, 10, 1000, DERIVED_SLUG_MAX_N]) {
      const c = derivedSlugCandidate(base, n);
      expect(c.length).toBe(64);
      expect(c.endsWith(`-${n}`)).toBe(true);
      expect(isValidSlug(c)).toBe(true);
    }
  });

  it('a trim that exposes a trailing separator drops it, so the atom still ends alphanumeric before the suffix', () => {
    // 61 letters, then '-', then 2 letters: trimming for '-2' (room 62) cuts right after the '-'.
    const base = `${'b'.repeat(61)}-cc`;
    expect(base.length).toBe(64);
    expect(derivedSlugCandidate(base, 2)).toBe(`${'b'.repeat(61)}-2`);
    // A run of separators is dropped whole.
    const base2 = `${'d'.repeat(59)}._-ee`;
    expect(derivedSlugCandidate(base2, 2)).toBe(`${'d'.repeat(59)}-2`);
    expect(isValidSlug(derivedSlugCandidate(base2, 2))).toBe(true);
  });
});

describe('#5300 item 2 derivedSlugProbePrefix: one prefix covers every candidate', () => {
  it('is the base itself when the base is short', () => {
    expect(derivedSlugProbePrefix('iris')).toBe('iris');
  });

  it('covers every candidate of a base near 64 characters, though "-2" and "-1000" trim it differently', () => {
    for (const base of ['a'.repeat(64), `${'b'.repeat(56)}-c-d-e-f`, `${'x'.repeat(55)}_yy.zz-q`, `${'m'.repeat(58)}--nnnn`]) {
      const prefix = derivedSlugProbePrefix(base);
      for (const n of [1, 2, 9, 10, 99, 100, 1000, 12345, DERIVED_SLUG_MAX_N]) {
        expect(derivedSlugCandidate(base, n).startsWith(prefix), `${base} n=${n}`).toBe(true);
      }
    }
  });
});

describe('#5300 items 2 and 4 nextFreeDerivedSlug: one probe, candidate order, reserved words', () => {
  it('reads the taken set with exactly ONE probe, whatever the number of taken candidates', async () => {
    const taken = ['iris', ...Array.from({ length: 50 }, (_, i) => `iris-${i + 2}`)];
    const { probe, prefixes } = probeOver(taken);
    expect(await nextFreeDerivedSlug('iris', probe)).toBe('iris-52');
    expect(prefixes).toEqual(['iris']);
  });

  it('takes candidates in order: base, base-2, base-3, the first free one wins (a gap is filled)', async () => {
    expect(await nextFreeDerivedSlug('iris', probeOver([]).probe)).toBe('iris');
    expect(await nextFreeDerivedSlug('iris', probeOver(['iris']).probe)).toBe('iris-2');
    expect(await nextFreeDerivedSlug('iris', probeOver(['iris', 'iris-3']).probe)).toBe('iris-2');
    expect(await nextFreeDerivedSlug('iris', probeOver(['iris', 'iris-2', 'iris-4']).probe)).toBe('iris-3');
  });

  it('a row that only shares the prefix is not a candidate: it never pushes the answer on', async () => {
    // `iris-team` and `irisx` start with the prefix; a LIKE wildcard over-match (`i_is`) is just as harmless.
    expect(await nextFreeDerivedSlug('iris', probeOver(['iris-team', 'irisx', 'iris-2x']).probe)).toBe('iris');
  });

  it('skips a reserved base, matched case-insensitively, and never returns a reserved word', async () => {
    expect(isReservedSlug('agent')).toBe(true);
    expect(isReservedSlug('AGENT')).toBe(true);
    expect(await nextFreeDerivedSlug('agent', probeOver([]).probe)).toBe('agent-2');
    expect(await nextFreeDerivedSlug('agent', probeOver(['agent-2']).probe)).toBe('agent-3');
  });

  it('a near-64 base takes the trimmed candidates the probe returned into account', async () => {
    const base = `${'b'.repeat(61)}-cc`;
    const two = derivedSlugCandidate(base, 2);
    expect(await nextFreeDerivedSlug(base, probeOver([base, two]).probe)).toBe(derivedSlugCandidate(base, 3));
  });

  it('the cap is an internal error, logged, with no typed code (cor:urn:010:01: a derivation never refuses)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const taken = ['iris', 'iris-2', 'iris-3'];
    const err = await nextFreeDerivedSlug('iris', probeOver(taken).probe, 3).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { extensions?: unknown }).extensions).toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
    // One more free candidate under the same cap and the answer is that candidate.
    expect(await nextFreeDerivedSlug('iris', probeOver(taken.slice(0, 2)).probe, 3)).toBe('iris-3');
  });
});

describe('#5300 item 2 atomsUnderRoot', () => {
  it('keeps the atom of a URN directly under the root and drops other roots and nulls', () => {
    expect(atomsUnderRoot('acme.com', ['acme.com:iris', 'acme.com:iris-2', 'other.com:iris', null, undefined, 'acme.comx:iris']))
      .toEqual(['iris', 'iris-2']);
  });
});

describe('#5300 item 1 isUrnUniqueViolationOf: exactly the URN unique of the named models', () => {
  const p2002 = (meta: Record<string, unknown>) => ({ code: 'P2002', meta });
  it('takes the urn unique of a named model, by column list or by index name', () => {
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: ['urn'] }), ['Memory'])).toBe(true);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Agent', target: ['urn'] }), ['Agent', 'Memory'])).toBe(true);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'App', target: 'apps_urn_active_uniq' }), ['App'])).toBe(true);
    expect(isUrnUniqueViolationOf(p2002({ target: 'memories_urn_key' }), ['Memory'])).toBe(true);
  });

  it('refuses any other unique, another model, a column list without a model, and every non-P2002 error', () => {
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: ['legacy_urn'] }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: ['urn', 'class'] }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Node', target: ['urn'] }), ['Memory', 'Agent'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ target: ['urn'] }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(p2002({ modelName: 'Memory', target: 'memories_legacy_urn_idx' }), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf({ code: 'P2003', meta: { modelName: 'Memory', target: ['urn'] } }, ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(new Error('boom'), ['Memory'])).toBe(false);
    expect(isUrnUniqueViolationOf(null, ['Memory'])).toBe(false);
  });
});

describe('#5300 item 1 retryDerivedSlugRace', () => {
  const clash = Object.assign(new Error('clash'), { clash: true });
  const isClash = (e: unknown) => (e as { clash?: boolean }).clash === true;

  it('runs a derived create again after a clash and returns the first success', async () => {
    const run = vi.fn().mockRejectedValueOnce(clash).mockRejectedValueOnce(clash).mockResolvedValue('ok');
    expect(await retryDerivedSlugRace(true, isClash, run)).toBe('ok');
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
  });

  it('never retries a supplied slug: the clash is thrown as it came', async () => {
    const run = vi.fn().mockRejectedValue(clash);
    await expect(retryDerivedSlugRace(false, isClash, run)).rejects.toBe(clash);
    expect(run).toHaveBeenCalledOnce();
  });

  it('never retries another error', async () => {
    const other = new Error('other');
    const run = vi.fn().mockRejectedValue(other);
    await expect(retryDerivedSlugRace(true, isClash, run)).rejects.toBe(other);
    expect(run).toHaveBeenCalledOnce();
  });

  it('is bounded: losing every attempt is an internal error, logged, with no typed code', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const run = vi.fn().mockRejectedValue(clash);
    const err = await retryDerivedSlugRace(true, isClash, run).catch((e: unknown) => e);
    expect(run).toHaveBeenCalledTimes(DERIVED_SLUG_RACE_ATTEMPTS);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBe(clash);
    expect((err as Error).cause).toBe(clash);
    expect((err as { extensions?: unknown }).extensions).toBeUndefined();
    expect(error).toHaveBeenCalledOnce();
  });
});
