import { splitNodeUrn } from '@hadron-memory/urn-lib-js';

/** Settings an include tag may carry. Parsed and kept verbatim; S3 (#1838) owns qualification. */
export interface IncludeSettings {
  rev?: number;
  approved?: boolean;
  signed?: boolean;
}

export interface IncludeTag {
  /** `loc` = a same-memory loc; `urn` = a node URN (a fully qualified `hrn:node:` URN). */
  kind: 'loc' | 'urn';
  /** The loc, or the URN as written. */
  target: string;
  settings: IncludeSettings;
  /** The tag text exactly as authored, braces included. */
  raw: string;
}

/**
 * More include tags than the caller allows (hadron-internal#40): thrown before the next tag is
 * built, so a body with a huge number of tags never materializes them all.
 */
export class TooManyIncludeTags extends Error {
  constructor() {
    super('Too many include tags');
    this.name = 'TooManyIncludeTags';
  }
}

export class IncludeSyntaxError extends Error {
  constructor(public readonly raw: string, public readonly reason: string) {
    super(`Invalid include tag ${raw}: ${reason}`);
    this.name = 'IncludeSyntaxError';
  }
}

/**
 * Blank out literal code (fenced blocks, indented blocks, inline code spans),
 * preserving length so offsets still line up: an include tag written as code
 * is text, not a partial. Mustache itself does not know markdown, so this is
 * the one place the "code is literal" rule lives (#2040).
 */
