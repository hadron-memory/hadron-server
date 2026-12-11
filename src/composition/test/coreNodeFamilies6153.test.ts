/**
 * #6153: the node families a module above `core` owns (`src/modules/core/needs.ts`, slot `ownedNodeFamilies`), with
 * the filler a server has (`src/composition/hooks.ts`), with none, and with one that answers no family.
 *
 * Holds what the slot's contract states and `core`'s generic node doors rest on:
 * - `platform` fills it with the boot-prompt family, the question family, the message family and then the chat-root
 *   family, and each claim is answered by the very function the door called by name before the slot existed (the
 *   chat-root family's by the merge's own test, moved into `platform` unchanged), so no refusal changed;
 * - the question refusal names each operation in the words the doors passed before;
 * - the slot is required: with nothing filling it the server does not start and every function a door calls throws,
 *   so an absent module is never an absent check;
 * - a composition with no module above `core` says so with a filler that answers no family, and only then do the
 *   doors admit;
 * - the families are asked in the order the filler lists them, and one module answers.
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import {
  assertRequiredNeedsFilled, NeedsSlotTakenError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';
import { coreNeeds, type KeptRecordOp, type OwnedNodeFamily } from '../../modules/core/needs.js';
import {
  asStoredByFamily, assertGenericNodeWriteAllowed, assertGenericSeqWriteAllowed, broughtForwardByFamily, dataKeysNotFoldedOnto, assertNoKeptRecords, assertNoKeptRecordsAmong,
  assertNoMergeOntoOwnerWrittenNodes, assertNoOwnerWrittenNodes, assertNotOwnedFamilyAtInternalCreate,
  assertNotPlacedAtReservedLoc, isKeptRecordRole, isOwnerWrittenNode, isReadWithVariablesAsWritten, keptRecordWhere,
  notKeptRecordWhere, notOwnerWrittenWhere, ownerIsWritingNode,
} from '../../modules/core/lib/ownedNodeFamilies.js';
import * as bootPrompt from '../../modules/platform/lib/bootPrompt.js';
import * as questions from '../../modules/platform/lib/questions/index.js';
import * as messageSeq from '../../modules/platform/lib/legacyMessageSeq.js';
import * as chatRootEngine from '../../modules/platform/lib/chatRootEngineState.js';
import {
  bootPromptNodeFamily, chatRootNodeFamily, messageNodeFamily, platformNodeFamilies, questionNodeFamily,
} from '../../modules/platform/lib/ownedNodeFamilies.js';
import { provideCoreNeeds } from '../hooks.js';

const tag = `families6153-${generateId().slice(-8).toLowerCase()}`;
let restore: (() => void) | null = null;
let n = 0;

/** A memory with a question log at `questions`, a question under it, a compiled boot prompt and an ordinary node. */
async function memory(): Promise<{ id: string; log: string; question: string; compiled: string; plain: string }> {
  const org = await db.organization.create({ data: { name: `${tag}-${++n}`, urn: `${tag}-${n}.example` } });
  const id = generateId();
  await db.memory.create({ data: { id, organizationId: org.id, name: 'm', urn: `${org.urn}:m`, class: 'knowledge' } });
  const node = async (loc: string, role: string | null, nodeType = 'info') =>
    (await db.node.create({ data: { id: generateId(), memoryId: id, loc, name: loc, role, nodeType } })).id;
  const log = await node('questions', 'question.log');
  const question = await node('questions:AB', 'question');
  const compiled = await bootPrompt.withCompileWrite(() => node('boot:compiled', bootPrompt.BOOT_PROMPT_COMPILED_ROLE, 'system'));
  const plain = await node('plain', null);
  return { id, log, question, compiled, plain };
}

/** What a caller sees of a refusal: its text and everything in its extensions. */
const seen = (e: unknown) => ({ message: (e as Error).message, extensions: (e as { extensions?: unknown }).extensions });
const thrownBy = (run: () => unknown) => { try { run(); } catch (e) { return seen(e); } throw new Error('not refused'); };
const rejectedBy = async (run: () => Promise<unknown>) => { try { await run(); } catch (e) { return seen(e); } throw new Error('not refused'); };

