/**
 * #6022 (cor:spc:030:02, option (b); investigation, no production change): an escaped outer tag uncovering a CR-led raw-text block, and why
 * no bare-CR reading of the walk fixes it without losing anchors main keeps. Findings node:
 * hrn:node:hadronmemory.com:hadron-server:findings:bare-cr-uncovered-type1-is-a-documented-limit.
 *
 * Oracle and variants: src/test/specDocumentDifferential.ts (the #5369 oracle: three Markdown readers x linkedom and parse5). The fixtures
 * are the regressing pairs of `pnpm tsx scripts/spec-document-differential.ts --variant <v> --seeds 1,2,3 --count 8000 --fixture <path>`;
 * each entry is re-checked here, so a walk change that moves one shows up as a failure naming its body.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  alphabetHash, bareCrAsLf, bareCrAsLfWhenEscapeMeetsCrLedType1, corpus, differential, escapedOffsets, losers, READERS, reapply, unionWithBareCrAsLf,
  type Escaper,
} from '../../test/specDocumentDifferential.js';
import { escapeUnterminatedHtml } from './unterminatedHtml.js';

interface Fixture { command: string; variant: string; alphabet: string; seeds: number[]; count: number; maxLen: number; regressions: { body: string; reader: string; lfTwin: string }[] }
const load = (name: string): Fixture => JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), 'utf8')) as Fixture;
const VARIANTS: Record<string, Escaper> = { 'bare-cr-as-lf': bareCrAsLf, 'narrow-type1': bareCrAsLfWhenEscapeMeetsCrLedType1, union: unionWithBareCrAsLf };
const variantOf = (fx: Fixture): Escaper => {
  if (!Object.hasOwn(VARIANTS, fx.variant)) throw new Error(`fixture names an unknown variant ${JSON.stringify(fx.variant)}`);
  return VARIANTS[fx.variant];
};
const regenerate = (fx: Fixture): string => `regenerate it: ${fx.command.replace('<path>', 'src/lib/specDocument/__fixtures__/<this file>')}`;

describe('#6022: the shape (a stated limit on main)', () => {
  const body = '<!<style><!\r<script><!--</style>';
  it('every reader keeps the anchor as written; main\'s escape of the outer `<style>` uncovers the CR-led `<script>` and loses it', () => {
    expect(losers(body)).toEqual([]);
    expect(escapeUnterminatedHtml(body)).toBe('<!&lt;style><!\r<script>&lt;!--</style>');
    // A later build that fixes the shape turns this red: the pin to flip (red-first) is `losers(escapeUnterminatedHtml(body))` equal to [].
    expect(losers(escapeUnterminatedHtml(body))).toEqual(READERS);
  });
  it('reading the bare CR as a line break (both variants) keeps it in every reader', () => {
    expect(bareCrAsLf(body)).toBe('<!&lt;style>&lt;!\r&lt;script>&lt;!--</style>');
    expect(losers(bareCrAsLf(body))).toEqual([]);
    expect(bareCrAsLfWhenEscapeMeetsCrLedType1(body)).toBe(bareCrAsLf(body));
  });
  it('the union variant (main\'s escapes plus the bare-CR reading\'s, then main\'s pass) keeps it too, and is stable under main\'s pass', () => {
    const out = unionWithBareCrAsLf(body);
    expect(out).toBe('<!&lt;style>&lt;!\r&lt;script>&lt;!--</style>');
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });
});

describe('#6022: the variants are built without touching the walk', () => {
  it('with no bare CR each variant is main', () => {
    for (const b of corpus(7, 400)) {
      const lf = b.replace(/\r(?!\n)/g, '\n');
      expect(bareCrAsLf(lf)).toBe(escapeUnterminatedHtml(lf));
      expect(bareCrAsLfWhenEscapeMeetsCrLedType1(lf)).toBe(escapeUnterminatedHtml(lf));
      expect(unionWithBareCrAsLf(lf)).toBe(escapeUnterminatedHtml(lf));
    }
  });
  it('the union of a bare-CR corpus is stable under main\'s pass and escapes at least what each side escapes', () => {
    for (const b of corpus(5, 300)) {
      const out = unionWithBareCrAsLf(b);
      expect(escapeUnterminatedHtml(out)).toBe(out);
      if (out === escapeUnterminatedHtml(b)) continue;
      const tail = (x: string): number => (x.match(/&lt;|&#96;|&#126;/g) ?? []).length;
      expect(tail(out)).toBeGreaterThanOrEqual(Math.max(tail(escapeUnterminatedHtml(b)), tail(bareCrAsLf(b))));
    }
  });
  it('escapedOffsets reads a literal `&lt;` in the input as text, not as an escape', () => {
    expect([...escapedOffsets('&lt;<b', '&lt;&lt;b')]).toEqual([4]);
    expect([...escapedOffsets('a`b', 'a&#96;b')]).toEqual([1]);
    expect(() => escapedOffsets('ab', 'ac')).toThrow(/changed more than an escapable character/);
  });
  it('reapply carries the twin\'s escapes (`&lt;`, `&#96;`, `&#126;`) back onto the CRs as written, and refuses any other change', () => {
    expect(reapply('a\r<b\r```', 'a\n<b\n```', 'a\n&lt;b\n&#96;&#96;&#96;')).toBe('a\r&lt;b\r&#96;&#96;&#96;');
    expect(() => reapply('a\rb', 'a\nb', 'a\nc')).toThrow(/changed more than an escapable character/);
  });
});

describe.each([
  ['bareCr6022.bareCrAsLf.json', 57],
  ['bareCr6022.narrow.json', 12],
  ['bareCr6022.union.json', 2],
] as Array<[string, number]>)('#6022: the regressing pairs of %s', (name, size) => {
  const fx = load(name);
  const variant = variantOf(fx);
  it('was generated from this alphabet, and holds the corpus\'s pairs', () => {
    expect(fx.command).toMatch(/^pnpm tsx scripts\/spec-document-differential\.ts --variant /);
    expect(fx.alphabet, `ALPHABET changed since the fixture was written; ${regenerate(fx)}`).toBe(alphabetHash());
    expect(fx.regressions, regenerate(fx)).toHaveLength(size);
  });
  // Re-runs the corpus, so a walk change that ADDS a regressing pair fails here too (the per-entry checks below only catch one that goes).
  it('regenerating the corpus gives exactly these pairs', () => {
    const res = differential(fx.seeds, fx.count, escapeUnterminatedHtml, variant, fx.maxLen);
    const key = (p: { body: string; reader: string }): string => `${p.reader}\u0000${p.body}`;
    expect(res.regressions.map(key).sort(), regenerate(fx)).toEqual(fx.regressions.map(key).sort());
  }, 300000);
  it.each(fx.regressions.map((r) => [JSON.stringify(r.body), r.reader, r]))('%s, %s: main keeps it, the variant loses it, and main loses the LF twin', (_b, _r, r) => {
    const { body, reader, lfTwin } = r as Fixture['regressions'][number];
    expect(lfTwin).toBe(body.replace(/\r(?!\n)/g, '\n'));
    expect(losers(escapeUnterminatedHtml(body))).not.toContain(reader);
    expect(losers(variant(body))).toContain(reader);
    // findings:bare-cr-walk-equals-lf-twin: the variant's loss is main's own loss on LF text.
    expect(losers(escapeUnterminatedHtml(lfTwin))).toContain(reader);
  });
});

describe('#6022: the LF-text losses that block the narrow variant (main, no CR; limits owned elsewhere)', () => {
  // [body, the readers that lose the anchor after main's pass]. Each is lost on main as written; the narrow variant's regressions reduce to them.
  it.each([
    // A bare `<!` / `<!-` line, a blank line, then a raw-text start: the walk runs the bogus comment over the blank line to the tag's `>`
    // (bogusHiddenTag looks on the comment's line and the next only). #5336's 11-28 re-measure counted about 300 bodies; filed as #6033.
    ['<!-\n\n<style>', READERS],
    ['<!\n\n<script>', READERS],
    // marked: a declaration continuing a paragraph, then a blank line and a raw-text start (marked residue, #5288).
    ['x\n<!x\n\n<script>', ['marked']],
    // marked: a mid-line `<?>` after a paragraph line (the marked-after-`<?>` class of #5336's re-measure).
    ['x\n<?></<script>', ['marked']],
  ] as Array<[string, string[]]>)('%j', (body, lose) => {
    expect(losers(escapeUnterminatedHtml(body))).toEqual(lose);
  });
});

describe('#6022: a quick seeded differential', () => {
  // Seed 28 x 2000 is chosen because both variants regress on it (5 pairs each when written), so the check below is not vacuous.
  it.each([
    ['bare-cr-as-lf', bareCrAsLf],
    ['narrow-type1', bareCrAsLfWhenEscapeMeetsCrLedType1],
  ] as Array<[string, Escaper]>)('%s on seed 28: it regresses, and every regression is main\'s own loss on the LF twin', (_name, v) => {
    const res = differential([28], 2000, escapeUnterminatedHtml, v);
    expect(res.regressions.length).toBeGreaterThan(0);
    for (const { body, reader } of res.regressions) expect(losers(escapeUnterminatedHtml(body.replace(/\r(?!\n)/g, '\n')))).toContain(reader);
  }, 120000);
});
