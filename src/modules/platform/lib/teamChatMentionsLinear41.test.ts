import { describe, expect, it } from 'vitest';
import { extractMentions } from './teamChatMentions.js';
import { runKilledChild } from '../../../shared/test/killedChild.js';

/*
 * hadron-internal#41: the chat mention scan does work linear in the body, with the same mentions
 * as before. The functions below are the scan as it stood before #41 (main d160633a), copied
 * verbatim, regexes included; this oracle is green on the old code by design.
 */

/** Mark Markdown code regions without changing offsets used by the mention matcher. */
function oldMarkdownCodeMask(body: string): Uint8Array {
  const mask = new Uint8Array(body.length);
  const mark = (start: number, end: number): void => { mask.fill(1, start, end); };
  let fence: { marker: string; length: number; quoteDepth: number; listIndent: number | null } | null = null;
  let paragraphActive = false;
  let quoteDepth = 0;
  let listIndent: number | null = null;

  for (let start = 0; start < body.length;) {
    const newline = body.indexOf('\n', start);
    const end = newline < 0 ? body.length : newline + 1;
    const rawLine = body.slice(start, newline < 0 ? end : newline).replace(/\r$/, '');
    let line = rawLine;

    if (fence) {
      // Only the quote markers that CONTAIN the fence are structural. A
      // further '>' is literal code (for example, a pasted shell prompt).
      let inContainer = true;
      for (let depth = 0; depth < fence.quoteDepth; depth++) {
        const quote = /^ {0,3}>[ \t]?/.exec(line);
        if (!quote) { inContainer = false; break; }
        line = line.slice(quote[0].length);
      }
      if (inContainer && fence.listIndent !== null && line.trim() !== '') {
        const spaces = /^( *)/.exec(line)![1].length;
        if (spaces >= fence.listIndent) line = line.slice(fence.listIndent);
        else inContainer = false;
      }
      if (inContainer) {
        mark(start, end);
        const closer = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
        if (closer && closer[1][0] === fence.marker && closer[1].length >= fence.length) fence = null;
        start = end;
        continue;
      }
      // A required quote or list marker disappeared: parse the raw line as a
      // new block, since a fenced block has no lazy container continuation.
      fence = null;
      line = rawLine;
    }

    let currentQuoteDepth = 0;
    for (;;) {
      const quote = /^ {0,3}>[ \t]?/.exec(line);
      if (!quote) break;
      currentQuoteDepth++;
      line = line.slice(quote[0].length);
    }
    if (currentQuoteDepth !== quoteDepth) {
      quoteDepth = currentQuoteDepth;
      listIndent = null;
      paragraphActive = false;
    }

    // Inside a list item, indentation is relative to its content column.
    // Four absolute spaces may still be ordinary list prose or a list fence.
    if (listIndent !== null && line.trim() !== '') {
      const spaces = /^( *)/.exec(line)![1].length;
      if (spaces >= listIndent) line = line.slice(listIndent);
      else {
        listIndent = null;
        paragraphActive = false;
      }
    }

    if (line.trim() === '') {
      paragraphActive = false;
    } else {
      const listMarker = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|$)/.exec(line);
      if (listMarker) {
        listIndent = (listIndent ?? 0) + listMarker[0].length;
        line = line.slice(listMarker[0].length);
        paragraphActive = false;
      }
      const opener = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (opener && (opener[1][0] === '~' || !opener[2].includes('`'))) {
        fence = { marker: opener[1][0], length: opener[1].length, quoteDepth, listIndent };
        mark(start, end);
        paragraphActive = false;
      } else if (!paragraphActive && /^(?: {4}|\t)/.test(line)) {
        mark(start, end);
      } else if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
        paragraphActive = false;
      } else {
        paragraphActive = true;
      }
    }
    start = end;
  }

  // A code span closes at the next run of exactly the opener's length.
  // Runs inside fenced or indented blocks cannot open or close one.
  const runs: Array<{ start: number; end: number; length: number; escaped: boolean }> = [];
  for (let i = 0; i < body.length;) {
    if (mask[i] || body[i] !== '`') { i++; continue; }
    const start = i;
    while (i < body.length && !mask[i] && body[i] === '`') i++;
    let escapes = 0;
    while (start - escapes - 1 >= 0 && body[start - escapes - 1] === '\\') escapes++;
    runs.push({ start, end: i, length: i - start, escaped: escapes % 2 === 1 });
  }
  const next = new Array<number>(runs.length).fill(-1);
  const nextByLength = new Map<number, number>();
  for (let i = runs.length - 1; i >= 0; i--) {
    next[i] = nextByLength.get(runs[i].length) ?? -1;
    nextByLength.set(runs[i].length, i);
  }
  for (let i = 0; i < runs.length;) {
    if (runs[i].escaped) { i++; continue; }
    const close = next[i];
    if (close < 0) { i++; continue; }
    mark(runs[i].start, runs[close].end);
    i = close + 1;
  }
  return mask;
}

