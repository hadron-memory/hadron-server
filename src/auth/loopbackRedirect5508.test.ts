/** #5508: which registered redirect addresses count as loopback for the consent page's guidance line. */
import { describe, it, expect } from 'vitest';
import { isLoopbackRedirect } from './loopbackRedirect.js';
import { LOOPBACK, NOT_LOOPBACK } from './loopbackRedirect5508.fixture.js';

describe('#5508 isLoopbackRedirect: the registered address alone decides', () => {
  it.each(LOOPBACK)('%s is loopback', (uri) => expect(isLoopbackRedirect(uri)).toBe(true));
  it.each(NOT_LOOPBACK)('%s is not loopback', (uri) => expect(isLoopbackRedirect(uri)).toBe(false));
  it('https to a loopback host is loopback too (RFC 8252 7.3 names http, a client may still register https)', () => {
    expect(isLoopbackRedirect('https://localhost:8443/callback')).toBe(true);
  });
});
