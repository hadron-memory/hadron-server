/**
 * #5435 — follow-ups to #5390's chatbot container parents (reviewers' P3s on PR #5417):
 * - item 2, test gaps: an MCP writer on a non-Agent memory gains no parents; hadron_create_parent_node at
 *   `prompts:<name>:<stage>` adds `prompts` and `prompts:<name>`; and `missingChatbotContainers` never returns a loc the
 *   same write is itself creating (its pre-filter).
 * - item 3: `createChatbotContainers` refuses a loc that is not a container (a family root or `prompts:<name>`) with the
 *   named ChatbotContainerLocError, instead of a TypeError from an unchecked map read (or a mis-made node), and writes
 *   nothing.
 * Item 1 (the race pin) is hardened in place in resolvers.chatbotAncestors5390.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { createTestableMcpServer } from '../../../../../composition/mcp/server.js';
import { ChatbotContainerLocError, createChatbotContainers, missingChatbotContainers } from '../../../lib/chatbotAncestors.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({ writeNodeToGit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({ syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }) }));
vi.mock('../../../../../shared/lib/bus/index.js', () => ({ getBusClient: vi.fn(async () => null) }));

const ORG = 'org-5435';
let orgId: string;
let userId: string;
const mcp = () => createTestableMcpServer({ userId, roles: ['READER'], clientId: `user:${userId}` });
const liveLocs = async (memoryId: string) =>
  (await db.node.findMany({ where: { memoryId, deletedAt: null }, select: { loc: true } })).map((n) => n.loc).sort();

async function bareAgent(name: string): Promise<{ id: string; memoryId: string; urn: string }> {
  const urn = `${ORG}:${name}-sys`;
  const m = await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn, name: `${name} System`, class: 'system', acceptsUploads: false, vectorIndexEnabled: false } });
  const a = await db.agent.create({ data: { organizationId: orgId, name, urn: `${ORG}:${name}`, systemMemoryId: m.id, visibility: 'ORGANIZATION' } });
  return { id: a.id, memoryId: m.id, urn };
}

beforeEach(async () => {
  await cleanDb(db);
  orgId = (await db.organization.create({ data: { id: generateId(), name: ORG, urn: ORG } })).id;
  userId = (await db.user.create({ data: { id: generateId(), handle: 'u-5435', email: 'u-5435@example.test', roles: ['READER'] } })).id;
  await db.orgMember.create({ data: { organizationId: orgId, userId, role: 'OWNER' } });
});

describe('#5435 item 2: MCP writers', () => {
  it('hadron_create_node on a knowledge memory gains no parents', async () => {
    await db.memory.create({ data: { id: generateId(), organizationId: orgId, urn: `${ORG}:know`, name: 'know', class: 'knowledge', vectorIndexEnabled: false } });
    const k = await db.memory.findFirstOrThrow({ where: { urn: `${ORG}:know` } });
    const out = await mcp().callToolText('hadron_create_node', { urn: `hrn:node:${ORG}:know:prompts:welcome:greet`, name: 'greet', nodeType: 'system', content: 'hi' });
    expect(out).not.toMatch(/denied|refus|error/i);
    expect(await liveLocs(k.id)).toEqual(['prompts:welcome:greet']);
  });

  it('hadron_create_parent_node at `prompts:<name>:<stage>` adds `prompts` and `prompts:<name>`', async () => {
    const a = await bareAgent('stage-parent');
    const out = await mcp().callToolText('hadron_create_parent_node', { urn: `hrn:node:${a.urn}:prompts:welcome:greet`, name: 'greet' });
    expect(out).not.toMatch(/denied|refus|error/i);
    expect(await liveLocs(a.memoryId)).toEqual(['prompts', 'prompts:welcome', 'prompts:welcome:greet']);
  });
});

describe('#5435 item 2: the pre-filter in missingChatbotContainers', () => {
  it('a loc the same write creates is never also returned as a container to create', async () => {
    const a = await bareAgent('prefilter');
    expect(await missingChatbotContainers(db, a.memoryId, ['prompts:welcome:greet'])).toEqual(['prompts', 'prompts:welcome']);
    expect(await missingChatbotContainers(db, a.memoryId, ['prompts', 'prompts:welcome:greet'])).toEqual(['prompts:welcome']);
    expect(await missingChatbotContainers(db, a.memoryId, ['prompts:welcome', 'prompts:welcome:greet', 'conversations'])).toEqual(['prompts']);
  });
});

describe('#5435 item 3: createChatbotContainers refuses a loc that is not a container', () => {
  it.each([
    ['notes'], ['notes:a'], ['__proto__'], ['constructor'], ['conversations:welcome'], ['prompts:welcome:greet'], ['prompts:'], [''],
  ])('%j: ChatbotContainerLocError, nothing written', async (loc) => {
    const a = await bareAgent(`refuse-${generateId().slice(-6)}`);
    const err = await createChatbotContainers(db, a.memoryId, ['prompts', loc], null).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ChatbotContainerLocError);
    expect((err as ChatbotContainerLocError).code).toBe('CHATBOT_CONTAINER_LOC_INVALID');
    expect(await liveLocs(a.memoryId)).toEqual([]);
  });

  it('every valid container is still created as before (no change to a valid write)', async () => {
    const a = await bareAgent('valid');
    await createChatbotContainers(db, a.memoryId, ['conversations', 'prompts', 'prompts:welcome'], null);
    const rows = await db.node.findMany({ where: { memoryId: a.memoryId }, orderBy: { loc: 'asc' }, select: { loc: true, name: true, nodeType: true, description: true } });
    expect(rows).toEqual([
      { loc: 'conversations', name: 'Conversations', nodeType: 'system', description: 'Parent of the Agent\'s conversations.' },
      { loc: 'prompts', name: 'Prompts', nodeType: 'system', description: 'Parent of the Agent\'s prompt templates, one parent per conversation.' },
      { loc: 'prompts:welcome', name: 'welcome', nodeType: 'system', description: 'Parent of the prompt templates of the stages of conversation welcome.' },
    ]);
  });
});
