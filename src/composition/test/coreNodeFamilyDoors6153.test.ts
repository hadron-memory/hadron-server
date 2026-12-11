/**
 * #6153: the question refusal at `core`'s generic node doors, as a caller reads it.
 *
 * Before the slot `ownedNodeFamilies` each door passed the words of its own refusal as a literal ("Moving this
 * node", "Deleting this node"). Now a door passes the NAME of its operation and `platform` chooses the words
 * (`src/modules/platform/lib/ownedNodeFamilies.ts`). `coreNodeFamilies6153.test.ts` holds that each operation name
 * maps to its old words; this file holds the other half, which nothing held before: **each door names its own
 * operation**. A door that passed `'merge'` where it moves would still refuse with the right code and the wrong
 * sentence, and the tests that pin `QUESTION_CONTAINED` would stay green.
 *
 * Every refusal is read through the real door (the GraphQL resolver), with the whole message compared, so a door
 * that swaps two operation names, or stops asking, fails here.
 *
 * The compiled-prompt refusal carries the operation too (`extensions.op`, and in its message): two groups hold that
 * each door passes its own, and that where one door asks both families (a delete and a move of a subtree that holds a
 * compiled prompt and a question), the compiled-prompt refusal comes first, as the platform filler's order says.
 *
 * The other groups pin guards the doors had before the slot and no test failed without (proved by breaking the same
 * line on `main`): the merge of two memories, `core`'s internal create, and the sweep of expired anonymous memories.
 *
 * The last group reads a node's content through the real read (`node(ref:)` and the content resolver) and holds that
 * every role of the boot-prompt family reads with its variables as written, as before the read asked the register
 * (`bootPromptRead2043.test.ts` holds the legacy role, a dotted role and the compiled prompt; this adds the rest), that
 * the read does ask it, and that it asks only where it did: after the early returns and never for an `includes` read.
 *
 * The group after it restores node revisions captured in an older spelling of the boot-prompt family's kind through
 * the real `restoreNodeRevision`, and holds that the restored node has the type and role it had before the restore
 * asked the register, that the restore does ask it, and that it refuses with the slot empty.
 *
 * The last group writes the `seq` of a chat message through the real `createNode`, `updateNode` and
 * `restoreNodeRevision`, and holds that each door's refusal is the message family's, with the door's own operation in
 * its text and extensions, that the doors ask the register (a composition with no family admits the write), and that
 * they refuse with the slot empty. `resolvers.legacyChatSeq2987.test.ts` holds the shapes of a seq write.
 *
 * The group after it merges two memories whose chat roots collide through the real `mergeMemories`, and holds that the
 * merge asks the register which data keys a fold leaves out: with a composition that has no family the source's engine
 * keys are folded like any other, and with the slot empty the merge refuses and folds nothing.
 * `resolvers.mergeChatRootEngineKeys6153.test.ts` holds what a full server leaves out.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { ApolloServer } from '@apollo/server';
import { createNode as internalCreateNode } from '../../modules/core/controller/operations/createNode.js';
import { mergeMemoryGraph } from '../../modules/core/controller/operations/mergeMemories.js';
import { coreNeeds } from '../../modules/core/needs.js';
import { platformAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { resolveNodeContent } from '../../modules/core/lib/includes/resolveNodeContent.js';
import { cleanupAnonymousMemories } from '../../modules/core/jobs/cleanupAnonymousMemories.js';
import {
  BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_ROLE, BOOT_PROMPT_RULE_ROLE, BOOT_PROMPT_SOURCE_ROLE, LEGACY_BOOT_PROMPT_RULE_ROLE,
  RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE, withCompileWrite,
} from '../../modules/platform/lib/bootPrompt.js';
import { bootPromptNodeFamily, questionNodeFamily } from '../../modules/platform/lib/ownedNodeFamilies.js';
import { LegacyMessageSeqError } from '../../modules/platform/lib/legacyMessageSeq.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { typeDefs } from '../api/graphql/schema/typeDefs.js';

let admin: { id: string };
let writer: { id: string };
let decider: { id: string };
let orgId: string;
let memory: { id: string; urn: string };

const as = (userId = admin.id): Context => ({ db, userId, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;

const refusalOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};
/** The refusal for an operation that would delete, move or merge a question or a log, as the doors worded it before the slot. */
const contained = (words: string) =>
  `${words} is refused: it would delete, move or merge a question or a question log. ` +
  'Questions are never deleted or moved; a question is withdrawn through its own operation.';
/** The refusal for placing a node directly under a log, as the doors worded it before the slot. */
const underLog = (words: string, loc: string) =>
  `${words} is refused: "${loc}" is directly under a question log, whose child locs are its question codes. Questions are asked with askQuestion.`;