/** Every function a door calls, once each, with arguments an empty or a refusing register must not get past. */
const everyAsk = (memoryId = 'none'): Array<[string, () => unknown]> => [
  ['assertGenericNodeWriteAllowed', () => assertGenericNodeWriteAllowed({ role: null }, {}, 'update')],
  ['assertNoOwnerWrittenNodes', () => assertNoOwnerWrittenNodes(db, ['none'], 'delete')],
  ['assertNoMergeOntoOwnerWrittenNodes', () => assertNoMergeOntoOwnerWrittenNodes(db, memoryId, memoryId)],
  ['isOwnerWrittenNode', () => isOwnerWrittenNode({ role: null })],
  ['ownerIsWritingNode', () => ownerIsWritingNode()],
  ['notOwnerWrittenWhere', () => notOwnerWrittenWhere()],
  ['isKeptRecordRole', () => isKeptRecordRole(null)],
  ['assertNoKeptRecords', () => assertNoKeptRecords([{ role: null, loc: 'plain' }], 'move')],
  ['assertNoKeptRecordsAmong', () => assertNoKeptRecordsAmong(db, ['none'], 'delete')],
  ['assertNotPlacedAtReservedLoc', () => assertNotPlacedAtReservedLoc(db, memoryId, 'a:b', 'create')],
  ['notKeptRecordWhere', () => notKeptRecordWhere()],
  ['keptRecordWhere', () => keptRecordWhere()],
  ['asStoredByFamily', () => asStoredByFamily({ nodeType: 'info' }, null)],
  ['assertNotOwnedFamilyAtInternalCreate', () => assertNotOwnedFamilyAtInternalCreate({ role: null })],
  ['isReadWithVariablesAsWritten', () => isReadWithVariablesAsWritten(null)],
  ['broughtForwardByFamily', () => broughtForwardByFamily({ nodeType: 'info', role: null })],
  ['assertGenericSeqWriteAllowed', () => assertGenericSeqWriteAllowed({ nodeType: 'info', seq: null }, undefined, 3, 'update')],
  ['dataKeysNotFoldedOnto', () => dataKeysNotFoldedOnto({ nodeType: 'info', loc: 'plain' })],
];
/** How an ask ended: the class of what it threw or rejected with, or `answered`. */
const outcomeOf = async (ask: () => unknown): Promise<string> => {
  try { await ask(); return 'answered'; } catch (e) { return (e as Error).name; }
};

afterEach(() => { restore?.(); restore = null; });
afterAll(async () => {
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.organization.deleteMany({ where: { name: { startsWith: tag } } });
});

describe('who fills what `core` asks', () => {
  it('the composition names `platform`, which answers the boot-prompt, question, message and chat-root families, in that order', () => {
    expect(coreNeeds.providers().ownedNodeFamilies).toEqual(['platform']);
    expect(coreNeeds.use('ownedNodeFamilies')()).toBe(platformNodeFamilies);
    expect(platformNodeFamilies).toEqual([bootPromptNodeFamily, questionNodeFamily, messageNodeFamily, chatRootNodeFamily]);
    expect(platformNodeFamilies.map((family) => family.name)).toEqual(['prompt.boot', 'question', 'message', 'chat.root']);
  });

  it('fills the slot again after it was emptied', () => {
    restore = coreNeeds.clearForTests();
    expect(coreNeeds.providers().ownedNodeFamilies).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.use('ownedNodeFamilies')()).toBe(platformNodeFamilies);
  });

  it('each family makes the claims it made at the doors before, and no other', () => {
    expect(Object.keys(bootPromptNodeFamily).sort()).toEqual(['asStored', 'broughtForward', 'name', 'ownerWritten', 'readsWithVariablesAsWritten', 'refuseInternalCreate']);
    expect(Object.keys(questionNodeFamily).sort()).toEqual(['keptRecords', 'name']);
    expect(Object.keys(messageNodeFamily).sort()).toEqual(['name', 'orderedBySeq']);
    expect(Object.keys(chatRootNodeFamily).sort()).toEqual(['dataNotFoldedOnto', 'name']);
  });

  it('every claim is answered by the function the door called by name before the slot existed', () => {
    expect(bootPromptNodeFamily.ownerWritten).toEqual({
      is: bootPrompt.isCompiledBootPrompt,
      refuseWrite: bootPrompt.assertBootPromptWriteAllowed,
      refuseAmong: bootPrompt.assertNoBootPromptRows,
      refuseMergeOnto: bootPrompt.assertNoBootPromptMergeCollisions,
      outside: bootPrompt.NOT_COMPILED_BOOT_PROMPT_WHERE,
      ownerIsWriting: bootPrompt.inCompileScope,
    });
    expect(bootPromptNodeFamily.asStored).toBe(bootPrompt.withBootPromptPartType);
    // The read claim covers the whole family (sources and rules too), so it is the family test, not `ownerWritten.is`.
    expect(bootPromptNodeFamily.readsWithVariablesAsWritten).toBe(bootPrompt.isBootPromptRole);
    expect(bootPromptNodeFamily.broughtForward).toBe(bootPrompt.modernBootPromptKind);
    expect(questionNodeFamily.keptRecords?.is).toBe(questions.isQuestionFamilyRole);
    expect(questionNodeFamily.keptRecords?.where).toBe(questions.QUESTION_FAMILY_WHERE);
    expect(questionNodeFamily.keptRecords?.outside).toBe(questions.NOT_QUESTION_FAMILY_WHERE);
    expect(messageNodeFamily.orderedBySeq).toEqual({ refuseSeqWrite: messageSeq.assertNoGenericMessageSeqWrite });
    expect(chatRootNodeFamily.dataNotFoldedOnto).toBe(chatRootEngine.engineKeysNotFoldedOnto);
  });
});

