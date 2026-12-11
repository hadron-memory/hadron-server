/**
 * #6153: a merge of two memories that folds a source node onto a chat root of the target leaves the source's chat engine
 * keys behind (#3501).
 *
 * `mergeMemories` folds a source node onto the target's node at the same address: the target keeps its fields and the
 * source fills the gaps. When the target is a chat root (a `record` at `chats:<name>`), the source's engine keys
 * (`ENGINE_KEYS`: the conversation, the stage, the route and the off-track state) are dropped before the fold, so they
 * never become a later engine seed on the surviving root, while its other data keys are folded as usual. Nothing held
 * that strip before this file: `chatRootEngineState3501.test.ts` merges onto a chat root, but its source carries no
 * engine key in its data. Here every key is checked, through the real GraphQL door, and so is the rule's edge: a target
 * that is not a chat root (another node type, or deeper under `chats`) takes the source's engine keys like any other.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { ENGINE_KEYS } from '../../../lib/chatRootEngineState.js';

const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

let admin: { id: string };
let source: { id: string };
let target: { id: string };
const as = (): Context => ({ db, userId: admin.id, roles: [] });

/** A value for every engine key, as a chat root written before #3501 held them in its data. */
const engineData = (): Record<string, unknown> => ({
  conversationName: 'src-conversation', stageName: 'src-stage', completedConversations: ['intro'],
  routeHistory: [{ conversation: 'intro' }], goalStack: ['goal'], lastOffTrackReason: 'drift', lastOffTrackAt: '2026-01-01T00:00:00.000Z',
});
const node = (memoryId: string, loc: string, nodeType: string, data: Record<string, unknown>) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc, nodeType, data: data as never } });
const dataAt = async (loc: string) =>
  (await db.node.findFirstOrThrow({ where: { memoryId: target.id, loc, deletedAt: null } })).data as Record<string, unknown>;

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Merge Engine Org', urn: 'merge-engine6153.example' } });
  admin = await db.user.create({ data: { githubId: 615390, githubUsername: 'me-admin', handle: 'me-admin', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  source = await M.createMemory(null, { orgRef: org.id, name: 'merge-source' }, as());
  target = await M.createMemory(null, { orgRef: org.id, name: 'merge-target' }, as());
});

describe('mergeMemories: a fold onto a chat root of the target', () => {
  it('drops every engine key of the source and folds its other data keys', async () => {
    expect([...ENGINE_KEYS]).toEqual(Object.keys(engineData()));
    await node(source.id, 'chats:alpha', 'record', { ...engineData(), note: 'from-source', title: 'Source' });
    await node(target.id, 'chats:alpha', 'record', { title: 'Target' });

    await M.mergeMemories(null, { input: { source: source.id, target: target.id, include: ['DATA'] } }, as());

    expect(await dataAt('chats:alpha')).toEqual({ title: 'Target', note: 'from-source' });
  });

  it('keeps the target\'s own engine keys: a fold never writes over them', async () => {
    await node(source.id, 'chats:beta', 'record', { ...engineData(), note: 'from-source' });
    await node(target.id, 'chats:beta', 'record', { conversationName: 'target-conversation', stageName: 'target-stage' });

    await M.mergeMemories(null, { input: { source: source.id, target: target.id, include: ['DATA'] } }, as());

    expect(await dataAt('chats:beta')).toEqual({ conversationName: 'target-conversation', stageName: 'target-stage', note: 'from-source' });
  });

  it('a target that is not a chat root takes the source\'s engine keys like any other data key', async () => {
    // Another node type at a chat root's address, and a record one level deeper under `chats`.
    await node(source.id, 'chats:gamma', 'record', { ...engineData(), note: 'from-source' });
    await node(target.id, 'chats:gamma', 'info', { title: 'Target' });
    await node(source.id, 'chats:delta:messages', 'record', { ...engineData(), note: 'from-source' });
    await node(target.id, 'chats:delta:messages', 'record', { title: 'Target' });
    await node(source.id, 'notes:epsilon', 'record', { ...engineData(), note: 'from-source' });
    await node(target.id, 'notes:epsilon', 'record', { title: 'Target' });

    await M.mergeMemories(null, { input: { source: source.id, target: target.id, include: ['DATA'] } }, as());

    for (const loc of ['chats:gamma', 'chats:delta:messages', 'notes:epsilon']) {
      expect([loc, await dataAt(loc)]).toEqual([loc, { ...engineData(), note: 'from-source', title: 'Target' }]);
    }
  });
});
