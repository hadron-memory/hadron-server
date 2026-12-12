/**
 * #6105 (cor:spc:030:02 (b)): #5457 escaped a raw-text start behind a line-head block name and a tab. Where the tab line is a complete tag to
 * the readers and the start sits in a quoted value (`<div\tx="<xmp>">`), the anchor survives as written in commonmark.js, markdown-it and
 * marked, so the escape is an over-escape and is removed. Controls: the `/` case keeps its escape byte for byte (the readers differ there),
 * the unquoted tab start stays escaped (#5457), and a space case stays as written.
 *
 * The pins read third-party renderers; the escaper's own output is the contract (`§` marks an escaped `<`).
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

describe('#6105 a raw-text start in a quoted value after a line-head block name and a tab is left as written', () => {
  it.each([
    ['the issue body', '<div\tx="<xmp>">'],
    ['after a paragraph', 'a\n<div\tx="<xmp>">'],
    ['a script start', '<p\tx="<script>">'],
    ['a single-quoted value', "<div\tx='<xmp>'>"],
  ])('%s', (_label, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });

  it('controls: the `/` case keeps its escape; the unquoted tab start stays escaped; a space stays as written', () => {
    expect(escapeUnterminatedHtml('<div/x="<xmp>">')).toBe('<div/x="&lt;xmp>">');
    expect(escapeUnterminatedHtml('<div\t<xmp>')).toBe('<div\t&lt;xmp>');
    expect(escapeUnterminatedHtml('a\n<div\t<xmp>')).toBe('a\n<div\t&lt;xmp>');
    expect(escapeUnterminatedHtml('<div <xmp>')).toBe('<div <xmp>');
  });
});
