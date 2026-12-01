/**
 * #5523 (cor:spc:030:02, option (b), Decided 2026-11-25: the server "escapes or closes such a construct at a body's end"): a fence that is still
 * open at the end of a part's body swallows the server's own anchor and the next heading in the readers that hold it open. The readers disagree on
 * where a fence opens after a line-head declaration (`<!DOCTYPE html>` + backticks: CommonMark and markdown-it open on line 3, marked closes on it),
 * so the body is closed with lines that leave the anchor live in all of them, marked included (a bare closing run would OPEN a fence in marked).
 *
 * Each body goes through `renderSpecDocument` as a part's body, a Markdown reader makes HTML of the document, and linkedom and parse5 read that:
 * the anchor is lost when either finds no live `<a id>` with nothing but its id, or the heading's text and the state line are gone. The `raw` reader
 * parses the Markdown string itself as HTML. It is not asked about a construct that sits inside a fence (a fenced `<!--` is text to every Markdown
 * reader, and the raw reader reads it as a comment on main as well: #5033 leaves fences unread by design).
 */
import * as commonmark from 'commonmark';
import { parseHTML } from 'linkedom';
import MarkdownIt from 'markdown-it';
import { marked } from 'marked';
import { parse } from 'parse5';
import { describe, expect, it } from 'vitest';
import { renderSpecDocument, type DocInput, type DocPart } from './render.js';
import { closeFenceAtEnd, neutraliseBodyEnd, scansOfLastCloseForTests } from './unterminatedHtml.js';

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

describe('#5523: a fence left open at the end of a body no longer swallows the next anchor', () => {
  it.each([
    ['the issue: a declaration, backticks, a fence line', '<!DOCTYPE html>```\nx\n```\n'],
    ['the same without the final newline', '<!DOCTYPE html>```\nx\n```'],
    ['tildes', '<!DOCTYPE html>~~~\nx\n~~~\n'],
    ['a longer closer than opener', '<!DOCTYPE html>```\nx\n````\ny\n```'],
    ['a declaration with attributes', '<!x y>```js\nx\n```\n'],
    ['Celine\'s processing instruction (#5524 QA)', '<?php ```\nx\n```\n'],
    ['a plain fence that nothing closes', 'text\n\n```\ncode'],
  ])('%s', (_label, body) => {
    expect(losers(body)).toEqual([]);
  });

  it('a comment opener inside the fence the pass closes stays as written (the markdown readers; the raw reader reads the fence as text)', () => {
    expect(losers('<?php ```\nx\n```\n<!--', MARKDOWN)).toEqual([]);
  });

  it('the body keeps every byte it had: the closing lines are only added after it (the declaration case)', () => {
    const body = '<!DOCTYPE html>```\nx\n```\n';
    expect(neutraliseBodyEnd(body).startsWith(body)).toBe(true);
  });
});

describe('#5523: what must hold', () => {
  it.each([
    ['a closed fence', 'a\n\n```\nx\n```\n'],
    ['a fence in a quote', '> ```\n> x'],
    ['tilde and backtick fences, both closed', '~~~\na\n~~~\n\n```\nb\n```'],
    ['plain text', 'just text'],
    ['a text with no fence run (two backticks)', '``a``'],
  ])('%s comes back as it is', (_label, body) => {
    expect(neutraliseBodyEnd(body)).toBe(body);
  });

  it.each([
    ['an unterminated comment', 'a\n\n<!-- x'],
    ['an open tag', 'a <div'],
    ['a raw-text element', '<textarea>x'],
    ['a processing instruction', '<?php x'],
  ])('#5033: %s is still neutralised in every reader', (_label, body) => {
    expect(losers(body)).toEqual([]);
  });

  it.each(['<!DOCTYPE html>```\nx\n```\n', '<?php ```\nx\n```\n', 'text\n\n```\ncode', '<!DOCTYPE html>~~~\nx\n~~~\n'])(
    'the output for %j is a fixed point: neutralising it again changes nothing',
    (body) => {
      const once = neutraliseBodyEnd(body);
      expect(neutraliseBodyEnd(once)).toBe(once);
    },
  );

  it('the closing lines of one body do not reach the next part: its own body still renders as one code block holding it', () => {
    const bodies = ['<!DOCTYPE html>```\nx\n```\n', '```\nb-line\n```'];
    // The raw reader is left out: it parses the Markdown string as HTML and has no code blocks to count.
    for (const r of MARKDOWN) {
      expect(lives(bodies, r), r).toBe(true);
      const html = RENDERERS[r]!(docOf(bodies));
      const second = html.slice(html.indexOf('id="f-1-02"'));
      expect(second.match(/<pre/g)?.length, r).toBe(1);
      // The line is code inside that one block, not paragraph text beside an empty one.
      expect(second, r).toMatch(/<pre[^>]*>\s*<code[^>]*>b-line\s*<\/code>/);
    }
  });
});

