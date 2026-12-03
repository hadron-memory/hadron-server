/** #5964 — CRLF fences preserve the next part anchor like their LF twins. */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parse } from 'parse5';
import { describe, expect, it } from 'vitest';
import { renderSpecDocument, type DocInput, type DocPart } from './render.js';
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


import { stepFence } from './fences.js';

const CLOSED: [string, string][] = [
  ['tilde', '~~~\r\nx\r\n~~~'],
  ['backtick', '```\r\nx\r\n```'],
  ['longer tilde closer', '~~~\r\nx\r\n~~~~~'],
  ['longer backtick closer', '```\r\nx\r\n`````'],
  ['indented', '   ~~~\r\n   x\r\n   ~~~'],
  ['trailing space', '```\r\nx\r\n``` '],
  ['info string', '``` js\r\nx\r\n```'],
  ['closed tilde with trailing CRLF', '~~~\r\nx\r\n~~~\r\n'],
  ['closed backtick with trailing CRLF', '```\r\nx\r\n```\r\n'],
];

describe('#5964 CRLF fence boundaries', () => {
  it.each(CLOSED)('%s stays byte-identical and leaves the next anchor live', (_label, body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body, MARKDOWN)).toEqual([]);
  });

  it.each([
    ['tilde tab closer', '~~~\r\nx\r\n~~~\t'],
    ['unclosed backtick', '```\r\nx'],
    ['unclosed tilde with trailing CRLF', '~~~\r\nx\r\n'],
    ['too-short closer', '~~~~\r\nx\r\n~~~'],
  ])('%s adds the same suffix as its LF twin and keeps the anchor live', (_label, body) => {
    const twin = body.replace(/\r\n/g, '\n');
    expect(neutraliseBodyEnd(body)).toBe(body + neutraliseBodyEnd(twin).slice(twin.length));
    expect(losers(body, MARKDOWN)).toEqual([]);
  });

  it.each(['~~~\nx\n~~~', '```\nx\n```'])('LF control is unchanged: %s', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body, MARKDOWN)).toEqual([]);
  });

  it.each(['commonmark', 'marked'] as const)('%s recognizes CR-terminated opener and closer', closer => {
    const opened = stepFence('~~~\r', null, closer);
    expect(opened).toEqual({ open: { ch: '~', len: 3 }, fenceLine: true });
    expect(stepFence('~~~\r', opened.open, closer)).toEqual({ open: null, fenceLine: true });
  });

  it.each(['~~~\rx\r~~~', '```\rx\r```'])('bare CR body remains unchanged: %s', body => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  it('does not erase a CR inside a line', () => {
    expect(stepFence('~~~\rx', null)).toEqual({ open: null, fenceLine: false });
    expect(stepFence('~~~\rx\r', null)).toEqual({ open: null, fenceLine: false });
  });
});