describe('the question refusal keeps the words the doors passed', () => {
  // The texts as the doors wrote them before `core` stopped naming the family (`resolvers.mutation.node.ts`,
  // `nodeSubtreeMove.ts`, `extractParentNode.ts` at `main` 35520e4242). A changed word here is a changed refusal.
  const WORDS: Record<KeptRecordOp, string> = {
    create: 'Creating this node',
    move: 'Moving this node',
    delete: 'Deleting this node',
    merge: 'Merging these nodes',
    extract: 'Extracting this subtree',
    'extract-and-move': 'Extracting and moving this subtree',
    'edit-history': "Editing a question's history",
    'delete-revision': "Deleting a question's revision",
    'clear-history': "Clearing a question's history",
  };
  const OPS = Object.keys(WORDS) as KeptRecordOp[];

  it.each(OPS)('%s: the refusal for records the caller has read', (op) => {
    const direct = seen(questions.questionContainedError(WORDS[op], ['questions:AB', 'questions']));
    expect(direct.message.startsWith(`${WORDS[op]} is refused: `)).toBe(true);
    expect(seen(questionNodeFamily.keptRecords!.refusal(op, ['questions:AB', 'questions']))).toEqual(direct);
    expect(thrownBy(() => assertNoKeptRecords([{ role: 'question', loc: 'questions:AB' }, { role: null, loc: 'plain' }, { role: 'question.log', loc: 'questions' }], op))).toEqual(direct);
  });

  it.each(OPS)('%s: the refusal for records named by id, and for an address under a log', async (op) => {
    const m = await memory();
    const among = await rejectedBy(() => questions.refuseQuestionFamily(db, [m.plain, m.question], WORDS[op]));
    expect(among.message.startsWith(`${WORDS[op]} is refused: `)).toBe(true);
    expect(await rejectedBy(() => assertNoKeptRecordsAmong(db, [m.plain, m.question], op))).toEqual(among);
    const under = await rejectedBy(() => questions.refuseUnderQuestionLog(db, m.id, 'questions:ZZ', WORDS[op]));
    expect(under.message.startsWith(`${WORDS[op]} is refused: "questions:ZZ" is directly under a question log`)).toBe(true);
    expect(await rejectedBy(() => assertNotPlacedAtReservedLoc(db, m.id, 'questions:ZZ', op))).toEqual(under);
  });
});

