/**
 * #5966 (cor:spc:030:02(b)): multiline hidden raw-text starts. Each body goes through the pass, the server's block follows, each reader renders
 * and linkedom and parse5 judge (#5369's harness).
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parse } from 'parse5';
import { describe, expect, it } from 'vitest';
import { escapeUnterminatedHtml, scansOfLastCallForTests } from './unterminatedHtml.js';

const reader = new commonmark.Parser();
const writer = new commonmark.HtmlRenderer();
const markdownIt = new MarkdownIt({ html: true });
const RENDERERS: Record<string, (md: string) => string> = {
  'commonmark.js': (md) => writer.render(reader.parse(md)),
  'markdown-it': (md) => markdownIt.render(md),
  marked: (md) => marked.parse(md, { async: false }),
};
const NAMES = Object.keys(RENDERERS);
const ALL = NAMES;
const RAW_SELECTOR = 'textarea,script,style,title,xmp,iframe,noembed,noframes,noscript,plaintext,template';
const RAW = new Set(['textarea', 'script', 'style', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);

interface TreeNode { nodeName: string; tagName?: string; value?: string; attrs?: { name: string; value: string }[]; childNodes?: TreeNode[]; content?: TreeNode }
/** The anchor in parse5's tree, and whether it is live (not in raw text, not in a template's content). */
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

function lives(body: string, renderer: string): boolean {
  const html = RENDERERS[renderer](`${body}\n\n<a id="srv-a"></a>\n\n## Heading Z\nstate`);
  const page = `<!doctype html><html><body>${html}</body></html>`;
  const { document } = parseHTML(page);
  const el = document.getElementById('srv-a');
  const linkedomLives = el !== null && el.tagName === 'A' && [...el.attributes].length === 1 && el.closest(RAW_SELECTOR) === null
    && (document.body.textContent ?? '').includes('Heading Z');
  const tree = parse(page) as unknown as TreeNode;
  const found = locate(tree, false, false);
  const parse5Lives = found !== null && found.live && found.el.tagName === 'a' && found.el.attrs?.length === 1 && shownText(tree).includes('Heading Z');
  return linkedomLives && parse5Lives;
}
const losers = (body: string): string[] => NAMES.filter((r) => !lives(body, r));



describe('#5966: the two named bodies keep the following anchor in every reader', () => {
  it.each([
    ['bogus end tag, multiline xmp', '</ <xmp\nfoo>\n<div>text</div>', '</ &lt;xmp\nfoo>\n<div>text</div>'],
    ['line-head div/ , multiline xmp', '<div/<xmp\nfoo>\n<img src=x>', '<div/&lt;xmp\nfoo>\n<img src=x>'],
    ['a numeric text prefix is no list marker, so four blanks after it indent nothing', '2024    </ <xmp\nfoo>\n<div>text</div>', '2024    </ &lt;xmp\nfoo>\n<div>text</div>'],
    ['an indented line before the opener is no context for it', '    text\n</ <xmp\nfoo>\n<div>text</div>', '    text\n</ &lt;xmp\nfoo>\n<div>text</div>'],
    ['four blanks of list padding are not indentation', '1.    </ <xmp\nfoo>\n<div>text</div>', '1.    </ &lt;xmp\nfoo>\n<div>text</div>'],
    ['four blanks between the opener and the start are not indentation', '</    <xmp\nfoo>\n<div>text</div>', '</    &lt;xmp\nfoo>\n<div>text</div>'],
  ])('%s: %j', (_label, body, expected) => {
    // As written the readers that lose the anchor are the ones named; after the pass it is escaped exactly there and every reader keeps it.
    expect(losers(body)).toEqual(body.startsWith('1.') ? ['commonmark.js', 'markdown-it'] : NAMES);
    const out = escapeUnterminatedHtml(body);
    expect(out).toBe(expected);
    expect(losers(out)).toEqual([]);
  });

  it.each([
    ['a template in the tail', '</ <xmp\nfoo>\n<template>x</template>'],
    ['a closing raw-text tag in the tail', '</ <xmp\nfoo>\n</xmp>'],
    ['an indented-code start after a list marker', '1.     <!<script\nx></p>'],
    ['five blanks after a list marker: the content is indented code', '1.     </ <xmp\nfoo>\n<div>text</div>'],
    ['a non-plain list marker keeps the earlier prefix rule', '-    </ <xmp\nfoo>\n<div>text</div>'],
    ['a start on a line indented by four blanks', '    </ <xmp\nfoo>\n<div>text</div>'],
    ['a blank and a tab at the head of the line', ' \t</ <xmp\nfoo>\n<div>text</div>'],
    ['a tab in a list marker\'s padding is indentation (a limit: main\'s result stays)', '1.\t    </ <xmp\nfoo>\n<div>text</div>'],
    ['a start on a tab-indented line', '\t</ <xmp\nfoo>\n<div>text</div>'],
  ])('left as main left it: %s: %j', (_label, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });
});

