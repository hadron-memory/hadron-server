/**
 * #5457 (cor:spc:030:02 (b)): a tab after an HTML block's tag name starts no block in marked (it needs a space, `>` or the line's end), so
 * marked reads `<div\t<xmp>` as paragraph text and leaves the raw-text start live, where CommonMark and markdown-it start a type 6 block
 * and keep the anchor. The start is escaped (`§` marks each escaped `<`). The control: a space keeps the body byte for byte.
 *
 * The pins read third-party renderers (`losers(body)` equals `['marked']` is marked's behavior at the pinned version); the escaper's own
 * output is the contract. The tab clause is scoped to marked's walk: CommonMark starts a block there, and the walk's other reader keeps its result.
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { describe, expect, it } from 'vitest';
import { escapeUnterminatedHtml } from './unterminatedHtml.js';

const reader = new commonmark.Parser();
const writer = new commonmark.HtmlRenderer();
const markdownIt = new MarkdownIt({ html: true });
const RENDERERS: Record<string, (md: string) => string> = {
  'commonmark.js': (md) => writer.render(reader.parse(md)),
  'markdown-it': (md) => markdownIt.render(md),
  marked: (md) => marked.parse(md, { async: false }),
};
const lives = (body: string, renderer: string): boolean => {
  const html = RENDERERS[renderer](`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const el = document.getElementById('srv-a');
  return el !== null && el.tagName === 'A' && [...el.attributes].length === 1
    && el.closest('textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,plaintext,template') === null
    && (document.body.textContent ?? '').includes('Heading Z');
};
const losers = (body: string) => Object.keys(RENDERERS).filter((r) => !lives(body, r));

describe('#5457 a raw-text start behind a line-head block name and a tab is escaped', () => {
  it.each([
    ['the filed body', 'a\n<div\t§xmp>'],
    ['the line alone', '<div\t§xmp>'],
    ['a script start after a p', 'a\n<p\t§script>'],
    ['a script start after a div', 'a\n<div\t§script>'],
    ['a style start after a table', 'a\n<table\t§style>'],
  ] as Array<[string, string]>)('%s', (_label, withMarks) => {
    const body = withMarks.replace(/§/g, '<');
    const out = escapeUnterminatedHtml(body);
    expect(out).toBe(withMarks.replace(/§/g, '&lt;'));
    expect(escapeUnterminatedHtml(out)).toBe(out);
    expect(losers(body)).toEqual(['marked']);
    expect(losers(out)).toEqual([]);
  });

  it.each([
    ['a space instead of the tab', 'a\n<div <xmp>'],
    ['a space, line alone', '<div <xmp>'],
  ])('over-escape control: %s stays as written', (_label, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });

  // BLIND F1 (at 4a86edae): other tab shapes, pinned on the scanner's output (escaped, idempotent, no reader loses the anchor).
  it.each([
    ['a non-block name', 'a\n<span\t§xmp>'],
    ['not at the line start', 'a <div\t§xmp>'],
    ['in a quote', '> <div\t§xmp>'],
    ['an end tag', '</div\t§xmp>'],
  ] as Array<[string, string]>)('other shape: %s', (_label, withMarks) => {
    const body = withMarks.replace(/§/g, '<');
    const out = escapeUnterminatedHtml(body);
    expect(out).toBe(withMarks.replace(/§/g, '&lt;'));
    expect(escapeUnterminatedHtml(out)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  it.each([
    ['a tab then the tag end', '<div\t>'],
    // #6105: this was pinned escaped here (#5457's over-escape); all three readers keep the anchor as written, so it is left alone.
    ['a raw-text start in a quoted value (#6105)', '<div\tx="<xmp>">'],
  ])('stays as written: %s', (_label, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });
});
