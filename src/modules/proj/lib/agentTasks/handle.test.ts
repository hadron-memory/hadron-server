import { describe, expect, it } from 'vitest';
import { UrnParseError } from '../../../../shared/lib/urn.js';
import { agentTaskUrn, composeTaskHandle, handleDepth, MAX_HANDLE_DEPTH, parseTaskHandle } from './handle.js';

const deep = (n: number) => `AT1${'.1'.repeat(n - 1)}`;

describe('parseTaskHandle (#2553)', () => {
  it('accepts projects, AT0, and nested paths; canonicalizes case', () => {
    expect(parseTaskHandle('AT0')).toEqual({ handle: 'AT0', appUrn: null });
    expect(parseTaskHandle('at3.405.16')).toEqual({ handle: 'AT3.405.16', appUrn: null });
  });

  it('refuses leading zeros, zero below the project, bare numbers, spaces and non-strings', () => {
    for (const bad of ['AT00', 'AT01', 'AT1.0', 'AT1.05', 'AT', 'AT.1', 'AT1.', 'AT1..2', '388', 'AT1 ', ' AT1', 'AT-1', '']) {
      expect(parseTaskHandle(bad), bad).toBeNull();
    }
    for (const bad of [null, undefined, 3, {}]) expect(parseTaskHandle(bad)).toBeNull();
  });

  it('bounds the depth at 16 segments: 16 parses, 17 is malformed', () => {
    expect(handleDepth(deep(MAX_HANDLE_DEPTH))).toBe(16);
    expect(parseTaskHandle(deep(MAX_HANDLE_DEPTH))?.handle).toBe(deep(16));
    expect(parseTaskHandle(deep(MAX_HANDLE_DEPTH + 1))).toBeNull();
  });

  it('a handle is a URN leaf of at most 64 characters (cor:urn:010:01): 64 parses, 65 and the 321-character maximum do not', () => {
    const at = (len: number) => `AT${'1'.repeat(len - 3 * 20 - 2)}${'.1234567890123456789'.repeat(3)}`;
    expect(parseTaskHandle(at(64))).not.toBeNull();
    expect(parseTaskHandle(at(65))).toBeNull();
    expect(parseTaskHandle(`AT${Array(16).fill('9223372036854775807').join('.')}`)).toBeNull();
  });

  it('bounds each segment to a bigint the column holds', () => {
    expect(parseTaskHandle('AT9223372036854775807')).not.toBeNull();
    expect(parseTaskHandle('AT9223372036854775808')).toBeNull();
    expect(parseTaskHandle('AT1.99999999999999999999')).toBeNull();
  });

  it('parses the qualified form and round-trips agentTaskUrn', () => {
    const q = agentTaskUrn('hadronmemory.com:hadron-dev-team', 'AT0.388');
    expect(parseTaskHandle(q)).toEqual({ handle: 'AT0.388', appUrn: 'hadronmemory.com:hadron-dev-team' });
    expect(parseTaskHandle('hrn:agenttask:onlyone:AT1')).toBeNull();
    expect(parseTaskHandle('hrn:agenttask:a:b:AT1.0')).toBeNull();
  });

  it('#3878: agentTaskUrn emits the App part as stored and refuses a legacy :: App urn rather than rewriting it', () => {
    expect(agentTaskUrn('hadronmemory.com:hadron-dev-team', 'AT0.388')).toBe('hrn:agenttask:hadronmemory.com:hadron-dev-team:at0.388');
    expect(() => agentTaskUrn('hadronmemory.com::hadron-dev-team', 'AT0.388')).toThrow(UrnParseError);
  });

  it('#4860 D1: an App urn that is not exactly <root>:<slug> (wrong arity) is refused, not composed', () => {
    for (const bad of ['a:b:c', 'a:', ':b', 'nocolon', '']) {
      expect(() => agentTaskUrn(bad, 'AT0.1'), bad).toThrow(UrnParseError);
    }
  });

  it('#4860 F1: an upper-case App slug is emitted as stored (only the handle is folded to lower case)', () => {
    expect(agentTaskUrn('hadronmemory.com:Hadron-Dev-Team', 'AT3.405')).toBe('hrn:agenttask:hadronmemory.com:Hadron-Dev-Team:at3.405');
  });

  it('composes a child handle from its parent', () => {
    expect(composeTaskHandle(null, 3)).toBe('AT3');
    expect(composeTaskHandle('AT3', 405n)).toBe('AT3.405');
  });
});