const plainNode = (loc: string, memoryId = memory.id) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: loc } });
/** A question log at `loc` and one question in it, both written by their own doors. */
async function logWithQuestion(loc = 'questions'): Promise<{ log: { id: string; loc: string }; question: { id: string; loc: string } }> {
  const log = await M.createQuestionLog(null, { memoryRef: memory.id, loc, defaultDeciders: [decider.id] }, as());
  const question = await M.askQuestion(null, {
    logRef: log.row.id, input: { title: 'Ship the codec?', yesno: true, recommendation: { key: 'yes', reason: 'ready' } },
  }, as(writer.id));
  return { log: log.row, question: question.row };
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Family Doors Org', urn: 'family-doors.example' } });
  orgId = org.id;
  admin = await db.user.create({ data: { githubId: 615301, githubUsername: 'fd-admin', handle: 'fd-admin', roles: [] } });
  writer = await db.user.create({ data: { githubId: 615302, githubUsername: 'fd-writer', handle: 'fd-writer', roles: [] } });
  decider = await db.user.create({ data: { githubId: 615303, githubUsername: 'fd-decider', handle: 'fd-decider', roles: [] } });
  await db.orgMember.createMany({ data: [
    { organizationId: org.id, userId: admin.id, role: 'ADMIN' },
    { organizationId: org.id, userId: writer.id, role: 'CONTRIBUTOR' },
    { organizationId: org.id, userId: decider.id, role: 'CONTRIBUTOR' },
  ] });
  memory = await resolvers.Mutation.createMemory(null, { orgRef: org.id, name: 'team-shared' }, as());
});

describe('each door names its own operation in the question refusal', () => {
  it('moveNode: a question, and a subtree that holds one, are refused as a move', async () => {
    await plainNode('team');
    const { question } = await logWithQuestion('team:questions');
    const one = await refusalOf(M.moveNode(null, { sourceRef: question.id, targetUrn: `${memory.urn}:elsewhere` }, as()));
    expect(one.message).toBe(contained('Moving this node'));
    expect(one.extensions).toEqual({ code: 'QUESTION_CONTAINED', questionLocs: [question.loc] });

    const team = await db.node.findFirstOrThrow({ where: { memoryId: memory.id, loc: 'team' } });
    const subtree = await refusalOf(M.moveNode(null, { sourceRef: team.id, targetUrn: `${memory.urn}:team2` }, as()));
    expect(subtree.message).toBe(contained('Moving this node'));
    expect((subtree.extensions.questionLocs as string[]).sort()).toEqual(['team:questions', question.loc].sort());
  });

  it('moveNode: a node placed directly under a log is refused as a move', async () => {
    await logWithQuestion();
    const loose = await plainNode('loose');
    const e = await refusalOf(M.moveNode(null, { sourceRef: loose.id, targetUrn: `${memory.urn}:questions:ZZ` }, as()));
    expect(e.message).toBe(underLog('Moving this node', 'questions:ZZ'));
    expect(e.extensions).toEqual({ code: 'QUESTION_CONTAINED', loc: 'questions:ZZ' });
    expect((await db.node.findUniqueOrThrow({ where: { id: loose.id } })).loc).toBe('loose');
  });

  it('createNode: a node placed directly under a log is refused as a create', async () => {
    await logWithQuestion();
    const e = await refusalOf(M.createNode(null, { input: { memoryRef: memory.id, loc: 'questions:ZZ', name: 'squat' } }, as()));
    expect(e.message).toBe(underLog('Creating this node', 'questions:ZZ'));
    expect(e.extensions).toEqual({ code: 'QUESTION_CONTAINED', loc: 'questions:ZZ' });
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'questions:ZZ' } })).toBe(0);
  });

  it('deleteNode: a question, soft or hard, is refused as a delete', async () => {
    const { question } = await logWithQuestion();
    for (const hard of [false, true]) {
      const e = await refusalOf(M.deleteNode(null, { nodeRef: question.id, hard }, as()));
      expect(e.message).toBe(contained('Deleting this node'));
      expect(e.extensions).toEqual({ code: 'QUESTION_CONTAINED', questionLocs: [question.loc] });
    }
    expect((await db.node.findUniqueOrThrow({ where: { id: question.id } })).deletedAt).toBeNull();
  });

  it('mergeNodes: a question as the source or as the target is refused as a merge', async () => {
    const { question } = await logWithQuestion();
    const plain = await plainNode('plain');
    for (const input of [{ source: plain.id, target: question.id }, { source: question.id, target: plain.id, deleteSource: true }]) {
      const e = await refusalOf(M.mergeNodes(null, { input }, as()));
      expect(e.message).toBe(contained('Merging these nodes'));
      expect(e.extensions).toEqual({ code: 'QUESTION_CONTAINED', questionLocs: [question.loc] });
    }
    expect((await db.node.findUniqueOrThrow({ where: { id: question.id } })).deletedAt).toBeNull();
  });

  it('extractParentNodeToMemory: a subtree that holds a question is refused, as a copy and as a move, each in its own words', async () => {
    const team = await plainNode('team');
    const { question } = await logWithQuestion('team:questions');
    await plainNode('survivor'); // a move must leave a node outside the subtree

    const copy = await refusalOf(M.extractParentNodeToMemory(null, { parentRef: team.id, targetUrn: 'family-doors.example::copied' }, as()));
    expect(copy.message).toBe(contained('Extracting this subtree'));
    expect((copy.extensions.questionLocs as string[]).sort()).toEqual(['team:questions', question.loc].sort());
    expect(copy.extensions.code).toBe('QUESTION_CONTAINED');

    const move = await refusalOf(M.extractParentNodeToMemory(null, { parentRef: team.id, targetUrn: 'family-doors.example::moved', move: true }, as()));
    expect(move.message).toBe(contained('Extracting and moving this subtree'));
    expect(move.extensions.code).toBe('QUESTION_CONTAINED');

    // Nothing was made and nothing left.
    expect(await db.memory.count({ where: { organizationId: orgId } })).toBe(1);
    expect(await db.node.count({ where: { memoryId: memory.id, deletedAt: null, loc: { startsWith: 'team' } } })).toBe(3);
  });

  it("the three history doors: a question's history is refused as an edit, a revision delete and a clear", async () => {
    const { question } = await logWithQuestion();
    await M.amendQuestion(null, { ref: question.id, input: { title: 'Ship the codec now?' }, expectedRevision: 1, reason: 'sharper' }, as(writer.id));
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: question.id } });
    const doors: Array<[string, () => Promise<unknown>]> = [
      ["Editing a question's history", () => M.updateNodeRevision(null, { nodeRevRef: rev.id, revLabel: 'x' }, as())],
      ["Deleting a question's revision", () => M.deleteNodeRevision(null, { nodeRevRef: rev.id }, as())],
      ["Clearing a question's history", () => M.clearNodeHistory(null, { nodeRef: question.id }, as())],
    ];
    for (const [words, door] of doors) {
      const e = await refusalOf(door());
      expect([words, e.message]).toEqual([words, contained(words)]);
      expect(e.extensions).toEqual({ code: 'QUESTION_CONTAINED', questionLocs: [question.loc] });
    }
    expect(await db.nodeRevision.findUniqueOrThrow({ where: { id: rev.id } })).toMatchObject({ revLabel: rev.revLabel });
  });
});

