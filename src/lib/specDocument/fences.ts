/** Fenced code blocks of a spec body, shared by the renderer and the unterminated-HTML pass (#5033). */

/** An open fenced code block: the delimiter character and the length it opened with (CommonMark 4.5). */
export interface OpenFence { ch: string; len: number }

/**
 * Which reader's closing line {@link stepFence} applies. `commonmark` (CommonMark 4.5, markdown-it): the run alone, then spaces or tabs.
 * `marked` (#5557, marked's fences rule `^ {0,3}\1[~\`]* *(?=\n|$)`): the opener's run, then any backticks and tildes, then spaces only.
 */
export type FenceCloser = 'commonmark' | 'marked';

/**
 * One line against the fence state. A fence opens with 3+ backticks or tildes (up to 3 spaces of indent; a
 * backtick fence's info string holds no backtick) and closes only on the same character, at least as long,
 * with nothing after it but spaces or tabs (`closer` `commonmark`, the default). A shorter or different delimiter inside is body text.
 * With `closer` `marked` (#5557) the run may be followed by any backticks and tildes, then spaces (no tab): `~~~` then backticks closes a
 * tilde fence there, while CommonMark reads that line as code. The opener is the same in both readers.
 * A line's trailing `\r` (a CRLF line end, #5964) is dropped before any of this, so a CRLF body is read as its LF twin.
 */
export function stepFence(rawLine: string, open: OpenFence | null, closer: FenceCloser = 'commonmark'): { open: OpenFence | null; fenceLine: boolean } {
  // #5964: a `\r` that ends the line is part of a CRLF line end, so the line is its LF twin. `.` and the closers' `$` would not take it.
  // Only that one trailing `\r` goes; a bare `\r` inside a line is out of scope (#5336, #5401).
  const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
  if (open === null) {
    const f = /^ {0,3}(?=(`{3,}|~{3,}))\1(.*)$/.exec(line);
    if (f && !(f[1][0] === '`' && f[2].includes('`'))) return { open: { ch: f[1][0], len: f[1].length }, fenceLine: true };
    return { open: null, fenceLine: false };
  }
  if (closer === 'marked') {
    const run = /^ {0,3}(`{3,}|~{3,})[~`]* *$/.exec(line);
    // The opener's run (`\1`), at least as long, of its own character; the greedy run here may be longer and still close.
    if (run && run[1][0] === open.ch && run[1].length >= open.len) return { open: null, fenceLine: true };
    return { open, fenceLine: false };
  }
  const c = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (c && c[1][0] === open.ch && c[1].length >= open.len) return { open: null, fenceLine: true };
  return { open, fenceLine: false };
}
