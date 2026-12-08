/**
 * hadron-server#4528, blind review F1 on PR #5652: `AppKey.urn` composes from the App's STORED bare urn the same way
 * `App.urn` emits it (`emitEntityUrnV2('app', …)`, urnEmit's `bareAtoms`: a legacy `@` sigil stripped, a canonical
 * `::` collapsed), so a key's URN names the App exactly as the App's own URN does. A stored form `App.urn` can emit
 * must never fault the non-null `AppKey.urn` (and with it the whole key list).
 */
import { describe, expect, it } from 'vitest';
import { composeAppKeyUrn } from './appKeyRef.js';
import { emitEntityUrnV2 } from '../../../../shared/lib/urnEmit.js';

const KEY = '01a22de4285e703782aca11cca058fd4';

describe('#4528 composeAppKeyUrn reads the stored App urn as App.urn does', () => {
  it('a plain <root>:<slug> composes', () => {
    expect(composeAppKeyUrn('acme.example:keys', KEY)).toBe(`hrn:appkey:acme.example:keys:${KEY}`);
  });

  it('a legacy @ sigil is stripped, as App.urn strips it', () => {
    expect(emitEntityUrnV2('app', '@acme.example:keys')).toBe('hrn:app:acme.example:keys');
    expect(composeAppKeyUrn('@acme.example:keys', KEY)).toBe(`hrn:appkey:acme.example:keys:${KEY}`);
  });

  it('a canonical :: separator is collapsed, as App.urn collapses it', () => {
    expect(emitEntityUrnV2('app', 'acme.example::keys')).toBe('hrn:app:acme.example:keys');
    expect(composeAppKeyUrn('acme.example::keys', KEY)).toBe(`hrn:appkey:acme.example:keys:${KEY}`);
  });

  it('an App urn that is not one root and one slug is a loud fault, never a made-up string', () => {
    expect(() => composeAppKeyUrn('acme.example', KEY)).toThrow();
    expect(() => composeAppKeyUrn('acme.example:a:b', KEY)).toThrow();
  });
});