/** The compiled-prompt refusal as `platform` words it, for the operation a door names. */
const compiledRefusal = (op: string, refusal: 'produces' | 'removes' | 'edits') => {
  const what = refusal === 'produces' ? 'create a compiled boot prompt'
    : refusal === 'removes' ? 'turn a compiled boot prompt into another node' : 'change a compiled boot prompt';
  return `BOOT_PROMPT_COMPILED_WRITE: a generic ${op} cannot ${what}. A compiled boot prompt is written only by a compile.`;
};
const compiledAt = (loc = 'boot:compiled') => withCompileWrite(() => db.node.create({
  data: { id: generateId(), memoryId: memory.id, loc, name: 'compiled', content: 'compiled text', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: 'system' },
}));
/** The refusal holds the code, the operation the door named and the kind of refusal, in the words for that operation. */
const expectCompiledRefusal = (e: GraphQLError, op: string, refusal: 'produces' | 'removes' | 'edits') => {
  expect(e.message).toBe(compiledRefusal(op, refusal));
  expect(e.extensions).toEqual({ code: 'BOOT_PROMPT_COMPILED_WRITE', kind: BOOT_PROMPT_COMPILED_ROLE, op, refusal });
};

describe('where both families apply, the compiled-prompt refusal comes first', () => {
  // `platform/lib/ownedNodeFamilies.ts`: "Where a door asks both families at one place (a move, a delete), the
  // compiled-prompt refusal comes first". A subtree that holds a compiled prompt AND a question log with a question.
  const subtree = async () => {
    const team = await plainNode('team');
    const compiled = await compiledAt('team:boot:compiled');
    await logWithQuestion('team:questions');
    return { team, compiled };
  };

  it('deleteNode, recursive (soft and hard): refused as a delete of a compiled prompt, not as a question', async () => {
    const { team, compiled } = await subtree();
    for (const hard of [false, true]) {
      expectCompiledRefusal(await refusalOf(M.deleteNode(null, { nodeRef: team.id, recursive: true, hard }, as())), 'delete', 'edits');
    }
    expect((await db.node.findUniqueOrThrow({ where: { id: compiled.id } })).deletedAt).toBeNull();
    expect(await db.node.count({ where: { memoryId: memory.id, deletedAt: null, loc: { startsWith: 'team' } } })).toBe(4);
  });

  it('moveNode: refused as a move of a compiled prompt, not as a question', async () => {
    const { team, compiled } = await subtree();
    expectCompiledRefusal(await refusalOf(M.moveNode(null, { sourceRef: team.id, targetUrn: `${memory.urn}:team2` }, as())), 'move', 'edits');
    expect((await db.node.findUniqueOrThrow({ where: { id: compiled.id } })).loc).toBe('team:boot:compiled');
  });
});

