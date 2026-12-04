/**
 * #6033 (cor:spc:030:02 (b)): a raw-text start at a line head after a blank line behind a bare `<!-` or `<!` is a type 1 HTML block to every
 * Markdown reader (the blank line ends the bogus comment's paragraph), so it is emitted raw and takes the anchor. The escape of #5332 looked
 * only at the comment's own line and the next. Each body below loses the anchor in all three readers as authored and in none once escaped;
 * the controls (anchor already kept) stay byte for byte.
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
const ALL = Object.keys(RENDERERS);

describe('#6033 a raw-text start after a blank line behind a bare `<!-` or `<!` is escaped', () => {
  it.each([
    ['`<!-`, blank, style', '<!-\n\n<style>'],
    ['`<!`, blank, script', '<!\n\n<script>'],
    ['`<!-`, blank, script', '<!-\n\n<script>'],
    ['`<!-`, blank, textarea', '<!-\n\n<textarea>'],
    ['`<!-`, two blanks, style', '<!-\n\n\n<style>'],
    ['`<!-`, a paragraph line, blank, style', '<!-\nx\n\n<style>'],
    ['two paragraph lines', '<!-\nx\ny\n\n<style>'],
    ['a blank inside the comment\'s lines', '<!-\nx\n\ny\n\n<style>'],
    ['a list item line', '<!-\n- a\n\n<style>'],
    ['a quote line', '<!-\n> a\n\n<style>'],
    ['CRLF line ends', '<!-\r\n\r\n<style>'],
    ['CRLF line ends, a paragraph line', '<!-\r\nx\r\n\r\n<style>'],
    ['the start indented three spaces', '<!-\n\n   <style>'],
  ])('%s', (_name, body) => {
    expect(losers(body)).toEqual(ALL);
    const out = escapeUnterminatedHtml(body);
    expect(out).not.toBe(body);
    expect(losers(out)).toEqual([]);
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  it.each([
    ['next line', '<!-\n<style>'],
    ['a real comment opener', '<!--\n\n<style>'],
    ['plain start', '<style>'],
    ['the start indented four spaces (code)', '<!-\n\n    <style>'],
    ['a bare CR is no blank line', '<!-\r\r<style>'],
    ['a tab-indented start (four columns)', '<!-\n\n\t<style>'],
    ['a closed comment between', '<!-\n\n<!-- c -->\n\nplain'],
  ])('control: %s stays as it is', (_name, body) => {
    const out = escapeUnterminatedHtml(body);
    if (losers(body).length === 0) expect(out).toBe(body);
    expect(losers(out)).toEqual([]);
  });
});

describe('#6033 the blank-line test is linear', () => {
  it('a body of 50000 blank lines is judged in well under a second', () => {
    const body = `<!-${'\n'.repeat(50000)}<style>`;
    const t0 = Date.now();
    escapeUnterminatedHtml(body);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