describe('#5523 QA: a fence inside a container is left as authored', () => {
  // A list item's fence is ended by the dedent before the anchor, so a column-0 closer would OPEN a fence there (Charles, QA at 3b36969c).
  it.each([
    ['a bullet item', '- item\n  ```\n  code'],
    ['an ordered item', '1. item\n   ```\n   code'],
    ['a tilde fence in a bullet item', '- item\n  ~~~\n  code'],
    ['a list marker indented one space', ' - item\n   ```\n   code'],
    ['an ordered marker indented three spaces', '   1. item\n      ```\n      code'],
    ['a tab-indented fence in a bullet item', '- item\n\t```\n\tcode'],
    ['a lazy continuation line before the fence', '- a\nlazy\n  ```\ncode'],
    ['two lazy continuation lines before the fence', '- a\nlazy one\nlazy two\n  ```\n  code'],
  ])('%s: the anchor stays live in the markdown readers, as on main', (_label, body) => {
    expect(losers(body, MARKDOWN)).toEqual([]);
    expect(neutraliseBodyEnd(body)).toBe(body);
  });
});

describe('#5523 blind delta: only the fence that is open at the end decides', () => {
  it.each([
    ['a closed list-item fence, then a declaration + fence', '- a\n  ```\n  x\n  ```\n\n<!DOCTYPE html>```\ny\n```\n'],
    ['a quoted fence, then a plain open fence', '> ```\n> q\n> ```\n\n```\ncode'],
    ['a top-level fence indented two spaces, never closed', '  ```\ncode'],
    ['a plain paragraph, then an indented top-level fence never closed', 'para\n  ```\ncode'],
  ])('%s is closed', (_label, body) => {
    expect(losers(body, MARKDOWN)).toEqual([]);
    expect(neutraliseBodyEnd(body)).not.toBe(body);
  });
});

describe('#5523 closeFenceAtEnd', () => {
  it('adds a bare run to a plain open fence, and nothing to a closed one', () => {
    expect(closeFenceAtEnd('```\nx')).toBe('```\nx\n```');
    expect(closeFenceAtEnd('```\nx\n')).toBe('```\nx\n```');
    expect(closeFenceAtEnd('```\nx\n```')).toBe('```\nx\n```');
  });

  it('the run is as long as the longest fence run in the text', () => {
    expect(closeFenceAtEnd('`````\nx')).toBe('`````\nx\n`````');
  });

  it('a declaration whose later fence line only CommonMark opens gets the code-line-then-bare pair', () => {
    expect(closeFenceAtEnd('<!DOCTYPE html>```\nx\n```\n')).toBe('<!DOCTYPE html>```\nx\n```\n```~\n```');
  });

  it('runs a bounded number of scans on a large body, whatever the outcome', () => {
    const big = `${'paragraph line\n\n'.repeat(20000)}<!DOCTYPE html>\`\`\`\nx\n\`\`\`\n`;
    closeFenceAtEnd(big);
    expect(scansOfLastCloseForTests()).toBeLessThanOrEqual(2 + 2 * 8);
    closeFenceAtEnd('plain text');
    expect(scansOfLastCloseForTests()).toBe(0);
  });
});
