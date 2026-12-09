/**
 * The agent guide's shape. AGENTS.md is loaded into EVERY agent session (Claude Code through CLAUDE.md's one import
 * line, Codex and GLM directly), so each character in it is paid on every turn of every session. It once grew to
 * 132k characters, 103k of them an environment-variable table. The rules live here, not in the guide, so they cost
 * nothing until a change breaks one; each failure message is the instruction.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (name: string) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

/** Raise only on purpose, in a reviewed change: about 4k tokens. The guide was about 12.5k characters when this was set. */
const AGENTS_MD_MAX_CHARS = 16_000;

const WHERE_THINGS_GO =
  'AGENTS.md is loaded into every agent session: keep it to rules an agent needs in every session. ' +
  'Environment variables go in docs/engineering/environment-variables.md; other reference material ' +
  '(commands, database and test details, procedures) goes in docs/engineering/ or a Hadron node, linked from AGENTS.md.';

describe('the agent guide', () => {
  it('CLAUDE.md only imports AGENTS.md', () => {
    expect(
      read('CLAUDE.md'),
      'CLAUDE.md must be exactly the line "@AGENTS.md": AGENTS.md is the one guide for every tool. Put the change in AGENTS.md (or in docs/engineering/), never in CLAUDE.md.',
    ).toBe('@AGENTS.md\n');
  });

  it(`AGENTS.md stays under ${AGENTS_MD_MAX_CHARS} characters`, () => {
    const size = read('AGENTS.md').length;
    expect(size, `AGENTS.md is ${size} characters, over its budget of ${AGENTS_MD_MAX_CHARS}. ${WHERE_THINGS_GO}`).toBeLessThanOrEqual(AGENTS_MD_MAX_CHARS);
  });

  it('AGENTS.md has no environment-variable table row (a table line opening with a backticked UPPER_CASE name)', () => {
    const rows = read('AGENTS.md').split('\n').filter((l) => /^\|\s*`[A-Z][A-Z0-9_]*`/.test(l));
    expect(rows, `AGENTS.md has environment-variable table rows. ${WHERE_THINGS_GO}`).toEqual([]);
  });
});
