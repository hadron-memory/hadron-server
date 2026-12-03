import { describe, expect, it, vi } from 'vitest';
import { registerTickerTools, subscribeText } from './tickerTools.js';
import { DISABLED_TEAM_TOOLS } from './disabledTools.js';

describe('#5899 subscribe and unsubscribe answer text', () => {
  it('names the opt-out when the call returned one, and only then', () => {
    expect(subscribeText('Unsubscribed', { subscription: {}, exclusion: { id: 'x' }, announcement: null })).toContain('opted out of this ticker');
    expect(subscribeText('Subscribed', { subscription: {}, exclusion: null, announcement: null })).toBe('Subscribed.');
  });
  it('a role-only end has no subscription to dereference: it names the opt-out and no subscription id', () => {
    const text = subscribeText('Unsubscribed', { subscription: null, exclusion: { id: 'x' }, announcement: null });
    expect(text).toContain('opted out of this ticker');
    expect(text).toContain('No individual subscription existed');
  });
  it('keeps the grant announcement lines', () => {
    expect(subscribeText('Subscribed', { subscription: {}, announcement: 'POSTED' })).toContain('announced to the team chat');
    expect(subscribeText('Subscribed', { subscription: {}, announcement: 'FAILED' })).toContain('FAILED to post');
  });
});

describe('#5899 the ticker tools stay dormant behind the MCP team cut', () => {
  it('registers no ticker subscribe or unsubscribe tool with the SDK (tools/list omits them)', () => {
    const tool = vi.fn();
    registerTickerTools({ tool } as never, { db: {} as never, auth: {} as never });
    expect(tool.mock.calls.map(c => c[0])).not.toContain('hadron_ticker_unsubscribe');
    expect(tool.mock.calls.map(c => c[0])).not.toContain('hadron_ticker_subscribe');
    expect(DISABLED_TEAM_TOOLS).toEqual(expect.arrayContaining(['hadron_ticker_subscribe', 'hadron_ticker_unsubscribe']));
  });
});