describe('each door passes its own operation to the compiled-prompt refusal', () => {
  it('createNode and updateNode: a create that produces one, an update that changes one', async () => {
    expectCompiledRefusal(await refusalOf(M.createNode(null, {
      input: { memoryRef: memory.id, loc: 'made', name: 'made', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: 'system' },
    }, as())), 'create', 'produces');
    const compiled = await compiledAt();
    expectCompiledRefusal(await refusalOf(M.updateNode(null, { input: { ref: compiled.id, content: 'edited' } }, as())), 'update', 'edits');
  });

  it('deleteNode, moveNode and mergeNodes on the compiled prompt itself', async () => {
    const compiled = await compiledAt();
    const plain = await plainNode('plain');
    expectCompiledRefusal(await refusalOf(M.deleteNode(null, { nodeRef: compiled.id }, as())), 'delete', 'edits');
    expectCompiledRefusal(await refusalOf(M.moveNode(null, { sourceRef: compiled.id, targetUrn: `${memory.urn}:elsewhere` }, as())), 'move', 'edits');
    for (const input of [{ source: compiled.id, target: plain.id }, { source: plain.id, target: compiled.id }]) {
      expectCompiledRefusal(await refusalOf(M.mergeNodes(null, { input }, as())), 'merge', 'edits');
    }
  });

  it('createEdge, updateEdge and deleteEdge on an edge whose source is the compiled prompt: each an update of it', async () => {
    const compiled = await compiledAt();
    const other = await plainNode('notes:target');
    const kept = await db.edge.create({
      data: { id: generateId(), memoryId: memory.id, loc: 'boot:compiled->notes:target', name: 'compiled-from', sourceId: compiled.id, targetId: other.id } as never,
    });
    const doors: Array<[string, () => Promise<unknown>]> = [
      ['createEdge', () => M.createEdge(null, { sourceRef: compiled.id, targetRef: other.id, name: 'cites' }, as())],
      ['updateEdge', () => M.updateEdge(null, { edgeRef: kept.id, description: 'changed' }, as())],
      ['deleteEdge', () => M.deleteEdge(null, { edgeRef: kept.id }, as())],
    ];
    for (const [door, write] of doors) {
      const e = await refusalOf(write());
      expect([door, e.message, e.extensions]).toEqual([door, compiledRefusal('update', 'edits'),
        { code: 'BOOT_PROMPT_COMPILED_WRITE', kind: BOOT_PROMPT_COMPILED_ROLE, op: 'update', refusal: 'edits' }]);
    }
    expect(await db.edge.findMany({ where: { sourceId: compiled.id }, select: { id: true, deletedAt: true } })).toEqual([{ id: kept.id, deletedAt: null }]);
  });

  it('restoreNode and restoreNodeRevision: each a restore', async () => {
    const compiled = await compiledAt();
    await withCompileWrite(() => M.updateNode(null, { input: { ref: compiled.id, content: 'second compile' } }, as()));
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: compiled.id } });
    expectCompiledRefusal(await refusalOf(M.restoreNodeRevision(null, { nodeRevRef: rev.id }, as())), 'restore', 'edits');
    await db.node.update({ where: { id: compiled.id }, data: { deletedAt: new Date() } });
    expectCompiledRefusal(await refusalOf(M.restoreNode(null, { nodeRef: compiled.id }, as())), 'restore', 'edits');
    expect((await db.node.findUniqueOrThrow({ where: { id: compiled.id } })).deletedAt).not.toBeNull();
  });
});

