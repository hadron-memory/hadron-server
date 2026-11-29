/**
 * #5428 (cor:spc:030:02 (b)): a balanced fence written right after a line-head declaration (`<!DOCTYPE html>` + three backticks, the body, three
 * backticks) hid a later unterminated comment opener from the walk, which left it as written; the server's anchor after it was lost in every
 * reader. The harness is #5384's: the body goes through the pass, the anchor block follows, each reader renders and linkedom and parse5 judge.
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
const RAW = new Set(['textarea', 'script', 'style', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext']);
// linkedom has no template content of its own, so the anchor inside a `template` counts as not live there as it does in raw text.
const RAW_SELECTOR = [...RAW, 'template'].join(',');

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

describe('#5428 a balanced fence after a line-head declaration does not hide a trailing comment opener', () => {
  it.each([
    ['the issue body', '<!DOCTYPE html>```\nx\n```\n§<!--'],
    ['a tilde fence', '<!DOCTYPE html>~~~\nx\n~~~\n§<!--'],
    ['an info string on the opener', '<!DOCTYPE html>```js\nx\n```\n§<!--'],
    ['a blank line before the opener', '<!DOCTYPE html>```\nx\n```\n\n§<!--'],
  ] as Array<[string, string]>)('%s', (_l, template) => {
    const body = template.replace(/§/g, '');
    const out = escapeUnterminatedHtml(body);
    expect(out).toBe(template.replace(/§</g, '&lt;'));
    expect(escapeUnterminatedHtml(out)).toBe(out);
    // marked reads the fence as closed, so the `<!--` was live there: lost before, kept now. commonmark.js and markdown-it read
    // the line-3 backticks as an opener that nothing closes, so they hold the anchor as code however the `<` is written (the unclosed-fence class,
    // not this one): they still lose it.
    expect(losers(body)).toContain('marked');
    expect(losers(out)).toEqual(['commonmark.js', 'markdown-it']);
  });

  // BLIND F1 (Bianca, c84cb4a1): the lines between the opener and its closer are live in the commonmark.js/markdown-it model (their phantom fence
  // opens only at the closer line), so a construct on a body line must still be escaped. The marked walk skips those lines; the other walk does not.
  it.each([
    ['a comment opener on the body line', '<!DOCTYPE html>```\n§<!--\n```\n'],
    ['an open tag on the body line', '<!DOCTYPE html>```\nx §<b\n```\n'],
    ['a body line and a trailing opener', '<!DOCTYPE html>```\n§<!--\n```\n§<!--'],
  ] as Array<[string, string]>)('%s is escaped', (_l, template) => {
    const out = escapeUnterminatedHtml(template.replace(/§/g, ''));
    expect(out).toBe(template.replace(/§</g, '&lt;'));
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  it('the controls the issue filed escape as before', () => {
    expect(escapeUnterminatedHtml('x\n```\nx\n```\n<!--')).toBe('x\n```\nx\n```\n&lt;!--');
    expect(escapeUnterminatedHtml('y\n<!--')).toBe('y\n&lt;!--');
  });
});
