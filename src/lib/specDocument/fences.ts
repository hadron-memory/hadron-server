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
 */
export function stepFence(line: string, open: OpenFence | null, closer: FenceCloser = 'commonmark'): { open: OpenFence | null; fenceLine: boolean } {
  // Line walkers split at LF, leaving the CR of a CRLF terminator on the line.
  line = line.replace(/\r$/, '');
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
