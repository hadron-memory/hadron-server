/**
 * #5964 — `stepFence` read a line ending in `\r` (a CRLF body) as no fence line: `.` does not match `\r`, and neither closer's pattern allowed it
 * before `$`. A CRLF body whose fence is closed therefore got a closing fence appended (an LF twin got nothing), and the next part's anchor
 * paid for it. A `\r` that ends a line is now the LF line end; a bare `\r` inside a line stays out of scope (#5336, #5401).
 * Unclosed CRLF fences rely on the built Proposed reading of cor:spc:030:02 (an open fence at a body's end is closed, #5554).
 *
 * The harness is fenceCloser5557.test.ts's.
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parse } from 'parse5';
import { describe, expect, it, vi } from 'vitest';
import { renderSpecDocument, type DocInput, type DocPart } from './render.js';
import { stepFence } from './fences.js';
import { neutraliseBodyEnd } from './unterminatedHtml.js';

const reader = new commonmark.Parser();
const writer = new commonmark.HtmlRenderer();
const markdownIt = new MarkdownIt({ html: true });
const RENDERERS: Record<string, (md: string) => string> = {
  'commonmark.js': (md) => writer.render(reader.parse(md)),
  'markdown-it': (md) => markdownIt.render(md),
  marked: (md) => marked.parse(md, { async: false }),
  raw: (md) => md,
};
const NAMES = Object.keys(RENDERERS);
const MARKDOWN = NAMES.filter((n) => n !== 'raw');
const RAW = new Set(['textarea', 'script', 'style', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'plaintext', 'pre', 'code']);
const RAW_SELECTOR = [...RAW, 'template'].join(',');

interface TreeNode { nodeName: string; tagName?: string; value?: string; attrs?: { name: string; value: string }[]; childNodes?: TreeNode[]; content?: TreeNode }
function locate(node: TreeNode, id: string, inRaw: boolean, inTemplate: boolean): { el: TreeNode; live: boolean } | null {
  for (const child of [...(node.childNodes ?? []), ...(node.content ? [node.content] : [])]) {
    const intoTemplate = inTemplate || child === node.content;
    if (child.attrs?.some((a) => a.name === 'id' && a.value === id)) return { el: child, live: !intoTemplate && !inRaw };
    const found = locate(child, id, inRaw || RAW.has(child.tagName ?? ''), intoTemplate);
    if (found) return found;
  }
  return null;
}
const shownText = (node: TreeNode): string => (node.childNodes ?? []).map((c) => (c.nodeName === '#text' ? c.value ?? '' : shownText(c))).join('');

const part = (loc: string, name: string, body: string | null): DocPart => ({
  loc, name, body, isPlaceholder: false, superseded: false, supersededBy: [], approval: { state: 'NOT_APPROVED', revision: null } as DocPart['approval'], minted: false,
});
const docOf = (bodies: string[]): string => {
  const input: DocInput = {
    memory: 'x:specs', renderedAt: new Date('2026-11-29T12:00:00Z'), feature: part('f:1', 'Feature one', null),
    parts: bodies.map((b, i) => part(`f:1:0${i + 1}`, `Rule ${i + 1}`, b)), links: new Map(),
  };
  return renderSpecDocument(input);
};

/** Whether the anchor of the LAST part (`f-1-0N`) and its heading and state line survive in `renderer`'s reading. */
function lives(bodies: string[], renderer: string): boolean {
  const last = bodies.length;
  const page = `<!doctype html><html><body>${RENDERERS[renderer]!(docOf(bodies))}</body></html>`;
  const id = `f-1-0${last}`;
  const { document } = parseHTML(page);
  const el = document.getElementById(id);
  const linkedomLives = el !== null && el.tagName === 'A' && [...el.attributes].length === 1 && el.closest(RAW_SELECTOR) === null
    && (document.body.textContent ?? '').includes(`Rule ${last}`) && (document.body.textContent ?? '').includes('Approval: NOT_APPROVED');
  const tree = parse(page) as unknown as TreeNode;
  const found = locate(tree, id, false, false);
  const parse5Lives = found !== null && found.live && found.el.tagName === 'a' && found.el.attrs?.length === 1 && shownText(tree).includes(`Rule ${last}`);
  return linkedomLives && parse5Lives;
}
/** The readers that lose the last part's anchor when the part before it ends with `body` (the part with a body is the first of two, so the anchor under test is the second part's). */
const losers = (body: string, names = NAMES): string[] => names.filter((r) => !lives([body, 'ok'], r));


const crlf = (lf: string): string => lf.replace(/\n/g, '\r\n');

// Closed fences: the LF twin is returned as it is, so the CRLF body must be too.
const CLOSED: [string, string][] = [
  ['a backtick fence', '```\nx\n```'],
  ['a tilde fence', '~~~\nx\n~~~'],
  ['an empty fence', '```\n```'],
  ['a closer longer than the opener', '```\nx\n`````'],
  ['an indented opener and closer', '  ```\nx\n  ```'],
  ['a trailing-space closer', '```\nx\n```   '],
  ['an info string', '```js\nx\n```'],
];
// Unclosed fences: the LF twin is closed, so the CRLF body must be.
const UNCLOSED: [string, string][] = [
  ['a backtick fence', '```\nx'],
  ['a tilde fence', '~~~\nx'],
  ['a shorter closer', '````\nx\n```'],
  ['an opener alone', '```'],
];

describe('#5964: a closed CRLF fence comes back as it is, like its LF twin', () => {
  it.each(CLOSED)('%s', (_label, lf) => {
    expect(neutraliseBodyEnd(lf)).toBe(lf);
    const body = crlf(lf);
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body)).toEqual([]);
  });
  it('a CRLF body ending in the closing line plus its own line end', () => {
    const body = '```\r\nx\r\n```\r\n';
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#5964: an unclosed CRLF fence is still closed', () => {
  it.each(UNCLOSED)('%s', (_label, lf) => {
    const body = crlf(lf);
    expect(neutraliseBodyEnd(lf)).not.toBe(lf);
    expect(neutraliseBodyEnd(body)).not.toBe(body);
    expect(neutraliseBodyEnd(body).startsWith(body)).toBe(true);
    expect(losers(body)).toEqual([]);
    const once = neutraliseBodyEnd(body);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
});

describe('#5964: stepFence takes a line-ending CR as the LF line end, in all three places', () => {
  it('the opener', () => {
    expect(stepFence('~~~\r', null)).toEqual(stepFence('~~~', null));
    expect(stepFence('```js\r', null)).toEqual(stepFence('```js', null));
  });
  it.each(['commonmark', 'marked'] as const)('the %s closer', (closer) => {
    const open = { ch: '~', len: 3 };
    expect(stepFence('~~~\r', open, closer)).toEqual({ open: null, fenceLine: true });
    expect(stepFence('~~~  \r', open, closer)).toEqual({ open: null, fenceLine: true });
    expect(stepFence('~~\r', open, closer)).toEqual({ open, fenceLine: false });
  });
  it('a bare CR that ends no line stays out of scope', () => {
    expect(stepFence('~~~\rx', { ch: '~', len: 3 })).toEqual({ open: { ch: '~', len: 3 }, fenceLine: false });
    expect(stepFence('~~~\r\r', { ch: '~', len: 3 })).toEqual({ open: { ch: '~', len: 3 }, fenceLine: false });
  });
});
