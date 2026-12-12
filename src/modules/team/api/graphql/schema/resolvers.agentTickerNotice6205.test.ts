/**
 * #6205 (cor:agt:080:25, notice-only scope, CHECKED by Xabat): the notice a role Agent's ticker subscription change posts to
 * every installed App's chat renders both names as inert plain text. `noticeText` is the one choke point. Bidi controls and
 * non-emoji default-ignorables are stripped; U+200D and U+FE00-FE0F survive only inside an emoji sequence; markdown and HTML
 * metacharacters are replaced by their full-width forms; the Agent name is cut to 100 code points plus an ellipsis.
 * `cleanName` and the Agent-name doors are untouched, and a legacy stored name simply renders stripped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { noticeText } from './resolvers.agentTickerSubscription.js';
import * as teamChat from '../../../../platform/api/graphql/schema/resolvers.teamChat.js';

const posted: string[] = [];

const hex = (n: number) => String.fromCodePoint(n);
const BIDI = [0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069, 0x200e, 0x200f, 0x061c];
const IGNORABLE = [0x200b, 0x200c, 0x2060, 0xfeff, 0x00ad, 0x034f, 0x180e];
const MARKDOWN: Array<[string, string]> = [['*', '＊'], ['_', '＿'], ['~', '～'], ['`', '｀'], ['<', '＜'], ['>', '＞'], ['|', '｜'], ['\\', '＼'], ['#', '＃']];

describe('#6205 noticeText renders a name as inert text', () => {
  it.each(BIDI)('strips the bidi control U+%s', (cp) => {
    expect(noticeText(`a${hex(cp)}b`)).toBe('ab');
  });
  it.each(IGNORABLE)('strips the default-ignorable U+%s', (cp) => {
    expect(noticeText(`a${hex(cp)}b`)).toBe('ab');
  });
  it.each(MARKDOWN)('replaces %s by its full-width form, leaving no ASCII one', (ascii, wide) => {
    const out = noticeText(`a${ascii}b${ascii}c`);
    expect(out).toBe(`a${wide}b${wide}c`);
    expect(out).not.toContain(ascii);
  });
  it('an unclosed inline tag cannot bold the rest of the line', () => {
    expect(noticeText('<b>team')).toBe('＜b＞team');
  });
  it('keeps ZWJ and the variation selector inside an emoji, and an ordinary name untouched', () => {
    expect(noticeText('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}')).toBe('\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'); // family
    expect(noticeText('\u2764\uFE0F')).toBe('\u2764\uFE0F'); // heart + VS16
    expect(noticeText('\u2764\uFE0F\u200D\u{1F525}')).toBe('\u2764\uFE0F\u200D\u{1F525}'); // heart on fire
    expect(noticeText('Team tick 2')).toBe('Team tick 2');
  });
  it('strips ZWJ and variation selectors that are not part of an emoji sequence', () => {
    expect(noticeText('a\u200Db')).toBe('ab');
    expect(noticeText('a\uFE0Fb')).toBe('ab');
    expect(noticeText('\u200D')).toBe('');
    // Directly after an emoji character is the round-2 table's keep rule, so this one stays.
    expect(noticeText('x👨\u200Dy')).toBe('x👨\u200Dy');
  });
  it('a stripped code point cannot rebuild a neutralized one (strip first, then substitute)', () => {
    expect(noticeText('<​b>')).toBe('＜b＞');
  });
  it('cuts the Agent name to 100 code points plus an ellipsis, and leaves 100 alone', () => {
    expect(noticeText('x'.repeat(100), true)).toBe('x'.repeat(100));
    expect(noticeText('x'.repeat(101), true)).toBe(`${'x'.repeat(100)}…`);
    expect(noticeText('x'.repeat(300), true)).toBe(`${'x'.repeat(100)}…`);
    // Code points, not UTF-16 units: 101 astral characters.
    expect(noticeText('😀'.repeat(101), true)).toBe(`${'😀'.repeat(100)}…`);
    // The ticker name is not cut here (cleanName caps it at 100 already).
    expect(noticeText('x'.repeat(300))).toBe('x'.repeat(300));
  });
  it('keeps the existing neutralization of links, mentions and controls', () => {
    expect(noticeText('see [a](http://x.y/z) @bob\u0007')).toBe('see ［a］（http：／／x．y／z） ＠bob');
  });
});

describe('#6349 review findings', () => {
  it('neutralizes & so an HTML named reference cannot decode to an invisible character in the portal', () => {
    for (const ref of ['&rlm;', '&ZeroWidthSpace;', '&zwj;', '&shy;', '&InvisibleTimes;']) {
      const out = noticeText(`a${ref}b`);
      expect(out).not.toContain('&');
      expect(out).toBe(`a＆${ref.slice(1)}b`);
    }
  });
  it('keeps a ZWJ before a pictographic character after a non-pictographic modifier (skin tone)', () => {
    expect(noticeText('\u{1F469}\u{1F3FD}\u200D\u{1F4BB}')).toBe('\u{1F469}\u{1F3FD}\u200D\u{1F4BB}');
  });
  it('keeps a ZWJ after a variation selector only before a pictographic character, and strips it otherwise', () => {
    expect(noticeText('\u2764\uFE0F\u200Dx')).toBe('\u2764\uFE0Fx');
    expect(noticeText('\u2764\uFE0F\u200D\u{1F525}')).toBe('\u2764\uFE0F\u200D\u{1F525}');
  });
  it('leaves no stray ZWJ at the truncation cut', () => {
    const out = noticeText(`${'x'.repeat(98)}\u{1F468}\u200D\u{1F469}`, true);
    expect(out).toBe(`${'x'.repeat(98)}\u{1F468}…`);
  });
});

describe('#6205 the posted notice (add and remove)', () => {
  const M = resolvers.Mutation as any;
  const ctx = (userId: string): Context => ({ db, userId, roles: ['READER'] });
  let admin: Context;
  let agentId: string;
  beforeEach(async () => {
    posted.length = 0;
    vi.spyOn(teamChat, 'postSystemNotice').mockImplementation(async (_db, _appId, text) => { posted.push(text); return true; });
    await cleanDb(db);
    const org = await db.organization.create({ data: { id: generateId(), name: 'Notice', urn: 'notice6205.com' } });
    const owner = await db.user.create({ data: { id: generateId(), githubId: 620501, githubUsername: 'notice-admin' } });
    await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
    admin = ctx(owner.id);
    const agent = await M.createAgent({}, { orgRef: org.id, name: 'Evil‮<b>*Agent*', personaRole: 'worker' }, admin);
    agentId = agent.id;
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Notice', urn: 'notice6205.com:team' } });
    await db.appAgent.create({ data: { appId: app.id, agentId } });
  });

  it('posts both names inert, on add and on remove, for a stored legacy name that carries a zero-width character', async () => {
    const name = 'Tick​_one';
    await M.addAgentTickerSubscription({}, { agentRef: agentId, name }, admin);
    await M.removeAgentTickerSubscription({}, { agentRef: agentId, name }, admin);
    expect(posted).toEqual([
      'Role Agent Evil＜b＞＊Agent＊ added a ticker subscription: Tick＿one.',
      'Role Agent Evil＜b＞＊Agent＊ removed a ticker subscription: Tick＿one.',
    ]);
  });

  it('cuts a long Agent name in the posted notice (the Agent-name doors set no cap)', async () => {
    await db.agent.update({ where: { id: agentId }, data: { name: 'L'.repeat(300) } });
    await M.addAgentTickerSubscription({}, { agentRef: agentId, name: 'Tick' }, admin);
    expect(posted).toEqual([`Role Agent ${'L'.repeat(100)}… added a ticker subscription: Tick.`]);
  });
});
