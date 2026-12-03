/**
 * #6022 — the spec document escaper's differential harness, committed so a figure quoted on an issue can be re-run (the #5369 harness and
 * #5970's corpus were never in the repo). Test support only: nothing in production imports it.
 *
 * The oracle is the one the #5369 / #5401 pins use (`unterminatedHtml5369.test.ts`): a body, then the server's own block (an anchor and a
 * heading), goes through each of three Markdown readers (commonmark.js, markdown-it, marked), and both linkedom and parse5 read the HTML. A
 * reader LOSES the anchor when either finds no live `<a id="srv-a">` carrying nothing but its id, or the heading text is gone.
 *
 * The generator is seeded (a 32-bit LCG), so a seed and a count name the corpus exactly.
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parse } from 'parse5';
import { escapeUnterminatedHtml } from '../lib/specDocument/unterminatedHtml.js';

const cmReader = new commonmark.Parser();
const cmWriter = new commonmark.HtmlRenderer();
const markdownIt = new MarkdownIt({ html: true });
export const RENDERERS: Record<string, (md: string) => string> = {
  'commonmark.js': (md) => cmWriter.render(cmReader.parse(md)),
  'markdown-it': (md) => markdownIt.render(md),
  marked: (md) => marked.parse(md, { async: false }) as string,
};
export const READERS = Object.keys(RENDERERS);
const RAW_SELECTOR = 'textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,plaintext,template';
const RAW = new Set(['textarea', 'script', 'style', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);

interface TreeNode { nodeName: string; tagName?: string; value?: string; attrs?: { name: string; value: string }[]; childNodes?: TreeNode[]; content?: TreeNode }
function locate(node: TreeNode, inRaw: boolean, inTemplate: boolean): { el: TreeNode; live: boolean } | null {
  for (const child of [...(node.childNodes ?? []), ...(node.content ? [node.content] : [])]) {
    const intoTemplate = inTemplate || child === node.content;
    if (child.attrs?.some((a) => a.name === 'id' && a.value === 'srv-a')) return { el: child, live: !intoTemplate && !inRaw };
    const found = locate(child, inRaw || RAW.has(child.tagName ?? ''), intoTemplate);
    if (found) return found;
  }
  return null;
}
const shownText = (node: TreeNode): string => (node.childNodes ?? []).map((c) => (c.nodeName === '#text' ? c.value ?? '' : shownText(c))).join('');

/** Whether `renderer` keeps the server's anchor live after `body` (both HTML parsers must agree it does). */
export function lives(body: string, renderer: string): boolean {
  const html = RENDERERS[renderer](`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const page = `<!doctype html><html><body>${html}</body></html>`;
  const { document } = parseHTML(page);
  const el = document.getElementById('srv-a');
  const linkedomLives = el !== null && el.tagName === 'A' && el.attributes.length === 1 && el.closest(RAW_SELECTOR) === null
    && (document.body.textContent ?? '').includes('Heading Z');
  const tree = parse(page) as unknown as TreeNode;
  const found = locate(tree, false, false);
  const parse5Lives = found !== null && found.live && found.el.tagName === 'a' && found.el.attrs?.length === 1 && shownText(tree).includes('Heading Z');
  return linkedomLives && parse5Lives;
}
/** The readers that lose the anchor after `body`, in {@link READERS} order. */
export const losers = (body: string): string[] => READERS.filter((r) => !lives(body, r));

/**
 * The fragment alphabet. #5970's described corpus ("50 Markdown/HTML fragments incl. block starts, CR, backticks"), rebuilt: the #5033
 * tokenizer fragments, block starts at a line head, and, per findings:fuzz-alphabet-must-hold-the-new-rules-triggers, each trigger of the
 * shape under study joined to what it can uncover (`<!` and `</` before every raw-text name, a bare CR before each block start).
 */
// `'\r'` is listed twice on purpose (weighting toward the shape under study); removing it changes every seed's corpus.
export const ALPHABET: readonly string[] = [
  '<!', '</', '<!-', '<!--', '-->', '<![CDATA[', ']]>', '<?', '?>', '<?>', '<!x', '<!DOCTYPE html>', '<', '>', '/>',
  '<script>', '</script>', '<style>', '</style>', '<textarea>', '</textarea>', '<title>', '</title>', '<xmp>', '</xmp>',
  '<iframe>', '<noscript>', '<plaintext>', '<template>', '</template>', '<pre>', '</pre>',
  '<div>', '</div>', '<p>', '<div/', '<b>', '</b>', '<a ', '"', "'", '=',
  '\r', '\r', '\n', '\n\n', '\r\n', ' ', '    ', 'x', '`', '```', '~~~', '- ', '> ', '# ', '[', '](', '\\',
  '\r<script>', '\r<style>', '\r<div>', '\r<!--', '\r<![CDATA[', '\r<?', '\r<!x', '\r    ',
  '<!<script>', '<!<style>', '<!<title>', '<!<textarea>', '</<script>', '</<style>',
];

/** A short hash of an alphabet (FNV-1a over its JSON), stored in each fixture so a changed alphabet is caught, not silently re-seeded. */
export function alphabetHash(alphabet: readonly string[] = ALPHABET): string {
  let h = 0x811c9dc5;
  for (const ch of JSON.stringify(alphabet)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0');
}

/** A seeded corpus: `count` bodies of 1 to `maxLen` fragments. */
export function* corpus(seed: number, count: number, maxLen = 8, alphabet: readonly string[] = ALPHABET): Generator<string> {
  let s = seed >>> 0;
  const rnd = (): number => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  for (let n = 0; n < count; n += 1) {
    const len = 1 + Math.floor(rnd() * maxLen);
    let body = '';
    for (let k = 0; k < len; k += 1) body += alphabet[Math.floor(rnd() * alphabet.length)];
    yield body;
  }
}

/** An escaper under comparison: main's, or a variant built from it. */
export type Escaper = (body: string) => string;

/**
 * The variant #5970 tried and #6022 studies: the walk reads every bare CR (a CR with no LF after it) as a line break. Built without touching
 * the walk: escape the body's LF twin (each bare CR written as LF, one character for one, so offsets map 1:1; findings:bare-cr-walk-equals-lf-twin)
 * and escape, in the body as written, the character at every offset the twin's pass escaped. Exact because the pass only ever writes one
 * character as its reference (`<` as `&lt;`, a fence's backtick or tilde as `&#96;` / `&#126;`, `ESCAPES` in unterminatedHtml.ts).
 */
export const bareCrAsLf: Escaper = (body) => {
  const twin = body.replace(/\r(?!\n)/g, '\n');
  if (twin === body) return escapeUnterminatedHtml(body);
  return reapply(body, twin, escapeUnterminatedHtml(twin));
};

const REFS: Readonly<Record<string, string>> = { '<': '&lt;', '`': '&#96;', '~': '&#126;' };
/** `body` with each character escaped where `out` (the pass's output on `twin`, a same-length copy of `body`) holds its reference. */
export function reapply(body: string, twin: string, out: string): string {
  let i = 0;
  let j = 0;
  let res = '';
  while (i < twin.length) {
    const ref = REFS[twin[i]];
    if (ref !== undefined && out.startsWith(ref, j)) { res += ref; j += ref.length; i += 1; continue; }
    if (out[j] !== twin[i]) throw new Error(`reapply: the pass changed more than an escapable character at ${i} of ${JSON.stringify(twin)}`);
    res += body[i]; i += 1; j += 1;
  }
  if (j !== out.length) throw new Error('reapply: output longer than the twin');
  return res;
}

export interface Pair { body: string; reader: string }
export interface DifferentialResult {
  bodies: number;
  /** Reader pairs where the baseline keeps the anchor and the candidate loses it. */
  regressions: Pair[];
  /** Reader pairs where the baseline loses it and the candidate keeps it. */
  fixed: Pair[];
  /** Bodies every reader keeps as written that the candidate changes and the baseline leaves byte-identical. */
  newOverEscapes: string[];
}

/** Compare `candidate` against `baseline` on the seeded corpora, pair by pair (body x reader). */
export function differential(seeds: readonly number[], count: number, baseline: Escaper, candidate: Escaper, maxLen = 8): DifferentialResult {
  const res: DifferentialResult = { bodies: 0, regressions: [], fixed: [], newOverEscapes: [] };
  for (const seed of seeds) {
    for (const body of corpus(seed, count, maxLen)) {
      res.bodies += 1;
      const a = baseline(body);
      const b = candidate(body);
      if (a === b) continue;
      const la = new Set(losers(a));
      const lb = new Set(losers(b));
      for (const r of READERS) {
        if (!la.has(r) && lb.has(r)) res.regressions.push({ body, reader: r });
        if (la.has(r) && !lb.has(r)) res.fixed.push({ body, reader: r });
      }
      if (a === body && losers(body).length === 0) res.newOverEscapes.push(body);
    }
  }
  return res;
}

/** A CR-led raw-text (type 1) block start: a bare CR, up to three spaces, then `<script`, `<style`, `<pre` or `<textarea` (CommonMark 4.6). */
const CR_LED_TYPE1 = /\r(?!\n) {0,3}<(?:script|style|pre|textarea)(?=[ \t>\r\n]|$)/i;

/**
 * Narrow variant: the bare-CR reading only for a body main escapes AND that holds a CR-led type 1 start, the shape of #6022 (an escape
 * uncovering a CR-led raw-text block). Everywhere else, main's output.
 */
export const bareCrAsLfWhenEscapeMeetsCrLedType1: Escaper = (body) => {
  const main = escapeUnterminatedHtml(body);
  return main !== body && CR_LED_TYPE1.test(body) ? bareCrAsLf(body) : main;
};

/**
 * The offsets of `input` that the pass escaped in `output` (each such character written as its reference, every other character as it was).
 * A parallel walk like {@link reapply}, so a literal `&lt;` already in `input` is read as four characters, never as an escape.
 */
export function escapedOffsets(input: string, output: string): Set<number> {
  const at = new Set<number>();
  let j = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ref = REFS[input[i]];
    if (ref !== undefined && output.startsWith(ref, j) && !output.startsWith(input[i], j)) { at.add(i); j += ref.length; continue; }
    if (output[j] !== input[i]) throw new Error(`escapedOffsets: the pass changed more than an escapable character at ${i} of ${JSON.stringify(input)}`);
    j += 1;
  }
  if (j !== output.length) throw new Error('escapedOffsets: output longer than the input');
  return at;
}

/**
 * Union variant: escape, in the body as written, every character that main's pass or the bare-CR reading escapes (more escaping, never
 * less), then run main's pass once more on the result, so whatever the extra escapes uncover is judged too. That last call is itself a fixed
 * point (`escapeUnterminatedHtml` rescans until nothing is left: its own contract), so the union's output is stable under main's pass; it is
 * not iterated against the bare-CR reading again.
 */
export const unionWithBareCrAsLf: Escaper = (body) => {
  const a = escapeUnterminatedHtml(body);
  const b = bareCrAsLf(body);
  if (a === b) return a;
  const at = new Set([...escapedOffsets(body, a), ...escapedOffsets(body, b)]);
  let merged = '';
  for (let i = 0; i < body.length; i += 1) merged += at.has(i) ? REFS[body[i]] : body[i];
  return escapeUnterminatedHtml(merged);
};
