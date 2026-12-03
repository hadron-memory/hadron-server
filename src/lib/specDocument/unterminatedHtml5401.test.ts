/**
 * #5401 (cor:spc:030:02, the escape/close class of option (b)): four shapes where the anchor was lost ON MAIN as written, each with its own rule.
 * Same oracle as #5369: the pass, then the server's block, then three Markdown readers, then linkedom and parse5. [body, the pass's output]
 * pairs have `§` where the pass escapes a `<`; "losers" are the readers that lose the anchor.
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parse } from 'parse5';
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



const check = (marked_: string, lose: string[]): void => {
  const body = marked_.replace(/§/g, '<');
  const out = escapeUnterminatedHtml(body);
  expect(out).toBe(marked_.replace(/§/g, '&lt;'));
  expect(escapeUnterminatedHtml(out)).toBe(out);
  expect(losers(body)).toEqual(lose);
  expect(losers(out)).toEqual([]);
};
const left = (body: string): void => {
  expect(escapeUnterminatedHtml(body)).toBe(body);
  expect(losers(body)).toEqual([]);
};

describe('#5401 item 1: a mid-line `<?>` is no complete processing instruction to a reader', () => {
  it.each([
    // All three readers run `<?>` to the next `?>`, which holds a CDATA start the walk had read as escaped text.
    ['a later `?>` takes what lies between', 'x§?>\\<![CDATA[?>', ALL],
    // markdown-it reads `<?>` as an unclosed construct and every later comment or declaration of the paragraph as text.
    ['a comment after it, markdown-it', 'x§?><!--<style>-->', ['markdown-it']],
    ['a declaration after it, markdown-it', 'x§?><!x <title>', ['markdown-it']],
  ] as Array<[string, string, string[]]>)('%s: %j', (_label, marked_, lose) => check(marked_, lose));

  it.each([
    ['alone: text to every reader', 'x<?>'],
    ['with only tags after it', 'x<?> <b>y</b>'],
    // At a line head the block ends at once (CommonMark, markdown-it), so the `<?>` is complete.
    ['at a line head', '<?>- a\n<!x>'],
    ['after a bare CR', '\r<?><!--a-->'],
    ['inside an HTML block line', '<?php<!--?><?></\r<?<<<textarea>'],
  ])('left as written, %s: %j', (_label, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });
});

describe('#5401 item 2: a code span does not cross a bare CR that starts a block', () => {
  it.each([
    ['CDATA after the CR, commonmark.js and markdown-it', '`a\r§![CDATA[x`', ['commonmark.js', 'markdown-it']],
    ['a comment after the CR, every reader', '`a\r§!--x`', ALL],
  ] as Array<[string, string, string[]]>)('%s: %j', (_label, marked_, lose) => check(marked_, lose));

  it.each([
    ['a CR with no block line after it', '`a\rb`'],
  ])('left as written, %s: %j', (_label, body) => left(body));
});

describe('#5401 item 3: a hidden tag behind text the walk once turned down', () => {
  it.each([
    ['a `<` before it', '<!§<title>', ALL],
    ['`</` before it', '<!§/<title>', ALL],
    ['a backtick with none after the tag', '<!`§title>', ALL],
    ['a backslash that escapes nothing', 'x<!\\ §script>', ALL],
  ] as Array<[string, string, string[]]>)('%s: %j', (_label, marked_, lose) => {
    // `<!<<title>` holds two `<`: only the one that starts the tag is escaped.
    if (marked_.startsWith('<!§<')) {
      const body = '<!<<title>';
      expect(escapeUnterminatedHtml(body)).toBe('<!<&lt;title>');
      expect(losers(body)).toEqual(lose);
      expect(losers(escapeUnterminatedHtml(body))).toEqual([]);
    } else if (marked_.startsWith('<!§/')) {
      const body = '<!</<title>';
      expect(escapeUnterminatedHtml(body)).toBe('<!</&lt;title>');
      expect(losers(body)).toEqual(lose);
      expect(losers(escapeUnterminatedHtml(body))).toEqual([]);
    } else check(marked_, lose);
  });

  // The boundary of the raw-start test (blind re-rate at f6b5f07d): a raw-text start AT the comment (`firstRawStart == at`, a line-head
  // `<script/` is both the `<div/`-style candidate and the first raw start) is not "before" it, so the precise test runs and escapes the hidden tag.
  // Reading the boundary as `<=` would take the strict test there and leave the `<xmp>` live: every reader then loses the anchor.
  it.each([
    ['a script end tag after it', '<script/<!<xmp>\n</script>', '<script/<!&lt;xmp>\n</script>'],
    ['a style start, an xmp end tag after it', '<style/<!<xmp></xmp>', '&lt;style/<!&lt;xmp></xmp>'],
    ['after a paragraph', 'x\n\n<script/<!<xmp>\n</script>', 'x\n\n<script/<!&lt;xmp>\n</script>'],
  ])('a raw start that is the candidate itself, %s: %j', (_label, body, expected) => {
    expect(escapeUnterminatedHtml(body)).toBe(expected);
    expect(escapeUnterminatedHtml(expected)).toBe(expected);
    expect(losers(expected)).toEqual([]);
  });

  it.each([
    // A construct Markdown closes around the tag hides it; an element already open before it masks it.
    '<!<!--x<title>-->', '<!<textarea><!<<title></textarea>', '<!<style><!</<iframe></style>', 'x<!`<title>`',
  ])('left as written: %j', (body) => left(body));
});

describe('#5401 item 4: markdown-it\'s link-label backtick cache', () => {
  it.each([
    ['a pair of runs after an unclosed `[`', '[```§textarea>```</style>```', ['markdown-it']],
  ] as Array<[string, string, string[]]>)('%s: %j', (_label, marked_, lose) => check(marked_, lose));

  it.each([
    ['a `[` that a `]` closes', '[a](```<textarea>```</style>```'],
    ['no tag in the span', 'x [```b```'],
    ['no `[`', '```<textarea>```</style>``` '],
    // Blind F1: every run pairs, so markdown-it's scan finds no unpaired one and the span is a code span (the visible text is unchanged).
    ['a stray `[` and every run paired', '[```<textarea>``` ``x``'],
    ['a stray `[` and two paired spans', '[`<b>` `<i>`'],
  ])('left as written, %s: %j', (_label, body) => {
    expect(escapeUnterminatedHtml(body)).toBe(body);
  });

  it('a text of brackets costs one search per `]`, not one per `[`', () => {
    const body = '['.repeat(200000) + '`a` `b`';
    const started = performance.now();
    escapeUnterminatedHtml(body);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});
