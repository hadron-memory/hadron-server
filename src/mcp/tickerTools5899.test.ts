import { describe, expect, it } from 'vitest';
import { subscribeText } from './tickerTools.js';

describe('#5899 subscribe and unsubscribe answer text', () => {
  it('names the opt-out when the worker is opted out, and only then', () => {
    expect(subscribeText('Unsubscribed', { subscription: {}, optedOut: true, announcement: null })).toContain('opted out of this ticker');
    expect(subscribeText('Subscribed', { subscription: {}, optedOut: false, announcement: null })).toBe('Subscribed.');
  });
  it('keeps the grant announcement lines', () => {
    expect(subscribeText('Subscribed', { subscription: {}, announcement: 'POSTED' })).toContain('announced to the team chat');
    expect(subscribeText('Subscribed', { subscription: {}, announcement: 'FAILED' })).toContain('FAILED to post');
  });
});