describe('a merge of two memories leaves the compiled boot prompt where it is', () => {
  let target: { id: string; urn: string };
  let restore: (() => void) | null = null;
  const compiledIn = (memoryId: string, id = generateId()) => withCompileWrite(() => db.node.create({
    data: { id, memoryId, loc: 'boot:compiled', name: 'compiled', content: 'compiled text', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: 'system' },
  }));
  const node = (memoryId: string, id: string, loc: string, extra: Record<string, unknown> = {}) =>
    db.node.create({ data: { id, memoryId, loc, name: loc, content: `Body ${loc}`, ...extra } });
  // Page and batch size 1: every node is classified and committed on its own.
  const mergeByOne = () => mergeMemoryGraph(db, {
    ownerLimitCaller: null, sourceMemoryId: memory.id, targetMemoryId: target.id, fields: new Set(), deleteSourceMem: false,
    editor: { userId: admin.id, info: null, workerId: null, agentId: null } as never, batchSize: 1, classifyPageSize: 1,
  });
  const memoryOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).memoryId;

  beforeEach(async () => {
    target = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'merge-target' }, as());
  });
  afterEach(() => { restore?.(); restore = null; });

  it('a fold onto a compiled prompt of the target is refused before any batch commits', async () => {
    const moving = await plainNode('a');
    await plainNode('boot:compiled'); // would fold onto the target's compiled prompt
    const compiled = await compiledIn(target.id);
    const e = await refusalOf(M.mergeMemories(null, { input: { source: memory.id, target: target.id } }, as()));
    expect(e.extensions).toMatchObject({ code: 'BOOT_PROMPT_COMPILED_WRITE', op: 'merge', refusal: 'edits' });
    // Not a partial merge: the node that could have moved did not.
    expect(e.extensions.partialMerge).toBeUndefined();
    expect(await memoryOf(moving.id)).toBe(memory.id);
    expect(await db.node.findUniqueOrThrow({ where: { id: compiled.id } })).toMatchObject({ content: 'compiled text', revSeq: compiled.revSeq });
  });

  it("the tombstone check before the first batch does not count the source's compiled prompt, which never moves", async () => {
    const moving = await plainNode('a');
    const compiled = await compiledIn(memory.id);
    // A deleted node of the target at the compiled prompt's address: an obstacle only to a node that would move there.
    await node(target.id, generateId(), 'boot:compiled', { deletedAt: new Date() });
    await M.mergeMemories(null, { input: { source: memory.id, target: target.id } }, as());
    expect(await memoryOf(moving.id)).toBe(target.id);
    expect(await memoryOf(compiled.id)).toBe(memory.id);
  });

  it("a partial merge's report counts what a second run would carry, and not the compiled prompt", async () => {
    // Ids sort in this order, so the scan meets `a`, then the compiled prompt (left out), then `collide`.
    await node(memory.id, '00000000000000000000000000000001', 'a');
    const compiled = await compiledIn(memory.id, '00000000000000000000000000000002');
    await node(memory.id, 'ffffffffffffffffffffffffffffff09', 'collide');
    const liveInSource = () => db.node.count({ where: { memoryId: memory.id, deletedAt: null } });
    expect(await liveInSource()).toBe(3);
    // A tombstone that appears in the target once `a` has moved: the batch that would move `collide` refuses.
    const transaction = db.$transaction.bind(db);
    let planted = false;
    const spy = vi.spyOn(db, '$transaction').mockImplementation((async (...args: unknown[]) => {
      if (!planted && (await liveInSource()) === 2) {
        planted = true;
        await node(target.id, generateId(), 'collide', { deletedAt: new Date() });
      }
      return (transaction as (...a: unknown[]) => unknown)(...args);
    }) as never);
    let e: GraphQLError;
    try { e = await refusalOf(mergeByOne()); } finally { spy.mockRestore(); }
    expect(planted).toBe(true);
    expect(e.extensions).toMatchObject({
      code: 'MERGE_TARGET_LOC_TOMBSTONED',
      partialMerge: { applied: true, relocated: 1, folded: 0, remainingSourceNodes: 1 },
    });
    expect(await memoryOf(compiled.id)).toBe(memory.id);
  });

  it('a compiled prompt the page read did not leave out is refused under the batch lock, and stays', async () => {
    // The page read leaves compiled prompts out by the family's filter; the check under the batch's lock is for one
    // that became compiled after the read. A family that states no filter stands in for that: the row reaches the batch.
    const removal = coreNeeds.use('beforeMemoryRemoved');
    const reconfigured = coreNeeds.use('beforeMemoryReconfigured');
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    coreNeeds.provide('beforeMemoryRemoved', 'platform', removal);
    coreNeeds.provide('beforeMemoryReconfigured', 'platform', reconfigured);
    const unfiltered = { ...bootPromptNodeFamily, ownerWritten: { ...bootPromptNodeFamily.ownerWritten!, outside: {} } };
    coreNeeds.provide('ownedNodeFamilies', 'platform', () => [unfiltered, questionNodeFamily]);

    const compiled = await compiledIn(memory.id);
    const e = await refusalOf(mergeByOne());
    expect(e.extensions).toMatchObject({ code: 'BOOT_PROMPT_COMPILED_WRITE', op: 'merge', refusal: 'edits' });
    expect(await memoryOf(compiled.id)).toBe(memory.id);
  });
});

describe("`core`'s internal create writes no node of the boot-prompt family", () => {
  const codeOf = async (p: Promise<unknown>) => (await refusalOf(p)).extensions?.code;

  it('refuses a node that names a role of the family, compiled or source, and writes nothing', async () => {
    for (const role of [BOOT_PROMPT_COMPILED_ROLE, BOOT_PROMPT_SOURCE_ROLE]) {
      const e = await refusalOf(internalCreateNode({ memoryId: memory.id, loc: 'made', name: 'made', role } as Parameters<typeof internalCreateNode>[0]));
      expect(e.extensions).toMatchObject({ code: 'BOOT_PROMPT_COMPILED_WRITE', op: 'create', refusal: 'produces' });
    }
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'made' } })).toBe(0);
  });

  it('refuses the retired compiled node type', async () => {
    const node = { memoryId: memory.id, loc: 'made', name: 'made', nodeType: RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE };
    expect(await codeOf(internalCreateNode(node as Parameters<typeof internalCreateNode>[0]))).toBe('BOOT_PROMPT_COMPILED_WRITE');
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'made' } })).toBe(0);
  });

  it('refuses to write over a compiled boot prompt, and leaves it as it was', async () => {
    const compiled = await withCompileWrite(() => db.node.create({
      data: { id: generateId(), memoryId: memory.id, loc: 'boot:compiled', name: 'compiled', content: 'compiled text', role: BOOT_PROMPT_COMPILED_ROLE, nodeType: 'system' },
    }));
    const e = await refusalOf(internalCreateNode({ memoryId: memory.id, loc: 'boot:compiled', name: 'changed', content: 'changed' }));
    expect(e.extensions).toMatchObject({ code: 'BOOT_PROMPT_COMPILED_WRITE', op: 'update', refusal: 'edits' });
    expect(await db.node.findUniqueOrThrow({ where: { id: compiled.id } })).toMatchObject({ name: 'compiled', content: 'compiled text' });
  });

  it('still writes an ordinary node', async () => {
    const made = await internalCreateNode({ memoryId: memory.id, loc: 'ordinary', name: 'ordinary' });
    expect(made.loc).toBe('ordinary');
  });
});

