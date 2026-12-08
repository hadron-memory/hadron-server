import { describe, expect, it, vi, afterEach } from 'vitest';
import { resolvers } from '../../../composition/api/graphql/schema/resolvers.js';
import { registerTickerTools, subscribeText } from './tickerTools.js';
import { DISABLED_TEAM_TOOLS } from '../../../composition/mcp/disabledTools.js';

// The ticker tools are registered through `offTeamTool` (#3082), which discards the handler. To call a dormant handler
// DIRECTLY (the gate's acceptance), stand the helper in with one that records them; production code is untouched.
const captured = vi.hoisted(() => new Map<string, (args: any) => Promise<any>>());
vi.mock('../../../composition/mcp/disabledTools.js', async (orig) => {
  const real = await orig<typeof import('../../../composition/mcp/disabledTools.js')>();
  return {
    ...real,
    // Still records the name (as the real helper does) and registers nothing with the SDK, and also keeps the handler.
    offTeamTool: () => ((name: string, _d: unknown, _s: unknown, handler: (args: any) => Promise<any>) => {
      if (!real.DISABLED_TEAM_TOOLS.includes(name)) real.DISABLED_TEAM_TOOLS.push(name);
      captured.set(name, handler);
    }) as never,
  };
});
vi.mock('../../platform/lib/requestSessionBinding.js', async (orig) => ({
  ...(await orig<typeof import('../../platform/lib/requestSessionBinding.js')>()),
  validateSessionBinding: vi.fn(async () => ({ actor: { workerId: 'w1', agentId: 'a1' } })),
}));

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

describe('#5899 the dormant hadron_ticker_unsubscribe handler, called directly', () => {
  afterEach(() => vi.restoreAllMocks());
  const handler = () => {
    registerTickerTools({ tool: vi.fn() } as never, { db: {} as never, auth: {} as never });
    return captured.get('hadron_ticker_unsubscribe')!;
  };
  const M = resolvers.Mutation as any;

  it('a role-only self-end (null subscription, live exclusion) answers the opt-out text and no subscription id', async () => {
    vi.spyOn(M, 'unsubscribeWorker').mockResolvedValue({ subscription: null, exclusion: { id: 'ex1' }, announcement: null });
    const r = await handler()({ session: 's', ref: 't', workerRef: 'w' });
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('Unsubscribed.');
    expect(r.content[0].text).toContain('opted out of this ticker');
    expect(r.content[0].text).toContain('No individual subscription existed');
  });

  it('a plain-subscription end (non-null subscription, no exclusion by another caller) answers plainly', async () => {
    vi.spyOn(M, 'unsubscribeWorker').mockResolvedValue({ subscription: { id: 'sub1' }, exclusion: null, announcement: null });
    const r = await handler()({ session: 's', ref: 't', workerRef: 'w' });
    expect(r.content[0].text).toBe('Unsubscribed.');
  });
});
