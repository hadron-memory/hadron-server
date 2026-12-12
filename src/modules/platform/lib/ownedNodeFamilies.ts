/**
 * The node families `platform` owns, as `core` asks about them (#6153; `core/needs.ts`, "Node families a module
 * above owns", has the contract). The composition fills `core`'s required slot `ownedNodeFamilies` with
 * {@link platformNodeFamilies} (`src/composition/hooks.ts`), and the test setup does the same
 * (`src/composition/test/registerHooks.ts`).
 *
 * Every function here is one that `core`'s doors called by name before the slot existed, unchanged; this file only
 * says, in `core`'s words, which of them answers which claim.
 *
 * | Family | Claim | What `core`'s doors do with it |
 * |---|---|---|
 * | `prompt.boot` (`lib/bootPrompt.ts`) | The COMPILED prompt is a node only its owner writes (guard A: only a compile writes one). | No generic write produces, changes or strips one; a clone and a merge leave it out; a bulk replace skips it. |
 * | | A source and a rule store the node type `system` whatever a write supplies. | A write that compares before it writes compares that type. |
 * | | `core`'s internal create writes no node of the family. | It refuses one. |
 * | | Every node of the family (source, rule or compiled; #2043, cor:dmo:150:08) is read with its variables as written. | A direct read resolves its includes and skips the render over data; the bind fills the variables. |
 * | | A node captured before the #5453 rename (the retired compiled type, `boot-prompt` roles) is brought forward to today's type and role. | A restore of a node revision writes today's kind, never the retired type or role. |
 * | `question` (`lib/questions/index.ts`) | A question and a question log are kept records. | No generic door deletes, moves or merges one, nor edits or prunes its history; a clone leaves it out; nothing else is placed directly under a log, whose child addresses are its question codes. |
 * | `message` (`lib/legacyMessageSeq.ts`) | A chat message's (`chat-message` or `record`) `seq` is the order of its conversation, assigned only by an allocator (#2987, ruling V13). | No generic create, update or restore sets or changes it, nor gives a message one. |
 * | `chat.root` (`lib/chatRootEngineState.ts`) | A merge's fold onto a chat root (a `record` at `chats:<name>`) leaves the source's engine keys behind (#3501). | The source never seeds the surviving root's engine. |
 *
 * **The order is part of the behaviour.** Where a door asks the boot-prompt and the question family at one place (a
 * move, a delete), the compiled-prompt refusal comes first, as it did when the door called the two guards in that order. The message family
 * and the chat-root family make no claim another family makes, so their places in the list change no other answer.
 */
import type { KeptRecordOp, OwnedNodeFamily } from '../../core/needs.js';
import {
  NOT_COMPILED_BOOT_PROMPT_WHERE, RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE, assertBootPromptWriteAllowed,
  assertNoBootPromptMergeCollisions, assertNoBootPromptRows, bootPromptCompiledWriteError, inCompileScope,
  isBootPromptRole, isCompiledBootPrompt, modernBootPromptKind, withBootPromptPartType,
} from './bootPrompt.js';
import { assertNoGenericMessageSeqWrite } from './legacyMessageSeq.js';
import { engineKeysNotFoldedOnto } from './chatRootEngineState.js';
import {
  NOT_QUESTION_FAMILY_WHERE, QUESTION_FAMILY_WHERE, isQuestionFamilyRole, questionContainedError,
  refuseQuestionFamily, refuseUnderQuestionLog,
} from './questions/index.js';

/** The boot-prompt family: its compiled prompt is written only by a compile. */
export const bootPromptNodeFamily: OwnedNodeFamily = {
  name: 'prompt.boot',
  ownerWritten: {
    is: isCompiledBootPrompt,
    refuseWrite: assertBootPromptWriteAllowed,
    refuseAmong: assertNoBootPromptRows,
    refuseMergeOnto: assertNoBootPromptMergeCollisions,
    outside: NOT_COMPILED_BOOT_PROMPT_WHERE,
    ownerIsWriting: inCompileScope,
  },
  asStored: withBootPromptPartType,
  // No boot-prompt role reaches `core`'s internal create today (it writes a new memory's root); a future caller must
  // not reopen it. The compiled marker is a role of the family, so the family test covers it; the retired node type
  // is refused beside it so it never reaches the database CHECK.
  refuseInternalCreate(node) {
    if (isBootPromptRole(node.role) || node.nodeType === RETIRED_COMPILED_BOOT_PROMPT_NODE_TYPE) {
      throw bootPromptCompiledWriteError('create', 'produces');
    }
  },
  readsWithVariablesAsWritten: isBootPromptRole,
  broughtForward: modernBootPromptKind,
};

/** How the question refusal names each operation `core` asks about. The texts are the ones the doors passed before. */
const QUESTION_REFUSAL_WORDS: Record<KeptRecordOp, string> = {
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

/** The question family: a question and a question log are records that stay where they are. */
export const questionNodeFamily: OwnedNodeFamily = {
  name: 'question',
  keptRecords: {
    is: isQuestionFamilyRole,
    refusal: (op, locs) => questionContainedError(QUESTION_REFUSAL_WORDS[op], locs),
    refuseAmong: (db, nodeIds, op) => refuseQuestionFamily(db, nodeIds, QUESTION_REFUSAL_WORDS[op]),
    refusePlacingAt: (db, memoryId, loc, op) => refuseUnderQuestionLog(db, memoryId, loc, QUESTION_REFUSAL_WORDS[op]),
    where: QUESTION_FAMILY_WHERE,
    outside: NOT_QUESTION_FAMILY_WHERE,
  },
};

/** The message family: a chat message's `seq` is the order of its conversation, and only an allocator assigns it. */
export const messageNodeFamily: OwnedNodeFamily = {
  name: 'message',
  orderedBySeq: { refuseSeqWrite: assertNoGenericMessageSeqWrite },
};

/** The chat-root family: a merge's fold onto a chat root leaves the source's engine keys behind. */
export const chatRootNodeFamily: OwnedNodeFamily = {
  name: 'chat.root',
  dataNotFoldedOnto: engineKeysNotFoldedOnto,
};

/** `platform`'s families, in the order `core` asks them. */
export const platformNodeFamilies: readonly OwnedNodeFamily[] = [
  bootPromptNodeFamily, questionNodeFamily, messageNodeFamily, chatRootNodeFamily,
];

/** `platform`'s filler of `core`'s slot `ownedNodeFamilies`. */
export const platformOwnedNodeFamilies = (): readonly OwnedNodeFamily[] => platformNodeFamilies;