describe('with the composition: what the doors ask, answered as before', () => {
  it('a node only its owner writes: the compiled boot prompt, and nothing of the question family', async () => {
    const m = await memory();
    const compiled = { role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE };
    for (const op of ['create', 'update', 'delete', 'move', 'merge', 'restore'] as const) {
      const direct = thrownBy(() => bootPrompt.assertBootPromptWriteAllowed(compiled, {}, op));
      expect((direct.extensions as { code: string; op: string }).code).toBe('BOOT_PROMPT_COMPILED_WRITE');
      expect((direct.extensions as { op: string }).op).toBe(op);
      expect(thrownBy(() => assertGenericNodeWriteAllowed(compiled, {}, op))).toEqual(direct);
    }
    // A write that would produce one, and one that would strip the mark.
    expect(thrownBy(() => assertGenericNodeWriteAllowed(null, { role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE }, 'create')).extensions).toMatchObject({ refusal: 'produces' });
    expect(thrownBy(() => assertGenericNodeWriteAllowed(compiled, { role: null }, 'update')).extensions).toMatchObject({ refusal: 'removes' });
    expect(() => assertGenericNodeWriteAllowed({ role: 'question' }, {}, 'move')).not.toThrow();
    expect(() => assertGenericNodeWriteAllowed({ role: bootPrompt.BOOT_PROMPT_SOURCE_ROLE }, {}, 'update')).not.toThrow();

    expect(await rejectedBy(() => assertNoOwnerWrittenNodes(db, [m.plain, m.compiled], 'delete')))
      .toEqual(await rejectedBy(() => bootPrompt.assertNoBootPromptRows(db, [m.plain, m.compiled], 'delete')));
    await expect(assertNoOwnerWrittenNodes(db, [m.plain, m.question, m.log], 'delete')).resolves.toBeUndefined();

    expect(isOwnerWrittenNode(compiled)).toBe(true);
    for (const role of [null, 'question', 'question.log', bootPrompt.BOOT_PROMPT_SOURCE_ROLE, bootPrompt.BOOT_PROMPT_RULE_ROLE]) expect(isOwnerWrittenNode({ role })).toBe(false);
    expect(notOwnerWrittenWhere()).toEqual([bootPrompt.NOT_COMPILED_BOOT_PROMPT_WHERE]);
  });

  it("the owner's own write: the guards stand down inside a compile, and only there is the owner writing", async () => {
    const m = await memory();
    expect(ownerIsWritingNode()).toBe(false);
    await bootPrompt.withCompileWrite(async () => {
      expect(ownerIsWritingNode()).toBe(true);
      expect(() => assertGenericNodeWriteAllowed({ role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE }, {}, 'update')).not.toThrow();
      await expect(assertNoOwnerWrittenNodes(db, [m.compiled], 'delete')).resolves.toBeUndefined();
    });
    expect(ownerIsWritingNode()).toBe(false);
  });

  it('a merge of two memories is refused when a source node would fold onto a compiled prompt of the target', async () => {
    const [source, target] = [await memory(), await memory()];
    await db.node.delete({ where: { id: source.compiled } });
    await db.node.create({ data: { id: generateId(), memoryId: source.id, loc: 'boot:compiled', name: 'squatter' } });
    const direct = await rejectedBy(() => bootPrompt.assertNoBootPromptMergeCollisions(db, source.id, target.id));
    expect((direct.extensions as { code: string }).code).toBe('BOOT_PROMPT_COMPILED_WRITE');
    expect(await rejectedBy(() => assertNoMergeOntoOwnerWrittenNodes(db, source.id, target.id))).toEqual(direct);
    await expect(assertNoMergeOntoOwnerWrittenNodes(db, target.id, source.id)).resolves.toBeUndefined();
  });

  it('a kept record: a question and a question log, and nothing of the boot-prompt family', async () => {
    const m = await memory();
    for (const role of ['question', 'question.log']) expect(isKeptRecordRole(role)).toBe(true);
    for (const role of [null, undefined, 'questionnaire', bootPrompt.BOOT_PROMPT_COMPILED_ROLE, bootPrompt.BOOT_PROMPT_SOURCE_ROLE]) expect(isKeptRecordRole(role)).toBe(false);
    expect(() => assertNoKeptRecords([{ role: null, loc: 'plain' }, { role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE, loc: 'boot:compiled' }], 'move')).not.toThrow();
    await expect(assertNoKeptRecordsAmong(db, [m.plain, m.compiled], 'delete')).resolves.toBeUndefined();
    await expect(assertNotPlacedAtReservedLoc(db, m.id, 'questions:AB:note', 'create')).resolves.toBeUndefined();
    await expect(assertNotPlacedAtReservedLoc(db, m.id, 'plain:child', 'create')).resolves.toBeUndefined();
    expect(notKeptRecordWhere()).toEqual([questions.NOT_QUESTION_FAMILY_WHERE]);
    expect(keptRecordWhere()).toEqual([questions.QUESTION_FAMILY_WHERE]);
  });

  it('the copy filters select what the constants selected: every node but the records, every node but the compiled prompt', async () => {
    const m = await memory();
    const locs = async (where: object) => (await db.node.findMany({ where: { memoryId: m.id, ...where }, select: { loc: true }, orderBy: { loc: 'asc' } })).map((row) => row.loc);
    expect(await locs({ AND: [...notKeptRecordWhere(), ...notOwnerWrittenWhere()] })).toEqual(['plain']);
    expect(await locs({ AND: notOwnerWrittenWhere() })).toEqual(['plain', 'questions', 'questions:AB']);
    expect(await locs({ AND: notKeptRecordWhere() })).toEqual(['boot:compiled', 'plain']);
    // The anonymous-memory sweep leaves a memory that holds a record: `none` of the record filter.
    const sweepable = async () => db.memory.count({ where: { id: m.id, AND: keptRecordWhere().map((record) => ({ nodes: { none: record } })) } });
    expect(await sweepable()).toBe(0);
    await db.node.deleteMany({ where: { id: { in: [m.question, m.log] } } });
    expect(await sweepable()).toBe(1);
  });

  it('the stored form: a boot-prompt source or rule is compared as type `system`, every other row as supplied', () => {
    expect(asStoredByFamily({ nodeType: 'info' }, bootPrompt.BOOT_PROMPT_SOURCE_ROLE)).toEqual({ nodeType: 'system' });
    expect(asStoredByFamily({ content: 'x' }, bootPrompt.BOOT_PROMPT_RULE_ROLE)).toEqual({ content: 'x', nodeType: 'system' });
    const plain = { nodeType: 'info', role: 'task' };
    expect(asStoredByFamily(plain, null)).toBe(plain);
    expect(asStoredByFamily(plain, 'question')).toBe(plain);
  });

  it('a read with the variables as written: every role of the boot-prompt family, as `isBootPromptRole` answers, and no other', () => {
    const family = [
      bootPrompt.BOOT_PROMPT_ROLE, bootPrompt.BOOT_PROMPT_SOURCE_ROLE, bootPrompt.BOOT_PROMPT_RULE_ROLE, bootPrompt.BOOT_PROMPT_COMPILED_ROLE,
      `${bootPrompt.BOOT_PROMPT_ROLE}.coordinator`, bootPrompt.LEGACY_BOOT_PROMPT_ROLE, `${bootPrompt.LEGACY_BOOT_PROMPT_ROLE}.coordinator`,
      bootPrompt.LEGACY_BOOT_PROMPT_RULE_ROLE, `${bootPrompt.LEGACY_BOOT_PROMPT_RULE_ROLE}.x`,
    ];
    const others = [null, undefined, '', 'task', 'question', 'question.log', 'prompt', 'prompt.other', 'prompt.bootx', 'boot-promptly', 'boot-prompt-rules', 'Prompt.Boot'];
    for (const role of [...family, ...others]) {
      expect([role, isReadWithVariablesAsWritten(role)]).toEqual([role, bootPrompt.isBootPromptRole(role)]);
    }
    for (const role of family) expect([role, isReadWithVariablesAsWritten(role)]).toEqual([role, true]);
    for (const role of others) expect([role, isReadWithVariablesAsWritten(role)]).toEqual([role, false]);
    expect(questionNodeFamily.readsWithVariablesAsWritten).toBeUndefined();
  });

  it('a restored capture: brought forward as `modernBootPromptKind` brings it, and a capture already in today\'s spelling comes back as it is', () => {
    const captures: Array<{ nodeType?: string | null; role?: string | null }> = [
      { nodeType: bootPrompt.RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE, role: null },
      { nodeType: bootPrompt.RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE, role: 'boot-prompt' },
      { nodeType: 'info', role: 'boot-prompt' }, { nodeType: 'info', role: 'boot-prompt.source' },
      { nodeType: 'info', role: 'boot-prompt.compiled' }, { nodeType: 'reference', role: 'boot-prompt.compiled' },
      { nodeType: 'info', role: 'boot-prompt-rule' }, { nodeType: 'info', role: 'boot-prompt-rule.house' },
      { nodeType: 'reference', role: 'boot-prompt.worker' }, { nodeType: 'info', role: 'boot-prompt.rule.dot' },
      { nodeType: null, role: 'boot-prompt' }, { role: 'boot-prompt.worker' },
      { nodeType: 'system', role: bootPrompt.BOOT_PROMPT_SOURCE_ROLE }, { nodeType: 'system', role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE },
      { nodeType: 'info', role: 'notes' }, { nodeType: 'info', role: null }, { nodeType: 'info', role: 'role-task' },
      { nodeType: 'info', role: 'question' }, { nodeType: 'info', role: 'boot-promptly' }, { nodeType: 'info', role: 'boot-prompt-rules' },
    ];
    for (const captured of captures) {
      expect([captured, broughtForwardByFamily(captured)]).toEqual([captured, bootPrompt.modernBootPromptKind(captured)]);
    }
    // The ones the rename touched change; the rest come back as the very object passed.
    expect(broughtForwardByFamily({ nodeType: 'info', role: 'boot-prompt-rule.house' })).toEqual({ nodeType: 'system', role: 'prompt.boot.rule.house' });
    expect(broughtForwardByFamily({ nodeType: bootPrompt.RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE, role: null }))
      .toEqual({ nodeType: 'system', role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE });
    for (const captured of [{ nodeType: 'info', role: 'notes' }, { nodeType: 'system', role: bootPrompt.BOOT_PROMPT_RULE_ROLE }, { nodeType: 'info', role: 'question' }]) {
      expect(broughtForwardByFamily(captured)).toBe(captured);
    }
    expect(questionNodeFamily.broughtForward).toBeUndefined();
  });

  it("core's internal create writes no node of the boot-prompt family, and any other node", () => {
    const refusal = seen(bootPrompt.bootPromptCompiledWriteError('create', 'produces'));
    for (const node of [
      { role: bootPrompt.BOOT_PROMPT_SOURCE_ROLE }, { role: bootPrompt.BOOT_PROMPT_RULE_ROLE }, { role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE },
      { role: bootPrompt.LEGACY_BOOT_PROMPT_ROLE }, { role: null, nodeType: bootPrompt.RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE },
    ]) expect(thrownBy(() => assertNotOwnedFamilyAtInternalCreate(node))).toEqual(refusal);
    for (const node of [{}, { role: null }, { role: 'task', nodeType: 'info' }, { role: 'prompt.other' }, { role: 'question' }]) {
      expect(() => assertNotOwnedFamilyAtInternalCreate(node)).not.toThrow();
    }
  });

  it('a seq write: refused as `assertNoGenericMessageSeqWrite` refuses it, with the same text and operation, and admitted where it admits', () => {
    type Prior = { nodeType?: string | null; seq?: number | null } | null | undefined;
    const priors: Prior[] = [
      null, undefined, { nodeType: 'chat-message', seq: 1 }, { nodeType: 'record', seq: 3 }, { nodeType: 'record', seq: null },
      { nodeType: 'info', seq: 4 }, { nodeType: 'info', seq: null }, { nodeType: null, seq: 2 }, { seq: 5 },
    ];
    const nextTypes = [undefined, null, 'chat-message', 'record', 'info'];
    const seqs = [undefined, null, 1, 3, 9];
    let refused = 0;
    let admitted = 0;
    for (const op of ['create', 'update', 'restore'] as const) {
      for (const prior of priors) for (const nextType of nextTypes) for (const seq of seqs) {
        const outcome = (run: () => void) => { try { run(); return 'admitted'; } catch (e) { return seen(e); } };
        const direct = outcome(() => messageSeq.assertNoGenericMessageSeqWrite(prior, nextType, seq, op));
        expect([op, prior, nextType, seq, outcome(() => assertGenericSeqWriteAllowed(prior, nextType, seq, op))])
          .toEqual([op, prior, nextType, seq, direct]);
        if (direct === 'admitted') admitted++; else refused++;
      }
    }
    // Both answers occur, so the comparison above holds a refusal and an admission alike.
    expect([refused > 0, admitted > 0]).toEqual([true, true]);
    expect(thrownBy(() => assertGenericSeqWriteAllowed({ nodeType: 'chat-message', seq: 1 }, undefined, 2, 'restore')))
      .toEqual(seen(new messageSeq.LegacyMessageSeqError('restore')));
    expect([bootPromptNodeFamily.orderedBySeq, questionNodeFamily.orderedBySeq]).toEqual([undefined, undefined]);
  });

  it('a fold onto a chat root (a `record` at `chats:<name>`) leaves the source\'s engine keys out; a fold onto any other node leaves nothing out', () => {
    // The rule as `mergeMemories` wrote it before it asked the register: `tgt.nodeType === 'record' && /^chats:[^:]+$/`.
    const targets = [
      { nodeType: 'record', loc: 'chats:alpha' }, { nodeType: 'record', loc: 'chats:a-b_c.d' }, { nodeType: 'record', loc: 'chats:x' },
      { nodeType: 'info', loc: 'chats:alpha' }, { nodeType: 'chat', loc: 'chats:alpha' }, { nodeType: null, loc: 'chats:alpha' },
      { nodeType: 'record', loc: 'chats' }, { nodeType: 'record', loc: 'chats:' }, { nodeType: 'record', loc: 'chats:alpha:messages' },
      { nodeType: 'record', loc: 'notes:chats:alpha' }, { nodeType: 'record', loc: 'Chats:alpha' }, { nodeType: 'Record', loc: 'chats:alpha' },
    ];
    const before = (t: { nodeType: string | null; loc: string }) => (t.nodeType === 'record' && /^chats:[^:]+$/.test(t.loc) ? [...chatRootEngine.ENGINE_KEYS] : []);
    for (const target of targets) expect([target, dataKeysNotFoldedOnto(target)]).toEqual([target, before(target)]);
    expect(dataKeysNotFoldedOnto({ nodeType: 'record', loc: 'chats:alpha' })).toEqual([
      'conversationName', 'stageName', 'completedConversations', 'routeHistory', 'goalStack', 'lastOffTrackReason', 'lastOffTrackAt',
    ]);
    expect([bootPromptNodeFamily, questionNodeFamily, messageNodeFamily].map((family) => family.dataNotFoldedOnto)).toEqual([undefined, undefined, undefined]);
  });
});

