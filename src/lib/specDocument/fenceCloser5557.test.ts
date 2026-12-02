/**
 * #5557 — marked closes a fence on a line that holds the opener's run, then any backticks and tildes, then blanks (its fences rule); CommonMark
 * and markdown-it allow only blanks after the run. A body whose fence only marked closes that way must not get a closing line that OPENS a fence
 * in marked: the scan's marked walk models marked's closer for ordinary fence lines, so the probe after such a body is live in marked and the
 * pass closes only the fence CommonMark keeps open. The first two bodies are Elena's 4000-body fuzz repros against #5554 (issue #5557);
 * the third is the same rule for a tilde fence.
 *
 * The harness is fenceAtEnd5523.test.ts's: each body goes through `renderSpecDocument` as a part's body, each reader makes HTML of the document,
 * and linkedom and parse5 judge the next part's anchor.
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parse } from 'parse5';
import { describe, expect, it, vi } from 'vitest';
import { renderSpecDocument, type DocInput, type DocPart } from './render.js';
import { closeFenceAtEnd, neutraliseBodyEnd } from './unterminatedHtml.js';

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


// Elena's fuzz repros (#5557): marked closes the fence on line 2, CommonMark and markdown-it keep it open.
const REPROS: [string, string][] = [
  ['a run then tildes', '```\n````````~~~~'],
  ['an indented opener with tildes in its info string, a closer with a trailing backtick', '  ```~~~~~~~\n```~~~~`'],
  // The same rule for a tilde fence: `~~~` then backticks closes it in marked alone.
  ['a tilde run then backticks', '~~~\nx\n~~~``'],
];

describe('#5557: a fence only marked closes keeps the next anchor live in every reader', () => {
  it.each(REPROS)('%s', (_label, body) => {
    expect(losers(body)).toEqual([]);
  });

  // The pass adds two lines. In marked, which has already closed the body's fence, the first OPENS a fence (a run with an info string) and
  // the bare run closes it: the two are one complete, empty fence. In CommonMark the first is code in the fence the body left open, and
  // the bare run closes that fence. Either way nothing stays open after them.
  it.each(REPROS)('%s: the added lines are one complete fence in marked and the close of the open fence in CommonMark', (_label, body) => {
    const out = closeFenceAtEnd(body);
    expect(out.startsWith(body)).toBe(true);
    const added = out.slice(body.length).split('\n').filter((l) => l !== '');
    expect(added.length).toBe(2);
    expect(marked.lexer(out).at(-1)).toMatchObject({ type: 'code', raw: added.join('\n') });
    const blocks: commonmark.Node[] = [];
    for (let child = reader.parse(out).firstChild; child; child = child.next) blocks.push(child);
    expect(blocks.at(-1)?.type).toBe('code_block');
    expect(blocks.at(-1)?.literal?.endsWith(`${added[0]}\n`)).toBe(true);
  });

  it.each(REPROS)('%s: the output is a fixed point', (_label, body) => {
    const once = neutraliseBodyEnd(body);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });
});

describe('#5557: what must hold', () => {
  it.each([
    ['a closer both accept (spaces only)', '```\nx\n```   '],
    ['a longer closer both accept', '```\nx\n`````'],
  ])('%s comes back as it is', (_label, body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
    expect(losers(body, MARKDOWN)).toEqual([]);
  });

  it.each([
    ['a shorter run with extra characters does not close in marked either', '````\nx\n```~~~~'],
    ['another character\'s run does not close', '```\nx\n~~~`'],
  ])('%s: the fence is closed for every reader', (_label, body) => {
    expect(losers(body)).toEqual([]);
    expect(neutraliseBodyEnd(body)).not.toBe(body);
  });
});

describe('#5557: marked allows only spaces after a closing run', () => {
  // CommonMark closes on the run then a tab; marked's closer takes spaces only, so the fence stays open there (marked alone hides the probe).
  it('a run then a tab: the anchor is live in every reader', () => {
    const body = '```\nx\n```\t';
    expect(losers(body)).toEqual([]);
  });
});

// #5852 — the tilde twin of the tab case above. CommonMark closes a tilde fence on the run then a tab; marked does not, so its fence swallows
// the next part's anchor. No appended line can be a marked closer and inert in CommonMark (a tilde run opens a fence there whatever follows it),
// so the pass closes marked's fence inside a list item: in CommonMark the indented run opens a fence in the item, and the anchor, at column 0,
// ends both.
const TILDE_TAB: [string, string][] = [
  ['a tilde fence with a line of code', '~~~\nx\n~~~\t'],
  ['an empty tilde fence', '~~~\n~~~\t'],
  ['an indented tilde opener', ' ~~~\nx\n~~~\t'],
  ['a tilde opener with a backtick in its info string', '~~~`\nx\n~~~\t'],
];
/** The list-item closing lines for a longest fence run of `k` tildes. */
const listItemLines = (k = 3): string => `\n\n-\n  ${'~'.repeat(k)}`;

