import { describe, expect, it } from 'vitest';
import { splitNodeUrn } from '@hadron-memory/urn-lib-js';
import {
  IncludeSyntaxError, TooManyIncludeTags, locateIncludeTags, locateLiteralIncludeTags, maskCode,
} from './parseIncludeTags.js';

/*
 * hadron-internal#41: reference oracle. The functions below are the parser as it stood before
 * #41 (main d160633a), copied verbatim, regexes included. The scanners that replaced them must
 * give the same mask, the same tags in the same order and the same refusals; this file is the
 * guard against semantic drift, and it is green on the old code by design.
 */

function oldMaskCode(content: string): string {
  const lines = content.split('\n');
  let fence: string | null = null;
  let prevBlank = true;
  let inIndented = false;
  const blocks = lines.map(line => {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && fenceMatch[2].trim() === '') fence = null;
      return ' '.repeat(line.length);
    }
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
  const out: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length === 0) return;
    const text = para.join('\n').replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, m => m.replace(/[^\n]/g, ' '));
    out.push(...text.split('\n'));
    para = [];
  };
  for (const line of blocks) {
    if (line.trim() === '') { flush(); out.push(line); } else para.push(line);
  }
  flush();
  return out.join('\n');
}

const OLD_TAG = /\{\{>\s*([^}]*?)\s*\}\}/g;

function oldLocateLiteralIncludeTags(content: string, masked: string = content.includes('{{>') ? oldMaskCode(content) : content) {
  if (!content.includes('{{>')) return [];
  const literal: Array<{ index: number; raw: string }> = [];
  const active = masked.matchAll(OLD_TAG);
  let current = active.next();
  for (const m of content.matchAll(OLD_TAG)) {
    const start = m.index!;
    const end = start + m[0].length;
    while (!current.done && current.value.index! + current.value[0].length <= start) current = active.next();
    if (!current.done && current.value.index! < end) continue;
    literal.push({ index: start, raw: m[0] });
  }
  return literal;
}

function oldLocateIncludeTags(content: string, maxTags = Infinity, masked?: string) {
  if (!content.includes('{{>')) return [];
  masked ??= oldMaskCode(content);
  const tags: any[] = [];
  for (const m of masked.matchAll(OLD_TAG)) {
    const raw = content.slice(m.index!, m.index! + m[0].length);
    const parts = m[1].split(/\s+/).filter(Boolean);
    const target = parts.shift();
    if (!target) throw new IncludeSyntaxError(raw, 'missing target');
    const settings: any = {};
    for (const p of parts) {
      const rev = /^rev=(\d+)$/.exec(p);
      if (rev && Number(rev[1]) > 0 && settings.rev === undefined) settings.rev = Number(rev[1]);
      else if (p === 'approved' && !settings.approved) settings.approved = true;
      else if (p === 'signed' && !settings.signed) settings.signed = true;
      else throw new IncludeSyntaxError(raw, `unknown or repeated setting "${p}"`);
    }
    if (target.startsWith('hrn:node:')) {
      if (target.includes('::')) throw new IncludeSyntaxError(raw, 'target must be a flat v2 node URN');
      try {
        splitNodeUrn(target);
      } catch {
        throw new IncludeSyntaxError(raw, 'target is not a valid node URN');
      }
      if (tags.length >= maxTags) throw new TooManyIncludeTags();
      tags.push({ kind: 'urn', target, settings, raw, index: m.index! });
    } else {
      if (tags.length >= maxTags) throw new TooManyIncludeTags();
      tags.push({ kind: 'loc', target, settings, raw, index: m.index! });
    }
  }
  return tags;
}

/** The outcome of a call as plain data: its value, or the refusal's class and message. */
function outcome(fn: () => unknown): unknown {
  try {
    return { ok: fn() };
  } catch (e) {
    return { threw: (e as Error).name, message: (e as Error).message };
  }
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

/** mulberry32: a fixed seed, so a mismatch reproduces. */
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
  '{{>', '{{>', '}}', '}', '{', '>', ' ', ' ', 'a', 'b', 'rev=1', 'rev=0', 'approved', 'signed', 'x y',
  '`', '`', '``', '```', '````', '~~~', '\n', '\n', '\n\n', '\r', '\r\n', '    ', '\t', ' ', ' ',
  ' ', '﻿', 'hrn:node:a:b', 'hrn:node:', 'hrn:node:a::b', '\\',
];

function randomBody(next: () => number, maxTokens: number): string {
  const n = 1 + Math.floor(next() * maxTokens);
  let s = '';
  for (let i = 0; i < n; i++) s += TOKENS[Math.floor(next() * TOKENS.length)];
  return s;
}

describe('include scanners match the pre-#41 parser (hadron-internal#41 oracle)', () => {
  it('maskCode: every string to length 10 over backtick, letter and newline', () => {
    let n = 0;
    for (const s of allStrings(['`', 'a', '\n'], 10)) {
      if (maskCode(s) !== oldMaskCode(s)) expect({ s, got: maskCode(s) }).toEqual({ s, got: oldMaskCode(s) });
      n++;
    }
    expect(n).toBe(88573);
  }, 60_000);

  it('maskCode: every string to length 6 over six symbols (fences, CR, tilde, space)', () => {
    for (const s of allStrings(['`', 'a', '\n', ' ', '\r', '~'], 6)) {
      if (maskCode(s) !== oldMaskCode(s)) expect({ s, got: maskCode(s) }).toEqual({ s, got: oldMaskCode(s) });
    }
  }, 60_000);

  it('tags and literal tags: every string to length 7 over the tag alphabet', () => {
    for (const s of allStrings(['{', '>', '}', ' ', 'a'], 7)) {
      const blank = ' '.repeat(s.length);
      expect(outcome(() => locateIncludeTags(s, Infinity, s))).toEqual(outcome(() => oldLocateIncludeTags(s, Infinity, s)));
      expect(locateLiteralIncludeTags(s, blank)).toEqual(oldLocateLiteralIncludeTags(s, blank));
    }
  }, 60_000);

  it('seeded random bodies: mask, tags, literal tags and both refusals under several caps', () => {
    const next = rng(0x41);
    for (let i = 0; i < 30_000; i++) {
      const s = randomBody(next, 14);
      const ctx = { i, s };
      expect({ ...ctx, mask: maskCode(s) }).toEqual({ ...ctx, mask: oldMaskCode(s) });
      expect({ ...ctx, literal: locateLiteralIncludeTags(s) }).toEqual({ ...ctx, literal: oldLocateLiteralIncludeTags(s) });
      // Every raw match, unmasked: the literal walk against a mask with no tags in it.
      const blank = ' '.repeat(s.length);
      expect({ ...ctx, raw: locateLiteralIncludeTags(s, blank) }).toEqual({ ...ctx, raw: oldLocateLiteralIncludeTags(s, blank) });
      for (const cap of [Infinity, 0, 1, 2]) {
        expect({ ...ctx, cap, r: outcome(() => locateIncludeTags(s, cap)) }).toEqual({ ...ctx, cap, r: outcome(() => oldLocateIncludeTags(s, cap)) });
      }
      // Unmasked parse: every `{{>` the raw scan sees, settings and errors included.
      expect({ ...ctx, r: outcome(() => locateIncludeTags(s, Infinity, s)) }).toEqual({ ...ctx, r: outcome(() => oldLocateIncludeTags(s, Infinity, s)) });
    }
  }, 60_000);
});