describe('the sweep of expired anonymous memories leaves one that holds a kept record', () => {
  it('deletes an expired anonymous memory with ordinary nodes only, and keeps one with a question log or a question', async () => {
    const agent = await db.agent.create({
      data: {
        id: generateId(), organizationId: orgId, urn: 'family-doors.example:bot', name: 'bot', description: 'sweep fixture',
        type: 'CHATBOT', surfaces: ['api'], visibility: 'ORGANIZATION',
      },
    });
    const expired = async (name: string, nodes: Array<{ loc: string; role: string | null }>) => {
      const row = await db.memory.create({
        data: {
          id: generateId(), organizationId: orgId, urn: `family-doors.example:bot:anon:${name}`, name, class: 'knowledge',
          userMemoryOfAgentId: agent.id, anonymousExpiresAt: new Date(Date.now() - 86_400_000),
        },
      });
      for (const node of nodes) await db.node.create({ data: { id: generateId(), memoryId: row.id, loc: node.loc, name: node.loc, role: node.role } });
      return row.id;
    };
    const ordinary = await expired('ordinary', [{ loc: 'note', role: null }]);
    const withLog = await expired('with-log', [{ loc: 'note', role: null }, { loc: 'questions', role: 'question.log' }]);
    const withQuestion = await expired('with-question', [{ loc: 'questions:AB', role: 'question' }]);

    expect(await cleanupAnonymousMemories(db)).toBe(1);
    const left = (await db.memory.findMany({ where: { id: { in: [ordinary, withLog, withQuestion] } }, select: { id: true } })).map((m) => m.id);
    expect(left.sort()).toEqual([withLog, withQuestion].sort());
  });
});

describe('a direct read serves a boot-prompt node with its variables as written, as before', () => {
  const server = new ApolloServer<Context>({ typeDefs, resolvers });
  afterAll(() => server.stop());
  const TEMPLATE = 'Hi {{greeting}} [{{> inc}}]';
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  const mk = (loc: string, role: string | null, content: string | null = TEMPLATE, nodeType = 'system') =>
    db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc, content, role, nodeType, data: { greeting: 'OWN' } } });
  const read = async (loc: string) => {
    const res = await server.executeOperation(
      { query: 'query($ref: ID!) { node(ref: $ref) { content } }', variables: { ref: `hrn:node:${memory.urn}:${loc}` } },
      { contextValue: as() },
    );
    if (res.body.kind !== 'single') throw new Error('unexpected incremental result');
    return { content: (res.body.singleResult.data as { node: { content: string } } | null)?.node?.content, errors: res.body.singleResult.errors };
  };

  beforeEach(async () => {
    await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'inc', name: 'inc', content: 'INCLUDED {{greeting}}' } });
  });

  it('every role of the family: includes resolve, variables stay as written; a role outside it renders over data', async () => {
    const family = [BOOT_PROMPT_ROLE, BOOT_PROMPT_SOURCE_ROLE, BOOT_PROMPT_RULE_ROLE, LEGACY_BOOT_PROMPT_RULE_ROLE];
    for (const [i, role] of family.entries()) await mk(`fam${i}`, role);
    await withCompileWrite(() => mk('compiled', BOOT_PROMPT_COMPILED_ROLE));
    for (const loc of [...family.map((_, i) => `fam${i}`), 'compiled']) {
      expect([loc, (await read(loc)).content]).toEqual([loc, 'Hi {{greeting}} [INCLUDED {{greeting}}]']);
    }
    for (const [i, role] of [null, 'prompt.other', 'boot-prompt-rules', 'note'].entries()) {
      await mk(`other${i}`, role, TEMPLATE, 'info');
      expect([role, (await read(`other${i}`)).content]).toEqual([role, 'Hi OWN [INCLUDED OWN]']);
    }
  });

  it('the read asks the register: a composition with no family renders a boot-prompt node over its data', async () => {
    await mk('src', BOOT_PROMPT_SOURCE_ROLE);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    coreNeeds.provide('ownedNodeFamilies', 'memory-only', () => []);
    expect((await read('src')).content).toBe('Hi OWN [INCLUDED OWN]');
  });

  it('with the slot empty a resolved read refuses, and it asks only where it did: not raw, not without a template, not for an `includes` read', async () => {
    const src = await mk('src', BOOT_PROMPT_SOURCE_ROLE);
    const plain = await mk('plain', null, 'Hi {{greeting}} [{{> inc}}]', 'info');
    const noTemplate = await mk('flat', BOOT_PROMPT_SOURCE_ROLE, 'no template here');
    const empty = await mk('empty', BOOT_PROMPT_SOURCE_ROLE, null);
    const literal = await mk('literal', null, TEMPLATE, 'record');
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    await expect(resolveNodeContent(as(), src)).rejects.toMatchObject({ name: 'NeedsUnfilledError' });
    await expect(resolveNodeContent(as(), plain)).rejects.toMatchObject({ name: 'NeedsUnfilledError' });
    // The early returns come before the read asks.
    expect(await resolveNodeContent(as(), src, { raw: true })).toBe(TEMPLATE);
    expect(await resolveNodeContent(as(), noTemplate)).toBe('no template here');
    expect(await resolveNodeContent(as(), empty)).toBeNull();
    expect(await resolveNodeContent(as(), literal)).toBe(TEMPLATE);
    // An `includes` read is answered before the register is asked, for any node.
    expect(await resolveNodeContent(as(), src, { mode: 'includes' })).toBe('Hi {{greeting}} [INCLUDED {{greeting}}]');
    expect(await resolveNodeContent(as(), plain, { mode: 'includes' })).toBe('Hi {{greeting}} [INCLUDED {{greeting}}]');
  });
});