export function maskCode(content: string): string {
  const lines = content.split('\n');
  let fence: string | null = null;
  let prevBlank = true;
  let inIndented = false;
  const blocks = lines.map(line => {
    // The lookahead takes the whole run at once, so a line the rest of the pattern cannot finish
    // (a CR, U+2028 or U+2029 after the run) fails once, not once per shorter run (hadron-internal#41).
    // The old pattern matched with the whole run or not at all, so the groups are the same.
    const fenceMatch = /^ {0,3}(?=(`{3,}|~{3,}))\1(.*)$/.exec(line);
    if (fence) {
      // A closing fence is the same character, at least as long, and nothing else on the line.
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && fenceMatch[2].trim() === '') fence = null;
      return ' '.repeat(line.length);
    }
    // A backtick fence's info string cannot contain a backtick (else it is an inline span).
    if (fenceMatch && !(fenceMatch[1][0] === '`' && fenceMatch[2].includes('`'))) {
      fence = fenceMatch[1];
      return ' '.repeat(line.length);
    }
    const blank = line.trim() === '';
    const indented = /^(?: {4}|\t)/.test(line) && !blank;
    if (indented && (prevBlank || inIndented)) {
      inIndented = true;
      prevBlank = false;
      return ' '.repeat(line.length);
    }
    if (!blank) inIndented = false;
    prevBlank = blank;
    return line;
  });
  // Inline code spans may wrap across lines inside one paragraph, never across a blank line
  // (see `maskInlineSpans` for which run closes which).
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length === 0) return;
    // A loop, not a spread: a paragraph of very many lines would overflow the call stack (hadron-internal#41).
    for (const l of maskInlineSpans(para.join('\n')).split('\n')) out.push(l);
    para = [];
  };
  for (const line of blocks) {
    if (line.trim() === '') { flush(); out.push(line); } else para.push(line);
  }
  flush();
  return out.join('\n');
}

/**
 * Blank the inline code spans of one paragraph, keeping newlines. Which run closes which is the
 * rule the earlier regex `/(`+)([\s\S]*?[^`])\1(?!`)/g` applied, kept exactly (hadron-internal#41),
 * including where it differs from Markdown: from the left, a run of length L closes at the FIRST
 * later run of the LARGEST length n <= L that some later run has exactly (a whole run; the opener
 * may be longer than its closer), and scanning resumes after the closer. A run with no later run of
 * any length up to its own opens nothing. No escapes apply.
 *
 * Linear: the next run of each length is kept in a map while walking right to left. A run whose
 * own length occurs later needs no search (n = L); only the last run of each distinct length scans
 * the map, so there are at most D scans of at most D entries, and the D distinct lengths sum to no
 * more than the text, so D^2 is bounded by twice its length.
 */
function maskInlineSpans(text: string): string {
  const starts: number[] = [];
  const lengths: number[] = [];
  for (let i = 0; i < text.length;) {
    if (text.charCodeAt(i) !== 96) { i++; continue; }
    const start = i;
    while (i < text.length && text.charCodeAt(i) === 96) i++;
    starts.push(start);
    lengths.push(i - start);
  }
  if (starts.length < 2) return text;
  const closer = new Int32Array(starts.length).fill(-1);
  const nextOfLength = new Map<number, number>();
  for (let i = starts.length - 1; i >= 0; i--) {
    const length = lengths[i]!;
    let close = nextOfLength.get(length);
    if (close === undefined) {
      let best = 0;
      for (const [n, at] of nextOfLength) if (n < length && n > best) { best = n; close = at; }
    }
    closer[i] = close ?? -1;
    nextOfLength.set(length, i);
  }
  let out = '';
  let copied = 0;
  for (let i = 0; i < starts.length;) {
    const close = closer[i]!;
    if (close < 0) { i++; continue; }
    const from = starts[i]!;
    const to = starts[close]! + lengths[close]!;
    out += text.slice(copied, from) + text.slice(from, to).replace(/[^\n]/g, ' ');
    copied = to;
    i = close + 1;
  }
  return out + text.slice(copied);
}

/** One include tag found by `scanIncludeTags`: `text.slice(index, end)` is the tag, braces included. */
export interface IncludeTagMatch {
  index: number;
  end: number;
  /** The text between `{{>` and `}}`, trimmed. */
  inner: string;
}

/**
 * The include tags of `text`, in order: what the earlier regex `/\{\{>\s*([^}]*?)\s*\}\}/g` matched,
 * with its capture as `inner` (hadron-internal#41). A tag is `{{>` up to the first `}` after it,
 * when that `}` is followed by another `}`; the text between holds no `}`. If the first `}` is not
 * doubled, that opener is not a tag and the next opener is tried. Scanning resumes after a tag.
 *
 * Linear: each opener is found by one forward search, and the first `}` after it is cached until
 * an opener passes it. Lazy on purpose: the tag cap (`TooManyIncludeTags`) and the first
 * malformed tag (`IncludeSyntaxError`) stop the walk early, in order.
 */
export function* scanIncludeTags(text: string): Generator<IncludeTagMatch> {
  let brace = -1;
  for (let at = text.indexOf('{{>'); at >= 0;) {
    if (brace < at + 3) {
      brace = text.indexOf('}', at + 3);
      if (brace < 0) return;
    }
    if (text.charCodeAt(brace + 1) === 125) {
      yield { index: at, end: brace + 2, inner: text.slice(at + 3, brace).trim() };
      at = text.indexOf('{{>', brace + 2);
    } else {
      at = text.indexOf('{{>', at + 1);
    }
  }
}

/**
 * Parse every include tag outside code. Throws `IncludeSyntaxError` for a tag
 * whose target or settings are malformed, so the write path can refuse it.
 */
export function parseIncludeTags(content: string): IncludeTag[] {
  return locateIncludeTags(content).map(({ index: _index, ...tag }) => tag);
}

/**
 * The include-shaped text that `locateIncludeTags` skips because it is written
 * as code, with each span's offset (#2135). Same `maskCode`, so the splice and
 * the renderer cannot disagree about what is code. Never throws.
 */
export function locateLiteralIncludeTags(
  content: string,
  /** `maskCode(content)` when the caller already has it (#40: one mask per text, not one per pass). */
  masked: string = content.includes('{{>') ? maskCode(content) : content,
): Array<{ index: number; raw: string }> {
  if (!content.includes('{{>')) return [];
  const literal: Array<{ index: number; raw: string }> = [];
  // Both match streams ascend by offset, so one forward walk finds every overlap: linear, and the active
  // tags are read one at a time as the walk reaches them, never collected into a list (#40).
  const active = scanIncludeTags(masked);
  let current = active.next();
  for (const m of scanIncludeTags(content)) {
    while (!current.done && current.value.end <= m.index) current = active.next();
    if (!current.done && current.value.index < m.end) continue;
    literal.push({ index: m.index, raw: content.slice(m.index, m.end) });
  }
  return literal;
}

/**
 * `parseIncludeTags` with each tag's offset in `content`, for the reader that splices resolved text in (#2041).
 * `maxTags` (#40) bounds what a read materializes: a well-formed tag past it throws `TooManyIncludeTags`
 * instead of being kept. A malformed tag still throws `IncludeSyntaxError` wherever it is met, as it always did.
 */
export function locateIncludeTags(
  content: string, maxTags = Infinity,
  /** `maskCode(content)` when the caller already has it. */
  masked?: string,
): Array<IncludeTag & { index: number }> {
  if (!content.includes('{{>')) return [];
  masked ??= maskCode(content);
  const tags: Array<IncludeTag & { index: number }> = [];
  for (const m of scanIncludeTags(masked)) {
    const raw = content.slice(m.index, m.end);
    const parts = m.inner.split(/\s+/).filter(Boolean);
    const target = parts.shift();
    if (!target) throw new IncludeSyntaxError(raw, 'missing target');
    const settings: IncludeSettings = {};
    for (const p of parts) {
      const rev = /^rev=(\d+)$/.exec(p);
      if (rev && Number(rev[1]) > 0 && settings.rev === undefined) settings.rev = Number(rev[1]);
      else if (p === 'approved' && !settings.approved) settings.approved = true;
      else if (p === 'signed' && !settings.signed) settings.signed = true;
      else throw new IncludeSyntaxError(raw, `unknown or repeated setting "${p}"`);
    }
    if (target.startsWith('hrn:node:')) {
      // cor:dmo:150:02 / R78: include URNs use only flat v2, even though
      // the general URN parser deliberately still accepts legacy aliases.
      if (target.includes('::')) throw new IncludeSyntaxError(raw, 'target must be a flat v2 node URN');
      try {
        splitNodeUrn(target);
      } catch {
        throw new IncludeSyntaxError(raw, 'target is not a valid node URN');
      }
      if (tags.length >= maxTags) throw new TooManyIncludeTags();
      tags.push({ kind: 'urn', target, settings, raw, index: m.index });
    } else {
      if (tags.length >= maxTags) throw new TooManyIncludeTags();
      tags.push({ kind: 'loc', target, settings, raw, index: m.index });
    }
  }
  return tags;
}