describe('#5852: a tilde fence closed by a run then a tab keeps the next anchor live in every reader', () => {
  it.each(TILDE_TAB)('%s', (_label, body) => {
    expect(losers(body)).toEqual([]);
  });

  it.each(TILDE_TAB)('%s: the body is kept byte for byte and exactly the list-item lines follow it', (_label, body) => {
    expect(closeFenceAtEnd(body)).toBe(`${body}${listItemLines()}`);
  });

  it.each(TILDE_TAB)('%s: the output is a fixed point', (_label, body) => {
    const once = neutraliseBodyEnd(body);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });

  // The pass judges CommonMark on the item's one-line form (`- ~~~`) because its walk does not model a fence opened on an item's continuation
  // line. The real parsers must read the emitted lines and that form alike, or the walk's verdict is about a text nobody renders.
  it.each(TILDE_TAB)('%s: commonmark.js and markdown-it read the emitted lines as the one-line item the walk judged', (_label, body) => {
    const emitted = `${body}${listItemLines()}\n\n<!-- next -->`;
    const judged = `${body}\n\n- ~~~\n\n<!-- next -->`;
    expect(writer.render(reader.parse(emitted))).toBe(writer.render(reader.parse(judged)));
    expect(markdownIt.render(emitted)).toBe(markdownIt.render(judged));
  });

  // The lines are seen: marked shows a blank line and `-` at the end of the author's code block, CommonMark an empty bullet holding an
  // empty code block. This is the accepted price of a live anchor; any other rendering is a change to look at.
  it('what each reader shows of the closing lines', () => {
    const out = `${closeFenceAtEnd('~~~\nx\n~~~\t')}\n\n<!-- next -->\n\nnext`;
    const cm = '<pre><code>x\n</code></pre>\n<ul>\n<li>\n<pre><code>\n</code></pre>\n</li>\n</ul>\n<!-- next -->\n<p>next</p>\n';
    expect(writer.render(reader.parse(out))).toBe(cm);
    expect(markdownIt.render(out)).toBe(cm);
    expect(marked.parse(out, { async: false })).toBe('<pre><code>x\n~~~\t\n\n-\n</code></pre>\n<!-- next -->\n\n<p>next</p>\n');
  });

  it('a paragraph after the tab closer is ended by the blank line, so the list marker is not read as a heading underline', () => {
    const body = '~~~\nx\n~~~\t\ntext';
    expect(closeFenceAtEnd(body)).toBe(`${body}${listItemLines()}`);
    expect(losers(body)).toEqual([]);
  });

  it('a longer tilde opener with a shorter tab closer: the run is the opener\'s length', () => {
    const body = '~~~~\nx\n~~~\t';
    expect(losers(body)).toEqual([]);
    const once = neutraliseBodyEnd(body);
    expect(neutraliseBodyEnd(once)).toBe(once);
  });

  it.each([
    ['in a list item', '- ~~~\n  x\n  ~~~\t'],
    ['in a quote', '> ~~~\n> x\n> ~~~\t'],
  ])('a tilde fence %s is left as it is', (_label, body) => {
    expect(closeFenceAtEnd(body)).toBe(body);
  });

  it('an opener indented four spaces is code, not a fence: the tab closer opens one in both readers and gets a bare run', () => {
    const body = '    ~~~\nx\n~~~\t';
    expect(closeFenceAtEnd(body)).toBe(`${body}\n~~~`);
    expect(losers(body)).toEqual([]);
  });

  it('the backtick form keeps its own closing line', () => {
    const body = '```\nx\n```\t';
    expect(closeFenceAtEnd(body)).toBe(`${body}\n\`\`\`~\``);
    expect(losers(body)).toEqual([]);
  });
});

// The issue's acceptance asks for every two-to-three-line body built from these openers, closing lines and shapes (QA ran an enumeration of
// the same dimensions; these sets are this file's own). Every body keeps the next anchor in every reader, and the pass is a fixed point on each.
const OPENERS = ['```', '````', '~~~', '~~~~', ' ```', '   ~~~', '```js', '~~~`', '~~~ x'];
const CLOSERS = ['```', '````', '~~~', '~~~~', '```\t', '~~~\t', '``` ', '~~~ ', '```~', '~~~`', '````\t', '~~~~\t', '```x', '~~~x', '  ~~~\t', '  ```\t', '~~', '```` '];
const SHAPES: ((o: string, c: string) => string)[] = [
  (o, c) => `${o}\n${c}`,
  (o, c) => `${o}\nx\n${c}`,
  (o, c) => `${o}\n\n${c}`,
  (o, c) => `${o}\nx\n${c}\n`,
];
const ENUMERATED = SHAPES.flatMap((s) => OPENERS.flatMap((o) => CLOSERS.map((c) => s(o, c))));
const ENUMERATED_COUNT = SHAPES.length * OPENERS.length * CLOSERS.length;

describe(`#5852: the ${ENUMERATED_COUNT}-body enumeration`, () => {
  it('has one distinct body per opener, closing line and shape', () => {
    expect(new Set(ENUMERATED).size).toBe(ENUMERATED_COUNT);
  });

  it('no body loses the next anchor in any reader', () => {
    expect(ENUMERATED.filter((b) => losers(b).length > 0).map((b) => JSON.stringify(b))).toEqual([]);
  });

  it('the pass is a fixed point on every body', () => {
    expect(ENUMERATED.filter((b) => { const once = neutraliseBodyEnd(b); return neutraliseBodyEnd(once) !== once; })).toEqual([]);
  });

  it('no closing pass fails, so the failure warning stays silent', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const b of ENUMERATED) neutraliseBodyEnd(b);
      expect(warn.mock.calls.filter((c) => String(c[0]).startsWith('spec_document_fence_close_failed'))).toEqual([]);
    } finally {
      warn.mockRestore();
    }
  });

  // The list-item lines are for a tilde fence only marked holds open; a backtick fence there is closed by the backtick-info line first.
  it('the list-item lines follow only a body whose fence marked holds open is a tilde fence', () => {
    const chosen = ENUMERATED.filter((b) => /\n\n-\n {2}~{3,}$/.test(closeFenceAtEnd(b)));
    expect(chosen.length).toBeGreaterThan(0);
    expect(chosen.filter((b) => !/^[ ]{0,3}~/.test(b)).map((b) => JSON.stringify(b))).toEqual([]);
  });
});