describe('a restore of a revision captured in an older spelling writes today\'s kind, as before', () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  /** A node whose one revision holds `captured` as its kind, as a revision written before the rename does. */
  async function capturedAs(loc: string, captured: { nodeType: string; role: string | null }) {
    const node = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc, content: 'first text' } });
    await M.updateNode(null, { input: { ref: node.id, content: 'second text' } }, as());
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: node.id } });
    await db.nodeRevision.update({ where: { id: rev.id }, data: captured });
    return { node, rev };
  }
  const kindOf = async (id: string) => {
    const row = await db.node.findUniqueOrThrow({ where: { id }, select: { nodeType: true, role: true, content: true } });
    return { nodeType: row.nodeType, role: row.role, content: row.content };
  };

  // `definitionNodeRolesMigration5453.test.ts` restores the bare `boot-prompt` source; these are the other shapes.
  // The database stores type `system` for every source and rule role, legacy or today's (boot-prompt-part-type-invariants.sql),
  // so at the door the role is what tells the two spellings apart.
  it('restoreNodeRevision: a legacy rule and a legacy dotted role come back in today\'s spelling; any other role as captured', async () => {
    for (const [i, [captured, want]] of ([
      [{ nodeType: 'info', role: 'boot-prompt-rule.house' }, { nodeType: 'system', role: 'prompt.boot.rule.house' }],
      [{ nodeType: 'reference', role: 'boot-prompt.worker' }, { nodeType: 'system', role: 'prompt.boot.worker' }],
      [{ nodeType: 'info', role: 'boot-prompt.rule.dot' }, { nodeType: 'system', role: 'prompt.boot.rule.dot' }],
      [{ nodeType: 'info', role: 'notes' }, { nodeType: 'info', role: 'notes' }],
      [{ nodeType: 'reference', role: 'prompt.other' }, { nodeType: 'reference', role: 'prompt.other' }],
    ] as const).entries()) {
      const { node, rev } = await capturedAs(`legacy${i}`, captured);
      await M.restoreNodeRevision(null, { nodeRevRef: rev.id }, as());
      expect([captured, await kindOf(node.id)]).toEqual([captured, { ...want, content: 'first text' }]);
    }
  });

  it('the restore asks the register: a composition with no family writes the capture as it is', async () => {
    const { node, rev } = await capturedAs('asis', { nodeType: 'info', role: 'boot-prompt-rule.house' });
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    coreNeeds.provide('ownedNodeFamilies', 'memory-only', () => []);
    await M.restoreNodeRevision(null, { nodeRevRef: rev.id }, as());
    expect(await kindOf(node.id)).toEqual({ nodeType: 'system', role: 'boot-prompt-rule.house', content: 'first text' });
  });

  it('with the slot empty the restore refuses, and writes nothing', async () => {
    const { node, rev } = await capturedAs('empty', { nodeType: 'info', role: 'boot-prompt-rule.house' });
    const before = await kindOf(node.id);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    await expect(M.restoreNodeRevision(null, { nodeRevRef: rev.id }, as())).rejects.toMatchObject({ name: 'NeedsUnfilledError' });
    restore(); restore = null;
    expect(await kindOf(node.id)).toEqual(before);
  });
});