describe('with nothing filling the slot', () => {
  // The slot is required: an absent module must not mean an absent check. A composition that has not said which
  // families exist writes no node through a door that asks.
  it('does not start: the start check names the slot', () => {
    restore = coreNeeds.clearForTests();
    expect(unfilledRequiredNeeds()).toContain('core.ownedNodeFamilies');
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it('every function a door calls refuses; none admits, answers "no" or answers an empty filter', async () => {
    const m = await memory();
    restore = coreNeeds.clearForTests();
    for (const [name, ask] of everyAsk(m.id)) expect([name, await outcomeOf(ask)]).toEqual([name, 'NeedsUnfilledError']);
  });
});

describe('a process that did not load the composition', () => {
  it('is refused by every function a door calls, under the slot\'s own name', async () => {
    const m = await memory();
    const asks = everyAsk(m.id);
    restore = uncomposeNeedsForTests();
    for (const [name, ask] of asks) expect([name, await outcomeOf(ask)]).toEqual([name, 'NeedsNotComposedError']);
    expect(() => coreNeeds.use('ownedNodeFamilies')).toThrow(expect.objectContaining({ name: 'NeedsNotComposedError', slot: 'core.ownedNodeFamilies' }));
  });
});

describe('a composition with no module above `core`', () => {
  it('says so with a filler that answers no family, and then every door admits', async () => {
    const m = await memory();
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('ownedNodeFamilies', 'memory-only', () => []);
    for (const [name, ask] of everyAsk(m.id)) expect([name, await outcomeOf(ask)]).toEqual([name, 'answered']);
    expect(() => assertGenericNodeWriteAllowed({ role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE }, {}, 'update')).not.toThrow();
    expect(() => assertNoKeptRecords([{ role: 'question', loc: 'questions:AB' }], 'delete')).not.toThrow();
    await expect(assertNoOwnerWrittenNodes(db, [m.compiled], 'delete')).resolves.toBeUndefined();
    await expect(assertNoKeptRecordsAmong(db, [m.question], 'delete')).resolves.toBeUndefined();
    await expect(assertNotPlacedAtReservedLoc(db, m.id, 'questions:ZZ', 'create')).resolves.toBeUndefined();
    expect([isOwnerWrittenNode({ role: bootPrompt.BOOT_PROMPT_COMPILED_ROLE }), isKeptRecordRole('question'), ownerIsWritingNode()]).toEqual([false, false, false]);
    expect([isReadWithVariablesAsWritten(bootPrompt.BOOT_PROMPT_SOURCE_ROLE), isReadWithVariablesAsWritten(bootPrompt.BOOT_PROMPT_COMPILED_ROLE)]).toEqual([false, false]);
    expect([notOwnerWrittenWhere(), notKeptRecordWhere(), keptRecordWhere()]).toEqual([[], [], []]);
    const supplied = { nodeType: 'info' };
    expect(asStoredByFamily(supplied, bootPrompt.BOOT_PROMPT_SOURCE_ROLE)).toBe(supplied);
    const legacy = { nodeType: 'info', role: 'boot-prompt-rule.house' };
    expect(broughtForwardByFamily(legacy)).toBe(legacy);
    expect(() => assertGenericSeqWriteAllowed({ nodeType: 'chat-message', seq: 1 }, undefined, 2, 'update')).not.toThrow();
    expect(dataKeysNotFoldedOnto({ nodeType: 'record', loc: 'chats:alpha' })).toEqual([]);
    // An empty list under `AND` filters nothing: a copy then takes every node.
    expect(await db.node.count({ where: { memoryId: m.id, AND: [...notKeptRecordWhere(), ...notOwnerWrittenWhere()] } })).toBe(4);
  });
});

describe('the filler', () => {
  const refusing = (name: string): OwnedNodeFamily => ({
    name,
    ownerWritten: {
      is: () => true,
      refuseWrite: () => { throw new Error(`${name} write`); },
      refuseAmong: async () => { throw new Error(`${name} among`); },
      refuseMergeOnto: async () => { throw new Error(`${name} merge`); },
      outside: { role: { not: name } },
      ownerIsWriting: () => false,
    },
    keptRecords: {
      is: (role) => role === name,
      refusal: (op, locs) => new Error(`${name} ${op} ${locs.join(',')}`),
      refuseAmong: async () => { throw new Error(`${name} kept among`); },
      refusePlacingAt: async () => { throw new Error(`${name} placing`); },
      where: { role: name },
      outside: { NOT: { role: name } },
    },
    asStored: (supplied) => ({ ...supplied, [name]: true }),
    refuseInternalCreate: () => { throw new Error(`${name} internal`); },
    readsWithVariablesAsWritten: (role) => role === name,
    broughtForward: (captured) => ({ ...captured, role: `${captured.role ?? ''}>${name}` }),
    orderedBySeq: { refuseSeqWrite: (_prior, _nextType, _seq, op) => { throw new Error(`${name} seq ${op}`); } },
    dataNotFoldedOnto: (target) => [`${name}:${target.nodeType}:${target.loc}`],
  });

  it('lists the families in the order they are asked: the first refusal is the one the caller sees', async () => {
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('ownedNodeFamilies', 'above', () => [{ name: 'claims-nothing' }, refusing('first'), refusing('second')]);
    expect(() => assertGenericNodeWriteAllowed({ role: null }, {}, 'update')).toThrow('first write');
    await expect(assertNoOwnerWrittenNodes(db, ['x'], 'delete')).rejects.toThrow('first among');
    await expect(assertNoMergeOntoOwnerWrittenNodes(db, 'a', 'b')).rejects.toThrow('first merge');
    await expect(assertNoKeptRecordsAmong(db, ['x'], 'delete')).rejects.toThrow('first kept among');
    await expect(assertNotPlacedAtReservedLoc(db, 'm', 'a:b', 'create')).rejects.toThrow('first placing');
    expect(() => assertNotOwnedFamilyAtInternalCreate({ role: null })).toThrow('first internal');
    expect(() => assertGenericSeqWriteAllowed(null, undefined, 1, 'create')).toThrow('first seq create');
    // Every family's keys are left out of a fold, in the order the families are asked.
    expect(dataKeysNotFoldedOnto({ nodeType: 'record', loc: 'x' })).toEqual(['first:record:x', 'second:record:x']);
    // The refusal names the records of the first family that has one among the rows, and only that family's.
    const rows = [{ role: 'second', loc: 's1' }, { role: 'first', loc: 'f1' }, { role: null, loc: 'plain' }, { role: 'first', loc: 'f2' }];
    expect(() => assertNoKeptRecords(rows, 'move')).toThrow('first move f1,f2');
    expect(() => assertNoKeptRecords([rows[0], rows[2]], 'merge')).toThrow('second merge s1');
    expect(() => assertNoKeptRecords([rows[2]], 'merge')).not.toThrow();
    // Every family's filter and stored form is applied, in order.
    expect(notOwnerWrittenWhere()).toEqual([{ role: { not: 'first' } }, { role: { not: 'second' } }]);
    expect(notKeptRecordWhere()).toEqual([{ NOT: { role: 'first' } }, { NOT: { role: 'second' } }]);
    expect(keptRecordWhere()).toEqual([{ role: 'first' }, { role: 'second' }]);
    expect(Object.keys(asStoredByFamily({ nodeType: 'info' }, null))).toEqual(['nodeType', 'first', 'second']);
    expect([isOwnerWrittenNode({ role: null }), isKeptRecordRole('second'), isKeptRecordRole('third')]).toEqual([true, true, false]);
    // A role is read with its variables as written when any family claims it (`first` and `second` each claim their own
    // name); a role no family claims (`third`, and `claims-nothing`, the name of the family that declares no such
    // function) is not.
    expect(['first', 'second', 'third', 'claims-nothing'].map(isReadWithVariablesAsWritten)).toEqual([true, true, false, false]);
    // Each family that brings a capture forward does so in turn, the next one reading what the one before wrote.
    expect(broughtForwardByFamily({ nodeType: 'info', role: 'old' })).toEqual({ nodeType: 'info', role: 'old>first>second' });
  });

  it('is one module: a second module that provides is refused, so load order never decides who answers', () => {
    expect(() => coreNeeds.provide('ownedNodeFamilies', 'another', () => [])).toThrow(NeedsSlotTakenError);
    expect(coreNeeds.providers().ownedNodeFamilies).toEqual(['platform']);
  });
});
