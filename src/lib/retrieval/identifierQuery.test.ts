/**
 * #5169 — the parser that reads a search query as a node URN, a memory URN plus a fragment, or a loc. A pure function,
 * so every branch is pinned here; the findNodes integration pins are in resolvers.findNodesIdentifierRank5169.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { readIdentifierQuery } from './identifierQuery.js';

const MEM = 'a.example:dev';

describe('#5169 readIdentifierQuery', () => {
  it.each([
    // [input, expected]
    ['hrn:node:a.example:dev:dev:preflight', { query: 'dev:preflight', memoryRef: MEM }],
    ['urn:node:a.example:dev:dev:preflight', { query: 'dev:preflight', memoryRef: MEM }],
    ['hrn:node:a.example:dev:ops:alpha:db-access', { query: 'ops:alpha:db-access', memoryRef: MEM }],
    ['  hrn:node:a.example:dev:dev:preflight  ', { query: 'dev:preflight', memoryRef: MEM }],
  ])('a node URN %j becomes its loc, scoped to its memory', (input, expected) => {
    expect(readIdentifierQuery(input)).toEqual(expected);
  });

  it('a #fragment on a node URN is dropped: the loc is what is searched', () => {
    expect(readIdentifierQuery('hrn:node:a.example:dev:dev:preflight#part')).toEqual({ query: 'dev:preflight', memoryRef: MEM });
    expect(readIdentifierQuery('hrn:node:a.example:dev:dev:preflight#')).toEqual({ query: 'dev:preflight', memoryRef: MEM });
  });

  it('a memory URN followed by a fragment becomes that memory plus the fragment', () => {
    expect(readIdentifierQuery('hrn:mem:a.example:dev dev:preflight')).toEqual({ query: 'dev:preflight', memoryRef: 'hrn:mem:a.example:dev' });
    expect(readIdentifierQuery('hrn:mem:a.example:dev   two words')).toEqual({ query: 'two words', memoryRef: 'hrn:mem:a.example:dev' });
  });

  it.each(['dev:preflight', 'ops:alpha:db-access', ' dev:preflight ', 'http://x', '10:30', 'key:value'])(
    'a colon-joined token %j with no whitespace or grammar character is loc-shaped: unchanged, ranking only',
    (input) => {
      expect(readIdentifierQuery(input)).toEqual({ query: input.trim(), memoryRef: null });
    },
  );

  it.each([
    '', '   ',
    'preflight', 'run dev:preflight', 'two plain words',
    // the boolean grammar's characters, and a colon at either end
    '"dev:x"', '(dev:x)', 'dev:(x)', '-dev:x', ':dev', 'dev:', ':',
    // URN-scheme tokens that name no loc, or do not parse: plain text, never a loc
    'hrn:mem:a.example:dev', 'hrn:mem:a.example:dev ', 'hrn:agent:a.example:x', 'hrn:node:a.example:dev',
    'hrn:', 'hrn:mem:', 'hrn:node::::', 'hrn:garbage', 'HRN:garbage', 'urn:x', 'hrn:node:a.example::dev:x', 'hrn:node:a.example:dev:x|y',
    // a memory URN with no fragment, a memory URN with a sub-segment, and a node URN that is not the first token
    'hrn:mem:a.example:dev:extra frag', 'hrn:node:A B', 'see hrn:node:a.example:dev:dev:preflight',
  ])('%j searches exactly as before (null)', (input) => {
    expect(readIdentifierQuery(input)).toBeNull();
  });

  it('never throws on odd input', () => {
    const odd = ['hrn:#', 'hrn:node:#x', '#', '##:##', 'hrn:node:a.example:dev:\u0000', 'hrn:mem:é:x y', 'a:b:c:d:e:f:g', 'hrn:node:a.example:dev:%zz',
      ':::', 'hrn:mem:a.example:dev\tfrag', 'urn:mem:a.example:dev frag', '​:x'];
    for (const s of odd) expect(() => readIdentifierQuery(s)).not.toThrow();
  });
});