describe('a generic seq write on a chat message: each door names its own operation, and the doors ask the register', () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  const message = (loc: string, seq: number | null) =>
    db.node.create({ data: { id: generateId(), memoryId: memory.id, loc, name: loc, nodeType: 'chat-message', seq, content: `c ${loc}` } });
  const seqRefusal = (op: 'create' | 'update' | 'restore') => {
    const e = new LegacyMessageSeqError(op);
    return { message: e.message, extensions: e.extensions };
  };
  const seenOf = async (p: Promise<unknown>) => {
    const e = await refusalOf(p);
    return { message: e.message, extensions: e.extensions };
  };
  /** A message at seq 2 whose one revision holds seq 2, then moved to seq 40 behind the doors' back. */
  async function messageWithOlderSeq(loc: string) {
    const node = await message(loc, 2);
    await M.updateNode(null, { input: { ref: node.id, content: 'second text' } }, as());
    await db.node.update({ where: { id: node.id }, data: { seq: 40 } });
    const rev = await db.nodeRevision.findFirstOrThrow({ where: { nodeId: node.id } });
    expect(rev.seq).toBe(2);
    return { node, rev };
  }

  it('createNode, updateNode and restoreNodeRevision refuse with the message family\'s refusal and their own operation', async () => {
    await message('chats:old:messages', null);
    expect(await seenOf(M.createNode(null, { input: { memoryRef: memory.id, loc: 'chats:old:messages:new', name: 'x', nodeType: 'chat-message', seq: 7 } }, as())))
      .toEqual(seqRefusal('create'));
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'chats:old:messages:new' } })).toBe(0);

    const one = await message('chats:old:messages:001', 1);
    expect(await seenOf(M.updateNode(null, { input: { ref: one.id, seq: 99 } }, as()))).toEqual(seqRefusal('update'));
    expect((await db.node.findUniqueOrThrow({ where: { id: one.id } })).seq).toBe(1);

    const { node, rev } = await messageWithOlderSeq('chats:old:messages:002');
    expect(await seenOf(M.restoreNodeRevision(null, { nodeRevRef: rev.id }, as()))).toEqual(seqRefusal('restore'));
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).seq).toBe(40);
  });

  it('the doors ask the register: a composition with no family writes the seq', async () => {
    const one = await message('chats:old:messages:001', 1);
    const { node, rev } = await messageWithOlderSeq('chats:old:messages:002');
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    coreNeeds.provide('ownedNodeFamilies', 'memory-only', () => []);
    const made = await M.createNode(null, { input: { memoryRef: memory.id, loc: 'chats:old:messages:new', name: 'x', nodeType: 'chat-message', seq: 7 } }, as());
    expect([made.nodeType, made.seq]).toEqual(['chat-message', 7]);
    await M.updateNode(null, { input: { ref: one.id, seq: 99 } }, as());
    expect((await db.node.findUniqueOrThrow({ where: { id: one.id } })).seq).toBe(99);
    await M.restoreNodeRevision(null, { nodeRevRef: rev.id }, as());
    expect((await db.node.findUniqueOrThrow({ where: { id: node.id } })).seq).toBe(2);
  });

  it('with the slot empty the doors refuse, and write nothing', async () => {
    const one = await message('chats:old:messages:001', 1);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    await expect(M.createNode(null, { input: { memoryRef: memory.id, loc: 'chats:old:messages:new', name: 'x', nodeType: 'chat-message', seq: 7 } }, as()))
      .rejects.toMatchObject({ name: 'NeedsUnfilledError' });
    await expect(M.updateNode(null, { input: { ref: one.id, seq: 99 } }, as())).rejects.toMatchObject({ name: 'NeedsUnfilledError' });
    restore(); restore = null;
    expect(await db.node.count({ where: { memoryId: memory.id, loc: 'chats:old:messages:new' } })).toBe(0);
    expect((await db.node.findUniqueOrThrow({ where: { id: one.id } })).seq).toBe(1);
  });
});

describe('a merge asks the register which data keys a fold onto a chat root leaves out', () => {
  let restore: (() => void) | null = null;
  afterEach(() => { restore?.(); restore = null; });

  async function collidingChatRoots() {
    const other = await resolvers.Mutation.createMemory(null, { orgRef: orgId, name: 'merge-source' }, as());
    await db.node.create({ data: { id: generateId(), memoryId: other.id, loc: 'chats:alpha', name: 'a', nodeType: 'record', data: { stageName: 'src-stage', note: 'from-source' } } });
    const survivor = await db.node.create({ data: { id: generateId(), memoryId: memory.id, loc: 'chats:alpha', name: 'a', nodeType: 'record', data: { title: 'Target' } } });
    return { other, survivor };
  }
  const merge = (sourceId: string) => M.mergeMemories(null, { input: { source: sourceId, target: memory.id, include: ['DATA'] } }, as());

  it('with the composition the engine key stays behind', async () => {
    const { other, survivor } = await collidingChatRoots();
    await merge(other.id);
    expect((await db.node.findUniqueOrThrow({ where: { id: survivor.id } })).data).toEqual({ title: 'Target', note: 'from-source' });
  });

  it('a composition with no family folds the engine key like any other', async () => {
    const { other, survivor } = await collidingChatRoots();
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    coreNeeds.provide('ownedNodeFamilies', 'memory-only', () => []);
    await merge(other.id);
    expect((await db.node.findUniqueOrThrow({ where: { id: survivor.id } })).data).toEqual({ title: 'Target', note: 'from-source', stageName: 'src-stage' });
  });

  it('with the slot empty the merge refuses, and folds nothing', async () => {
    const { other, survivor } = await collidingChatRoots();
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    await expect(merge(other.id)).rejects.toMatchObject({ name: 'NeedsUnfilledError' });
    restore(); restore = null;
    expect((await db.node.findUniqueOrThrow({ where: { id: survivor.id } })).data).toEqual({ title: 'Target' });
  });
});
