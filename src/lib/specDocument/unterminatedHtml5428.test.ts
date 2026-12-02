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

/**
 * #5543 (P3-b) — the case templates mark each `<` the pass escapes with a `§` just before it. `input` drops every marker; `expected` writes each
 * marked `<` as `&lt;`. A marker not followed by `<` is a mistake in the template, so both refuse it rather than pass it through one way only.
 */
function checkedTemplate(template: string): string {
  if (/§(?!<)/.test(template)) throw new Error(`a § marker not followed by '<' in ${JSON.stringify(template)}`);
  return template;
}
const input = (template: string): string => checkedTemplate(template).replace(/§</g, '<');
const expected = (template: string): string => checkedTemplate(template).replace(/§</g, '&lt;');

describe('#5428 a balanced fence after a line-head declaration does not hide a trailing comment opener', () => {
  it.each([
    ['the issue body', '<!DOCTYPE html>```\nx\n```\n§<!--'],
    ['a tilde fence', '<!DOCTYPE html>~~~\nx\n~~~\n§<!--'],
    ['an info string on the opener', '<!DOCTYPE html>```js\nx\n```\n§<!--'],
    ['a blank line before the comment opener', '<!DOCTYPE html>```\nx\n```\n\n§<!--'],
    // #5543 (F5 b, c, d): a closer run longer than the opener's, and one that goes on in tildes (marked's closer takes any run of both); CRLF line
    // ends; a second declaration right after the first one's `>` (it starts a block exactly when the first did).
    ['a longer closer run', '<!DOCTYPE html>```\nx\n`````\n§<!--'],
    ['a closer run that goes on in tildes', '<!DOCTYPE html>```\nx\n```~~\n§<!--'],
    ['CRLF line ends', '<!DOCTYPE html>```\r\nx\r\n```\r\n§<!--'],
    ['two declarations on the line', '<!DOCTYPE html><!DOCTYPE x>```\nx\n```\n§<!--'],
  ] as Array<[string, string]>)('%s', (_l, template) => {
    const body = input(template);
    const out = escapeUnterminatedHtml(body);
    expect(out).toBe(expected(template));
    expect(escapeUnterminatedHtml(out)).toBe(out);
    // marked reads the fence as closed, so the `<!--` was live there: lost before, kept now. commonmark.js and markdown-it read
    // the closer line's backticks as an opener that nothing closes, so they hold the anchor as code however the `<` is written (the unclosed-fence class,
    // not this one): they still lose it. Before the pass, every reader loses it (#5543 F5 e: the whole list, not only marked).
    expect(losers(body)).toEqual(NAMES);
    expect(losers(out)).toEqual(['commonmark.js', 'markdown-it']);
  });

  // BLIND F1 (Bianca, c84cb4a1): the lines between the opener and its closer are live in the commonmark.js/markdown-it model (their phantom fence
  // opens only at the closer line), so a construct on a body line must still be escaped. The marked walk skips those lines; the other walk does not.
  it.each([
    ['a comment opener on the body line', '<!DOCTYPE html>```\n§<!--\n```\n'],
    // #5543 (P3-a): over-escape kept on purpose. marked holds `x <b` as code, so for marked the `&lt;` is not needed; the other walk reads this
    // line live and must escape it. Display only: the escape moves no reader's anchor (#5722; the readers are pinned in the case below).
    ['an open tag on the body line', '<!DOCTYPE html>```\nx §<b\n```\n'],
    ['a body line and a trailing opener', '<!DOCTYPE html>```\n§<!--\n```\n§<!--'],
  ] as Array<[string, string]>)('%s is escaped', (_l, template) => {
    const out = escapeUnterminatedHtml(input(template));
    expect(out).toBe(expected(template));
    expect(escapeUnterminatedHtml(out)).toBe(out);
  });

  // #5722 (F1 of #5690's blind seat): what the over-escape above does to the anchor, per reader. marked closes the fence and keeps the anchor,
  // before the pass and after it. commonmark.js and markdown-it read the closer line's backticks as an opener that nothing closes, so the anchor
  // sits in their code block whether or not the `<` is escaped (the unclosed-fence class): they lose it before and after. The over-escape changes
  // neither set; a pass that broke marked's closed fence would put marked among the losers and fail here.
  it('an open tag on the body line: the over-escape keeps the anchor in marked and moves no reader', () => {
    const body = input('<!DOCTYPE html>```\nx §<b\n```\n');
    const out = escapeUnterminatedHtml(body);
    expect(losers(body)).toEqual(['commonmark.js', 'markdown-it']);
    expect(losers(out)).toEqual(['commonmark.js', 'markdown-it']);
  });

  // #5543 (F5 a): the fence marked opens after the declaration's `>` stays unclosed, so the closed-fence path must not take it: the opener's run is
  // written as character references (#5320) and the trailing opener is escaped, exactly as before #5428.
  it('a marked fence that nothing closes keeps the unclosed-fence path', () => {
    const body = '<!DOCTYPE html>```\nx\n<!--';
    const out = escapeUnterminatedHtml(body);
    expect(out).toBe('<!DOCTYPE html>&#96;&#96;&#96;\nx\n&lt;!--');
    expect(escapeUnterminatedHtml(out)).toBe(out);
    expect(losers(out)).toEqual([]);
  });

  it('the controls the issue filed escape as before', () => {
    expect(escapeUnterminatedHtml('x\n```\nx\n```\n<!--')).toBe('x\n```\nx\n```\n&lt;!--');
    expect(escapeUnterminatedHtml('y\n<!--')).toBe('y\n&lt;!--');
  });
});