// The alphabet joins multiline starts to malformed openers, end tags, container markers, exposed raw elements and ordinary markup.
const START = ['</ <xmp\nfoo>', '<div/<xmp\nfoo>', '<!<script\nx>', '</ <iframe\n>', '</ <title\nq>', '<div/<style\n a>', '</ <textarea\nz>'];
const OPEN = ['<', '</ ', '<!', '<div/', '<!-', '<![', '<?', '<p/', '</'];
const END = ['</div>', '</xmp>', '</p>', '</script>', '</title>', '</style>', '</textarea>'];
const CONT = ['> ', '- ', '1. ', '  ', '    ', '```\n', '> > '];
const RAWEL = ['<script>', '<style>', '<textarea>', '<title>', '<xmp>', '<iframe>', '<noscript>', '<plaintext>', '<template>'];
const MISC = ['&', '*', '`', '-', '<i>', '</i>', '<b x=y>', '_', '\\', '&lt;', '# ', '---', '[a](b)', '<div>', '<img src=x>', 'text', 'foo>', '\n', '\n\n', ' ', '<a>', '</a>', '<b>', '<!-- c -->', '>'];
const ALPHA = [...START, ...START, ...OPEN, ...END, ...CONT, ...RAWEL, ...MISC];
const N = 4000;

/**
 * The differential run the issue asks for, off unless H_BASELINE names a copy of main's `unterminatedHtml.ts` (`git show origin/main:src/lib/specDocument/unterminatedHtml.ts > /tmp/baseMain.ts`):
 * H_N bodies (default 4000) from the alphabet above, seeded by H_SEED. A regression pair is a reader that keeps the anchor on main's output and loses it on this one;
 * an over-escape is a body this pass changes (and main did not) that no reader loses as written. Pass: 0 and 0.
 */
it.skipIf(!process.env.H_BASELINE)('differential run against main: 0 regression pairs and 0 new over-escapes', async () => {
  const base = (await import(/* @vite-ignore */ process.env.H_BASELINE as string)) as { escapeUnterminatedHtml: (s: string) => string };
  const total = Number(process.env.H_N ?? N);
  const seed0 = Number(process.env.H_SEED ?? 5966);
  // A bad count or seed would pass after exercising nothing, or silently change the sequence.
  expect(Number.isSafeInteger(total) && total > 0, 'H_N must be a positive safe integer').toBe(true);
  expect(Number.isSafeInteger(seed0), 'H_SEED must be an integer').toBe(true);
  let s2 = seed0;
  const r2 = () => (s2 = (s2 * 1664525 + 1013904223) >>> 0) / 2 ** 32;
  const free = process.env.H_FREE !== undefined;
  const regress: string[] = [];
  const over: string[] = [];
  let changed = 0;
  for (let n = 0; n < total; n += 1) {
    let body = free ? '' : START[Math.floor(r2() * START.length)];
    const k = free ? 2 + Math.floor(r2() * 8) : Math.floor(r2() * 5);
    for (let j = 0; j < k; j += 1) body += ALPHA[Math.floor(r2() * ALPHA.length)];
    if (r2() < 0.3) body = ALPHA[Math.floor(r2() * ALPHA.length)] + body;
    const before = base.escapeUnterminatedHtml(body);
    const after = escapeUnterminatedHtml(body);
    if (before === after) continue;
    changed += 1;
    const lose = NAMES.filter((r) => lives(before, r) && !lives(after, r));
    if (lose.length > 0) regress.push(`${JSON.stringify(body)} ${lose}`);
    // A new over-escape: main left the body as written, this pass changed it, and no reader loses it as written.
    if (before === body && NAMES.every((r) => lives(body, r))) over.push(JSON.stringify(body));
  }
  console.log(`#5966 differential: ${total} bodies, ${changed} changed, ${regress.length} regression bodies, ${over.length} new over-escapes ${over.slice(0, 5).join(" ")}`);
  expect(regress).toEqual([]);
  expect(over).toEqual([]);
}, 3_600_000);

describe('#5966: a body no reader loses is returned byte for byte (and a raw-like tail keeps main\'s result)', () => {
  it.each([
    ['inert end tag after a plain line', 'plain\n</div>'],
    ['multiline start inside an HTML block', '<div>\n</ <xmp\nfoo>\n</div>'],
    ['non-plain prefix keeps main', '<!\n<p>text</<xmp\no>'],
  ])('%s: %j', (_label, body) => {
    expect(NAMES.every((r) => lives(body, r))).toBe(true);
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });
});
