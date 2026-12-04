/** #435 — the agent task phrase search is free text that reaches the keyword half without passing findNodes: the same 512-character bound applies at its validation, before any search. */
import { beforeEach, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { setEmbeddingClientForTests, resetEmbeddingClientForTests } from '../../../../core/lib/embedding/index.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
const Q = resolvers.Query as any;
let ctx: Context;
let agentId: string;
beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { urn: 'phrase435.example', name: 'phrase' } });
  const user = await db.user.create({ data: { handle: 'reader435', roles: ['READER'] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: user.id, role: 'READER' } });
  ctx = { db, userId: user.id, roles: ['READER'] };
  const memory = await db.memory.create({ data: { urn: 'phrase435.example:a', name: 'a', class: 'system', organizationId: org.id } });
  const a = await db.agent.create({ data: { urn: 'phrase435.example:a', name: 'a', visibility: 'ORGANIZATION', organizationId: org.id, systemMemoryId: memory.id } });
  agentId = a.id;
  const app = await db.app.create({ data: { urn: 'phrase435.example:app', name: 'app', organizationId: org.id } });
  await db.appAgent.create({ data: { appId: app.id, agentId: a.id } });
  await db.appMember.create({ data: { appId: app.id, userId: user.id, role: 'member' } });
  await db.node.create({ data: { memoryId: memory.id, loc: 'tasks:one', name: 'one', isRunnable: true, abstract: 'recover the unicorn' } });
});
const list = (phrase: string) => Q.agentTaskList({}, { ref: agentId, phrase }, ctx);
const code = (p: Promise<unknown>) => p.then(() => undefined, (e: any) => e?.extensions?.code ?? `UNTYPED:${e?.name}`);

it('a 513-character phrase is BAD_USER_INPUT; 512 is searched', async () => {
  expect(await code(list('x'.repeat(513)))).toBe('BAD_USER_INPUT');
  expect(await code(list('x'.repeat(512)))).toBeUndefined();
});
it('a normal phrase still finds its task, and a refused 513-character one never reaches the embed call', async () => {
  const embed = vi.fn(async (t: string[]) => t.map(() => new Array(768).fill(0)));
  setEmbeddingClientForTests({ model: 'test', dim: 768, embed } as never);
  try {
    expect((await list('recover the unicorn')).map((e: any) => e.node.loc)).toEqual(['tasks:one']);
    embed.mockClear();
    expect(await code(list('x'.repeat(513)))).toBe('BAD_USER_INPUT');
    expect(embed).not.toHaveBeenCalled();
  } finally { resetEmbeddingClientForTests(); }
});
it.each([
  ['a ~70-word natural-language phrase (over the 64-leaf cap, under 512 characters)', Array.from({ length: 70 }, (_, i) => `w${i}`).join(' ')],
  ['a nested-parenthesis phrase (over the depth cap)', '((((((((( unicorn )))))))))'],
])('%s degrades to the literal fallback instead of throwing', async (_n, phrase) => {
  expect(phrase.length).toBeLessThanOrEqual(512);
  await expect(list(phrase)).resolves.toBeDefined();
});
it('an unindexable phrase (only negation) is BAD_USER_INPUT, never a silent empty list', async () => {
  expect(await code(list('-unicorn'))).toBe('BAD_USER_INPUT');
});