/**
 * Extract write-time mention tokens (cor:agt:020:04), excluding Markdown code
 * per Holger's #1423 ruling. Email boundaries and token spelling
 * retain the existing #939 behavior.
 */
function oldExtractMentions(body: string): string[] {
  const code = oldMarkdownCodeMask(body);
  const seen = new Set<string>();
  for (const match of body.matchAll(/(?<=^|[^A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9._-]*)/g)) {
    if (code[match.index]) continue;
    const token = match[1].replace(/[^A-Za-z0-9]+$/, '').toLowerCase();
    if (token) seen.add(token);
  }
  return [...seen];
}

function* allStrings(alphabet: string[], maxLen: number): Generator<string> {
  let layer = [''];
  yield '';
  for (let n = 1; n <= maxLen; n++) {
    const next: string[] = [];
    for (const s of layer) for (const c of alphabet) next.push(s + c);
    yield* next;
    layer = next;
  }
}

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TOKENS = [
  '@', '@', 'a', 'B', '1', '-', '.', '_', '--', 'x@y', '`', '``', '```', '~~~', '\n', '\n', '\n\n', '\r', '\r\n',
  ' ', '    ', '\t', '>', '> ', '- ', '1. ', '# ', '\\', ' ', ' ',
  '\u2029', // the paragraph separator (U+2028, the line separator, is the literal token above)
];

describe('mention scan matches the pre-#41 scan (hadron-internal#41 oracle)', () => {
  it('every string to length 7 over the token-trim and fence alphabet', () => {
    for (const s of allStrings(['@', 'a', '-', '`', '\n', '\r'], 7)) {
      expect({ s, m: extractMentions(s) }).toEqual({ s, m: oldExtractMentions(s) });
    }
  }, 60_000);

  it('seeded random bodies', () => {
    const next = rng(0x41c);
    for (let i = 0; i < 30_000; i++) {
      const n = 1 + Math.floor(next() * 16);
      let s = '';
      for (let k = 0; k < n; k++) s += TOKENS[Math.floor(next() * TOKENS.length)];
      expect({ i, s, m: extractMentions(s) }).toEqual({ i, s, m: oldExtractMentions(s) });
    }
  }, 60_000);
});

describe('mention trim, fixed table (hadron-internal#41)', () => {
  it.each([
    ['trailing punctuation is trimmed', 'hi @ada-- and @bo.', ['ada', 'bo']],
    ['inner punctuation stays', '@a--b @c.d_e', ['a--b', 'c.d_e']],
    ['a token of only a letter', '@a', ['a']],
    ['a CRLF fence masks its body (the trailing CR is stripped)', '```\r\n@x\n```\n@y', ['y']],
  ])('%s', (_name, body, expected) => {
    expect(extractMentions(body)).toEqual(expected);
  });
});

/* Budgets at the chat cap (65,536 characters), each in a child the parent kills. */
const CHAT_BUDGET_MS = 500;

describe('mention scan budgets in a killed child (hadron-internal#41)', () => {
  it.each([
    ['a fence run of 64,000 then a CR', `'\`'.repeat(64000) + '\\r @x y'`],
    ['a token of 64,000 dashes between two letters', `'@a' + '-'.repeat(64000) + 'b c'`],
  ])('%s', async (_name, build) => {
    const r = await runKilledChild(`
      const { extractMentions } = await import('./src/modules/platform/lib/teamChatMentions.ts');
      const s = ${build};
      if (s.length > 65536) throw new Error('over the chat cap');
      ready();
      done(extractMentions(s));
    `, { budgetMs: CHAT_BUDGET_MS });
    expect({ outcome: r.outcome, stderr: r.stderr.slice(0, 500) }).toEqual({ outcome: 'done', stderr: '' });
  }, 90_000);
});

/* Regex inventory: a supplement, not functional proof. Update only with a reviewed reason. */
describe('regex inventory (hadron-internal#41)', () => {
  it('teamChatMentions.ts holds only the reviewed literals', async () => {
    const { readFileSync } = await import('node:fs');
    const ts = (await import('typescript')).default;
    const file = 'src/modules/platform/lib/teamChatMentions.ts';
    const src = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const visit = (n: import('typescript').Node) => {
      if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) found.push(n.getText(src));
      ts.forEachChild(n, visit);
    };
    visit(src);
    expect(found).toEqual([
      '/\\r$/',
      '/^ {0,3}>[ \\t]?/',
      '/^( *)/',
      '/^ {0,3}(`+|~+)[ \\t]*$/',
      '/^ {0,3}>[ \\t]?/',
      '/^( *)/',
      '/^ {0,3}(?:[-+*]|\\d{1,9}[.)])(?:[ \\t]+|$)/',
      '/^ {0,3}(?=(`{3,}|~{3,}))\\1(.*)$/',
      '/^(?: {4}|\\t)/',
      '/^ {0,3}#{1,6}(?:[ \\t]|$)/',
      '/(?<=^|[^A-Za-z0-9._-])@([A-Za-z0-9][A-Za-z0-9._-]*)/g',
    ]);
  });
});
