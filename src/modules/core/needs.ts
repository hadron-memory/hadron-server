/**
 * What `core` needs from the modules above it (#6153; decision D2 of the design discussion
 * `hadron-concept/design-discussions/hadron-platform/2026-12-05-backend-module-surface`; turn 134 for the first slot, decision D3 for the second).
 *
 * `core` owns memories and nodes and imports no module above it. A module above can hold a memory: `platform` holds
 * one that contains a question (a question log is a record that may not vanish with its memory). `core` cannot know
 * that rule, so it declares the MOMENT at which a memory is about to be removed, and a module above fills it. The
 * composition (`src/composition/hooks.ts`) does the filling; the functions `core`'s own code and the modules above
 * call are in `lib/memoryRemoval.ts`. In the same way it declares the moment at which a memory is about to be given a
 * Git mirror or to be encrypted (`platform` holds one that contains a question log: a mirror could forge its questions,
 * and a question is verified by re-rendering its plaintext); `core`'s doors ask it through `lib/memoryReconfiguration.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `beforeMemoryRemoved` | A memory's row is about to be hard-deleted or soft-deleted, directly or by its owner's cascade: does a module above hold it? | `platform` (a memory that contains a question) | **Refused.** The slot is required: the server does not start, and every removal of a memory throws. |
 * | `beforeMemoryReconfigured` | A memory is about to be given a Git mirror, or to be encrypted: does a module above hold it against that change? | `platform` (a memory that contains a question log) | **Refused.** The slot is required: the server does not start, and the two doors that ask throw. |
 * | `ownedNodeFamilies` | Which families of nodes do the modules above own, and what does each claim at `core`'s generic node doors? (see "Node families a module above owns" below) | `platform` (the boot-prompt family, the question family, the message family and the chat-root family, in that order) | **Refused.** The slot is required: the server does not start, and every generic node door that asks throws. |
 *
 * **Why an empty slot refuses** (Holger, 2026-12-08, turn 137 of the discussion; the LOCAL review of hadron-server#6273):
 * `cor:dmo:140:04` refuses destroying a memory that holds a question log on every path, and no rule says a server
 * composed without `platform` cannot serve a database that holds one. An absent module must not mean an absent check.
 * So a composition that leaves this slot empty is not a server with nothing to protect; it is one that has not said
 * what protects those memories, and it cannot remove any. Whoever composes a memory-only server fills the slot on
 * purpose. If a second module ever holds memories, the slot needs a kind the register does not have yet (several
 * fillers, and at least one); the one filler then composes the rules meanwhile. `beforeMemoryReconfigured` refuses
 * when empty for the same reason: the doors refuse to mirror or encrypt a memory that holds a question log (#1641 §3.2
 * and §5.4), and a server composed without `platform` can serve a database that holds one.
 *
 * **What the filler can rely on, and must keep to** (an in-transaction operation states the locks it takes;
 * addition B to decision D5):
 * - It runs inside the caller's transaction, before the write, with the memory row already locked `FOR UPDATE` by the
 *   caller (which excludes a concurrent node insert into it). It takes no lock of its own and writes nothing.
 * - **A filler that holds the memory throws its own refusal;** otherwise it returns. The caller's transaction fails
 *   with that error, unchanged.
 * - A process that reads the slot without having loaded the composition is refused as well (`NeedsNotComposedError`),
 *   so a script that forgot the composition cannot remove a held memory. `scripts/modules/check-slot-readers.mjs`
 *   names such a script before it is run.
 *
 * The filler of `beforeMemoryReconfigured` keeps to the same three rules, at the two doors that ask it today, each
 * inside its own transaction and passing that transaction: `updateMemory` asks for `'git-mirror'` only when the update
 * sets a Git source, and `encryptMemory` asks for `'encryption'` only on a first encryption (the flip of a plaintext
 * memory). Both hold the memory row `FOR UPDATE` first, which the question log's creation waits on (its anchor takes
 * the row `FOR SHARE`), so a concurrent log and mirror or encryption cannot both succeed. It is a different question
 * from `beforeMemoryRemoved` (a question log, not any question), so it is a slot of its own. Other paths that make a
 * memory mirrored or encrypted do not ask it.
 *
 * ## Node families a module above owns (decision D3 of the discussion, turns 026, 029 and 083)
 *
 * `core` owns nodes and its doors write any of them: create, update, move, merge, delete, restore, clone. A module
 * above can own a FAMILY of nodes, told apart by their role or their node type, that those generic doors must treat
 * differently. `core` does not know the families or their words. It knows three general claims a family can make,
 * and asks every registered family at the place the claim applies; the functions `core`'s code calls are in
 * `lib/ownedNodeFamilies.ts`.
 *
 * | Claim | What it means at `core`'s doors | `platform`'s case |
 * |---|---|---|
 * | {@link OwnerWrittenNodes} | Only the owner's own operation writes such a node. A generic door never produces one, changes one, or turns one into another node; a copy leaves it out. | The compiled boot prompt, written only by a compile. |
 * | {@link KeptRecords} | Such a node is a record that stays where it is, with its history. A generic door never deletes, moves or merges one, nor edits or prunes its history; a copy leaves it out; and the family may reserve the addresses directly under one. | A question and a question log (a log's child addresses are its question codes). |
 * | {@link OrderedBySeq} | Such a node's `seq` is an order only the family's own operation assigns. A generic door never sets or changes it, nor gives a node of the family a `seq`. | A chat message outside a Channel (its `seq` is the order of its conversation). |
 *
 * A family may also say how its rows are stored ({@link OwnedNodeFamily.asStored}), that `core`'s internal create
 * writes none of its nodes ({@link OwnedNodeFamily.refuseInternalCreate}), that a direct read of its nodes resolves
 * their includes and leaves their variables as written ({@link OwnedNodeFamily.readsWithVariablesAsWritten}), and how
 * a node captured in an older spelling of its kind is brought forward when it is restored
 * ({@link OwnedNodeFamily.broughtForward}), and which data keys of a source node a merge's fold onto one of its nodes
 * leaves out ({@link OwnedNodeFamily.dataNotFoldedOnto}).
 *
 * **Why an empty slot refuses.** The reason is the one above: an absent module must not mean an absent check. Most
 * of these are a refusal a door makes or a filter that keeps rows out of a copy; the others shape what a door writes
 * (how a restored node is brought forward, which keys a merge's fold leaves out). A composition that fills
 * nothing has not said that no family exists, so the doors throw (`NeedsUnfilledError`) and the server does not
 * start. A composition with no module above `core` fills the slot on purpose with a filler that answers no family.
 * One provider answers the whole list, which also fixes the order the families are asked in: where two families are
 * asked at the same place, the first one's refusal is the one the caller sees.
 *
 * **What a family's functions can rely on, and must keep to.** The ones that read take the client they are given,
 * which is the caller's transaction wherever the caller has one; they take no lock and write nothing. A refusal is
 * the family's own error, thrown or returned as stated on each function, and reaches the caller unchanged. The
 * functions that read nothing are called inside loops over rows and must answer at once.
 *
 * ## What follows `core`'s own work (effects)
 *
 * The slots above are CHECKS and answers: a door cannot act correctly without them. The slots below are EFFECTS: what a
 * module above does because `core`'s work happened (it counts a use, it mirrors a change). `core`'s answer and its
 * rows are the same whether an effect happens or not.
 *
 * | Slot | The moment `core` announces | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `nodesUsed` (several) | A caller read nodes (their content was returned) or wrote them (the write committed). | `analytics` (the usage record) | Nothing more happens. |
 * | `nodesMoved` (several) | Nodes changed address, and the move committed. | `tools/gh` (the move is mirrored into the memories' repositories) | Nothing more happens. |
 * | `embeddingSpent` (one, optional) | The platform's own embedding service embedded a node's text. | `billing` (the usage unit of the spend) | Its stated default: nothing is recorded, and the embedding goes on. |
 * | `recordedCall` (one, optional) | An App key alone calls a door (a read, or a signing write): the call is a use of the key, recorded apart from it. | `team` (the use record of a host key) | Its stated default: the call runs, and nothing is recorded. |
 *
 * **Why an empty effect slot does not refuse**, unlike the checks above: its absence drops only something that would
 * have happened BESIDES the work, and nothing a door decides depends on it. A server composed without the module that
 * records a use has no use to record. So these slots are optional (several fillers, or one with a stated default),
 * and a composition fills them only with the modules it has. A process that never loaded the composition is still
 * refused (`NeedsNotComposedError`), so "no filler" always means "no such module", never "a script forgot".
 *
 * **What an effect's filler can rely on, and must keep to:**
 * - `core` calls it at the place, in the order and on the client its work has always used for that effect, and
 *   awaits it or not as stated on the slot. `core`'s reader adds no error handling and no wait of its own: what the
 *   filler throws or rejects reaches the caller exactly as it would have from a direct call.
 * - `nodesUsed`: called with the request's OUTER client (never a transaction client), after a read returned its rows
 *   or after a write committed, and NOT awaited: it returns at once and must never throw (it starts its own work and
 *   swallows that work's failures), because a use is never allowed to fail or delay the read or write it counts. A
 *   door that both reads and writes, or that announces another effect at the same place, calls them in the order
 *   it states. An impersonated caller is the filler's to judge (`user.impersonation`). Authorization is the caller's:
 *   `core` names only nodes the caller was allowed to read or write.
 * - `nodesMoved`: called once per committed move, after the move's transaction committed, with the request's OUTER
 *   client, and NOT awaited (its promise is dropped): it must never throw and its promise must never reject (it
 *   catches its own failures), because the move has already landed. `moved` lists EVERY node the move relocated, each
 *   with the address it left (captured inside the transaction) and the one it has now. Not announced for a plan,
 *   nor when the door's caller announces the move itself (`moveNode`'s `mirrorAfterMove: false`, which the spec corpus
 *   passes). The move's `nodesUsed` write comes first, at the same place.
 * - `embeddingSpent`: called by the embedding job for one node, after the node's vectors were written AND its pending
 *   marker cleared (a node a newer write re-stamped records nothing), only when text was actually sent, on the job's
 *   client (no transaction), and AWAITED inside the job's own error handling: a rejection would count as a failure of
 *   the embedding and reschedule the node, so the filler must resolve whatever happens to its record (it logs and
 *   returns). `tokensIn` is an estimate (about four characters a token; the endpoint reports no usage). The spend
 *   names the memory's organization, or none for a memory a person owns; what to charge, and to whom, is the
 *   filler's. One module answers it.
 * - `recordedCall`: it WRAPS the call rather than following it. The door hands it the call; the filler runs it
 *   exactly once and answers the call's own answer, unchanged, or rethrows the call's own error, unchanged, after it
 *   has recorded the use (from the OUTER client given, never a transaction of the call, so a rollback of the call cannot
 *   erase it). A failure of the record must not change the answer (the filler logs it). `countOf` is the door's own
 *   count of the rows its answer carried (null: the use has no count; may answer null). Only a call an App key makes
 *   alone reaches it (`auth`'s `appKeyCaller`); every other caller runs the door directly. The default runs the call and
 *   records nothing. One module answers it.
 *
 * ## What a URN can name (an answer)
 *
 * The slots above are checks a door cannot act without, and effects that follow its work. The slot below is a third
 * kind, an ANSWER: what `core` returns depends on it. `Query.resolveUrn` (cor:api:180) turns a URN into the thing it
 * names, for this caller: `{ kind, id, ... }`, or null. `core` owns the idea "a URN names a kind of thing, told apart by
 * its type word, and a kind knows how to find its thing for a caller". It resolves the kinds it owns itself (a memory,
 * a node, a node revision, an organization, a user: `lib/urnKinds.ts` lists their words). A kind a module above owns
 * (an Agent, an App, a run, a worker, a task, ...) is registered by that module, with its own read gate, and `core`
 * asks the register for the kind by its type word.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `urnKinds` (several) | Which kinds of thing a URN can name do the modules above own, and how does each find its thing for a caller? | `platform` (`agent`, `eventcode`, `app`, `apprun`, `appkey`, `worker`, `grant`, `aiconf`), then `proj` (`agenttask`, `appevent`) | No module above names anything by URN: a URN of such a kind answers null. |
 *
 * **What an empty slot, and a missing kind, answer.** A URN whose type word no kind claims (none registered it, or
 * nothing fills the slot) answers null, with no error: exactly what `resolveUrn` has always answered for a type word it
 * does not know (`hrn:nosuchkind:...`). It is the same null a registered kind answers for a thing that does not exist
 * and for a thing that exists but this caller may not read, so a server composed without `platform` answers a
 * `hrn:agent:` URN exactly as a full server answers an Agent the caller may not read: it tells nothing apart and is no
 * existence oracle. A `#data` fragment on such a URN is null too, as on every kind that does not accept one. The slot is
 * not required (a memory-only server has no such kinds); a process that never loaded the composition is refused at the
 * read (`NeedsNotComposedError`), as for every slot.
 *
 * **What a kind can rely on, and must keep to:**
 * - A type word is claimed once. Two kinds (of one module or two) that claim the same word, or a kind that claims a
 *   word `core` resolves itself, are refused with `UrnKindTakenError` (`lib/urnKinds.ts`), which names the word and
 *   both claimants: at the composition's start, and again at every read, so which kind answers is never decided by
 *   load order. The word is the URN grammar's (`V2UrnType` of `shared`'s URN package), lower case.
 * - `core` reads the URN first: a NUL or a lone surrogate names nothing; a fragment other than `#data`, and `#data`
 *   on a kind that does not say `acceptsDataFragment`, are null; the type word is the scheme's, lower-cased. Then it
 *   calls `resolveForCaller` once, outside any transaction, with the request's context and the URN as given, without
 *   its fragment, and the fragment (`'data'` or undefined), and `isOrgMember`, `core`'s own predicate of a live
 *   membership of the caller in an organization (an impersonation is bounded to its organization; a platform admin is
 *   a member of every one).
 * - **The kind carries its own read gate.** It answers `{ kind, id, ... }` only for a thing this caller may read, and
 *   null both for a thing that does not exist and for one the caller may not read, the same null, with no error: the
 *   two must not be told apart (cor:api:180:01, cor:api:140:02). Every `visibility` value of the thing is honoured
 *   (a PUBLIC Agent resolves for any caller). A fault is not an absence: it propagates unchanged (cor:api:260:01).
 *   `core` adds no error handling of its own: what the kind returns or throws is `resolveUrn`'s answer.
 *
 * ## Which data fields everyone in a memory shares (an answer)
 *
 * In a memory with several people (an `app` memory), its `data` node keeps each person's values under
 * `users.<id>` and the values everyone shares flat (`lib/memoryDataView.ts`, #910). A flat field is shared when it is
 * listed in the node's `memoryWideKeys`, or when the definition behind the memory declares it shared. `core` owns the
 * layout and the view; the definition is a module above's.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `sharedDataFields` (one, optional) | Which flat fields of this memory's `data` node does the definition behind it declare shared by everyone? | `platform` (the fields the host Agent's extraction specs declare `memory.<field>`, while the memory's App has the Agent installed and licensed) | Its stated default: the empty set. |
 *
 * **Why the empty set is the default, and not a refusal.** The answer only WIDENS what a reader sees and where a
 * write files a value: a field it names is read flat by everyone (a template's variables, a routing condition's
 * operands) and filed flat by a chat turn. An empty answer shares nothing beyond `memoryWideKeys`, so every reader
 * sees no more than a full server would show them, and a value is filed under its speaker: the narrower view, the
 * same one a full server gives a memory whose App no longer has its Agent. A server composed without the module that
 * owns the definition has no definition to read. A process that never loaded the composition is refused at the read.
 *
 * **What the filler can rely on, and must keep to:** it is called with the client the asking call holds (the caller's
 * client, or a transaction client where the call runs inside one: the chat turn's prompt compile in `platform`'s
 * `resolvers.mutation.chat.ts` passes its write transaction's `txCtx.db`) and the memory's row (`DataHostMemory`),
 * only for a memory whose `data` node is laid out per person, and awaited. It reads
 * and writes nothing else, and answers a set (empty when nothing is declared). What it throws reaches the caller.
 *
 * ## Who may read or write a memory (an answer the gate asks; required)
 *
 * `core` owns the gate that decides who may read or write a memory, and the ORDER of its checks (the owner's ruling on
 * #6153). Some of its checks rest on facts a module above keeps: who manages the definition a `system` memory holds,
 * whether a strict owner's memory made under an `app_id` is still held where the owner reaches it, what a caller may do
 * with an installed row (`class = 'system'` and `is_install_memory`), which memories a caller reaches through the
 * `app_id`s it takes part in, which working memories it holds or manages, whether it is a member of the person-owned
 * App whose team space a row is, whether it holds a member row of a row's `app_id`, and which locks a write's authority
 * rests on.
 * `core` asks those facts through one register of access rules, in its own words, and a module above answers them.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `memoryAccessRules` | The record of access rules: one member per rule, each carrying its key as data (`kind`, `operation`, `effect`) and answering its questions. | `platform` (`platform/lib/auth/memoryAccessRules.ts`) | **Refused.** The slot is required: the server does not start, and every gate function that reaches a rule throws (`NeedsUnfilledError`). |
 *
 * The rules asked through the record so far ({@link MemoryAccessRules}); every other check that rests on a module above
 * still calls it directly and moves into the record in a later slice:
 *
 * | Rule | Kind | Operations | Effect | Asked where |
 * |---|---|---|---|---|
 * | `definitionManagers` | a `system` row | write, read, record | widens | the write gates' arms for a `system` row (MCP `canWriteToMemory`, GraphQL `requireMemoryWriteAccess`), the org-readable set (`getOrgReadableMemoryIds`), the platform-admin arm of the record gate for an owner-owned `system` row |
 * | `strictOwnerHold` | a personal or private row | read, write | narrows | MCP `canWriteToMemory` and the row read gate (`canReadMemoryRow`, point and batch), after the call's `app_id` is fixed |
 * | `installedRow` | an installed row (`isInstallMemoryRow`) | read, write, delete, list | replaces | the row read gate (`canReadMemoryRow`), the MCP access map (`getMemoryAccess`), the GraphQL readable set (`getAccessibleMemoryIds`), both branches of `requireMemoryWriteAccess`, `requireMemoryDeleteAccess`, the `Query.memories` listing, and a write's response (`concealWriteBeyondRead`) |
 * | `appIdReach` | any row | read, write, list, record | widens | the MCP access map (`getMemoryAccess`: the reach, and the `app` rows a participant writes), MCP `canWriteToMemory` for an `app` row, a write refusal's hint (`explainWriteRefusal`), and the GraphQL App-derived set (`appDerivedMemoryIds`, read by `getAccessibleMemoryIds` and so by the record gate) |
 * | `workingMemoryReach` | an `app` row | read, write, list, record | widens | the MCP access map, MCP `canWriteToMemory` (a person-owned row, and an organization's working memory), the row read gate (`canReadMemoryRow`, point and batch: `filterReadableMemoryIds`), the GraphQL App-derived set, and the platform-administrator branch of the GraphQL readable set |
 * | `personOwnedAppIdMembers` | an `app` row | read, write | widens | the person-owned branch of MCP `canWriteToMemory` (with the write's hold) and of the row read gate, and the `app` rows a participant writes in the MCP access map |
 * | `appIdMemberRecord` | any row | record | widens | the App-member fast path of the record gate (`canReadMemoryRecord`), before its tenant comparison |
 *
 * One member of the record is not a rule but a fence, and carries no key: `writeAuthorityLocks`. A door asks it as the
 * first statements of a transaction that will write or delete a memory (the memory delete, the node restore, the node
 * write doors), or for the anchors it passes to `withAuthorizedMemoryTx` (the content validation report), so that the
 * locks the authority of `installedRow` and `definitionManagers` rests on are taken before any memory, node or loc row
 * (the order of the authority-anchor protocol). It answers no question and changes no answer; it orders a write after a
 * revoker that won.
 *
 * **Why an empty slot refuses.** A rule that narrows is a check: a composition that has not said who holds a strict
 * owner's row must not answer as if every such row were held. A rule that widens is not, but the record is one answer and
 * one required slot, so a composition states every rule on purpose. A server composed without `platform` provides the
 * record that `src/composition/memoryOnlyAccessRules.ts` writes down: every widening rule answers nothing, every
 * narrowing rule refuses. A process that never loaded the composition is refused at the read (`NeedsNotComposedError`).
 *
 * **How an answer combines with the gate (fixed here, never by a filler):**
 * - `widens`: a yes admits at the place it is asked, or adds to the set it is asked for; a no lets the gate's next check
 *   run. A widening rule never refuses.
 * - `narrows`: a no refuses at that place; a yes lets the gate's next check run. A narrowing rule never admits.
 * - `replaces`: the rule's answer is the gate's answer for the rows or callers the gate's own test selects for it,
 *   and nothing after it runs. `installedRow` is asked for a row `isInstallMemoryRow` selects; its sets are added to
 *   the gate's sets where the gate's own queries leave installed rows out.
 * - Registration order decides nothing: there is one provider, and `core` fixes where each member is asked.
 *
 * **What a filler can rely on, and must keep to:**
 * - **Where asked.** `core` asks each member at the place where its gate called the function the member holds, with
 *   the same arguments, so the order of the gate's checks is `core`'s code.
 * - **Client.** A member reads with `ask.db` and nothing else: the client the gate holds, which may be a transaction
 *   client (a write's recheck inside its transaction, after `definitionManagers`' authority is locked). It opens no
 *   transaction and writes nothing. Three members take locks, and only these: `installedRow.fencedAudience`,
 *   `writeAuthorityLocks`, and `personOwnedAppIdMembers.isMember` asked with `hold` (the write's form: on a transaction
 *   client it keeps the App and member rows it decided on `FOR SHARE` to the commit). `fencedAudience` is handed the
 *   GraphQL request context and reads with its `ctx.db`: on a transaction client (a client with no `$transaction`) it
 *   takes the authority locks of the row `FOR SHARE` before it decides; on the pooled client it takes none, and its
 *   write answer counts only when the context says
 *   `installWritePreflight` (a door that rechecks inside its own transaction), or the context says
 *   `installWritePreview` (a plan, which reserves nothing). `writeAuthorityLocks.first` and `allFirst` lock on the
 *   transaction they are handed; `anchors` only reads.
 * - **Answers.** A member answers a value and never a refusal: every refusal and its code are the gate's. What it
 *   throws is a fault and reaches the gate's caller unchanged.
 * - **Memo.** A member keeps nothing between calls. A batch's answers live in what `batch` returns, which `core` keeps
 *   for that one batch. `core`'s request memos stay where they are (`*Cache` keys of the request context, which
 *   `withoutRequestCaches` strips); a filler that memoized elsewhere would make a fresh recheck replay a stale answer.
 * - **Answers at once.** `memoryAccessRules()` answers the record at once (it is read on every gate call), and so do
 *   the answers a `batch` returns (they are asked per row). The other members are awaited, and may load their module
 *   on the call.
 */
import type { Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds, type Several } from '../../shared/lib/needs.js';
import type { V2UrnType } from '../../shared/lib/urn.js';
import type { AppKeyCaller } from '../auth/lib/auth/appKeyCaller.js';
import type { AuthContext } from '../auth/middleware/auth.js';
import type { AuthorityAnchor } from '../auth/lib/auth/authorityAnchors.js';
import type { Context } from './api/graphql/schema/resolvers.helpers.js';
import type { DataHostMemory } from './lib/memoryDataView.js';
import type { OnlyMemoryIds } from './lib/auth/memoryIdScope.js';

/** The memory about to go, and the words for the operation that removes it (they end up in the refusal's text). */
export interface MemoryRemoval {
  memoryId: string;
  op: string;
}

/** The memory about to be changed, and the change: given a Git mirror, or encrypted. The filler words its refusal by it. */
export interface MemoryReconfiguration {
  memoryId: string;
  change: 'git-mirror' | 'encryption';
}

/** The client a family reads node rows with: the caller's transaction, or a plain client where the caller has none. */
export type NodeFamilyReader = Pick<Prisma.TransactionClient, 'node'>;

/** What a generic door is about to do to a node only its owner writes. The family puts it into its refusal. */
export type OwnerWrittenOp = 'create' | 'update' | 'delete' | 'move' | 'merge' | 'restore';

/**
 * What a generic door is about to do to a kept record, or at an address a record reserves. `core` names the
 * operation; the family words its refusal.
 */
export type KeptRecordOp =
  | 'create' | 'move' | 'delete' | 'merge' | 'extract' | 'extract-and-move'
  | 'edit-history' | 'delete-revision' | 'clear-history';

/** The nodes of a family that only the owner's own operation writes. */
export interface OwnerWrittenNodes {
  /** Whether this row is one. */
  is(row: { role: string | null | undefined } | null | undefined): boolean;
  /**
   * Judge a generic write of one node, from the row as it is (`null` for a create) and the requested change. In
   * `next`, an omitted field is left as it is. Throws the family's refusal when the write would produce such a node,
   * change one, or turn one into another node. `prior.role` is required, so a caller that did not read the role does
   * not type-check. Stands down for the owner's own write.
   */
  refuseWrite(
    prior: { role: string | null } | null | undefined,
    next: { nodeType?: string | null; role?: string | null },
    op: OwnerWrittenOp,
  ): void;
  /** {@link refuseWrite} for existing rows named by id, live or soft-deleted, with no change requested. */
  refuseAmong(db: NodeFamilyReader, nodeIds: string[], op: OwnerWrittenOp): Promise<void>;
  /**
   * A merge of two memories folds a source node onto the target's node at the same address. Throws the family's
   * refusal when such a fold would land on one of these nodes of the target.
   */
  refuseMergeOnto(db: NodeFamilyReader, sourceMemoryId: string, targetMemoryId: string): Promise<void>;
  /** Every row that is NOT one, as a filter that also admits a row with no role. For a copy to leave them out. */
  readonly outside: Prisma.NodeWhereInput;
  /** Whether the owner's own write is running in this call. Nothing a request carries can make it true. */
  ownerIsWriting(): boolean;
}

/** What a generic door is about to do that names or carries a node's `seq`. The family puts it into its refusal. */
export type SeqWriteOp = 'create' | 'update' | 'restore';

/** The nodes of a family whose `seq` is an order that only the family's own operation assigns. */
export interface OrderedBySeq {
  /**
   * Judge a generic write of one node's `seq`, from the row at the target address (a soft-deleted row included; `null`
   * or undefined where there is none), the node type the write names (undefined keeps the row's) and the `seq` it names
   * (undefined: not named). Throws the family's refusal when the write would set or change the `seq` of such a node, or
   * give one a `seq`. Reads nothing and answers at once.
   */
  refuseSeqWrite(
    prior: { nodeType?: string | null; seq?: number | null } | null | undefined,
    nextType: string | null | undefined,
    seq: number | null | undefined,
    op: SeqWriteOp,
  ): void;
}

/** The nodes of a family that are records: they stay where they are, with their history. */
export interface KeptRecords {
  /** Whether `role` marks one. */
  is(role: string | null | undefined): boolean;
  /** The refusal for an operation that would take, move, merge or rewrite these records. `locs` name them. */
  refusal(op: KeptRecordOp, locs: string[]): Error;
  /** Throws {@link refusal} when any of the rows named by id, live or soft-deleted, is one. */
  refuseAmong(db: NodeFamilyReader, nodeIds: string[], op: KeptRecordOp): Promise<void>;
  /** Throws the family's refusal when `loc` is an address a record of `memoryId` reserves for the family's own door. */
  refusePlacingAt(db: NodeFamilyReader, memoryId: string, loc: string, op: KeptRecordOp): Promise<void>;
  /** Every row that is one, as a filter. */
  readonly where: Prisma.NodeWhereInput;
  /** Every row that is NOT one, as a filter that also admits a row with no role. For a copy to leave them out. */
  readonly outside: Prisma.NodeWhereInput;
}

/** A family of nodes a module above `core` owns, and what it claims at `core`'s generic node doors. */
export interface OwnedNodeFamily {
  /** The family's name, for the tests and the boundary report. A caller never sees it. */
  readonly name: string;
  readonly ownerWritten?: OwnerWrittenNodes;
  readonly keptRecords?: KeptRecords;
  readonly orderedBySeq?: OrderedBySeq;
  /**
   * The fields a write supplies, as the family's row will store them, for a writer that compares before it writes:
   * where the database stores a fixed value for the family's rows whatever a write supplies, a value the row never
   * takes is no change. `currentRole` is the row's role before the write.
   */
  asStored?<T extends Record<string, unknown>>(supplied: T, currentRole: string | null | undefined): T;
  /**
   * `core`'s internal create (the `createNode` operation, which writes a new memory's root) states no door of a
   * module above. Throws the family's refusal when the node it is asked to write belongs to the family.
   */
  refuseInternalCreate?(node: { role?: string | null; nodeType?: string | null }): void;
  /**
   * Whether a node of the family, by its `role`, is read with its includes resolved and its variables left as
   * written: a direct read of it skips the render over data, as an `includes` read does, because the family's own
   * operation fills the variables and a read never does. Covers every node of the family, not only those
   * {@link OwnerWrittenNodes} claims. Answers at once; a read asks it for every node whose text has a template.
   */
  readsWithVariablesAsWritten?(role: string | null | undefined): boolean;
  /**
   * A node of the family as it was captured in an older spelling of its kind (a node revision written before the
   * family's node type or roles were renamed), brought forward to today's spelling: the node type and role a restore
   * writes. A capture already in today's spelling, and one that is not of the family, comes back as it is. Answers at
   * once; a restore asks it for the revision it writes back.
   */
  broughtForward?<T extends { nodeType?: string | null; role?: string | null }>(captured: T): T;
  /**
   * A merge of two memories folds a source node onto the target's node at the same address (the target keeps its
   * fields; the source fills the gaps). The keys of the source's `data` that a fold onto `target`, a node of the
   * family, must not carry: the fold leaves them out, and the target keeps its own. None for a node that is not of the
   * family. Answers at once; a merge asks it for every node it folds.
   */
  dataNotFoldedOnto?(target: FoldTarget): readonly string[];
}

/** A node at the target of a merge's fold, as a family judges which of the source's data keys it takes. */
export interface FoldTarget {
  nodeType: string | null;
  loc: string;
}

/** A node as a use of it is counted: its id, its address and its memory (the memory is named, not derived from the id). */
export interface NodeRef {
  id: string;
  loc: string;
  memoryId: string;
}

/**
 * Who used the nodes: the request's principal as the door holds it (the GraphQL context or the MCP auth context),
 * passed unchanged. A filler reads only the fields it names here.
 */
export interface NodeUser {
  userId?: string | null;
  appId?: string | null;
  clientId?: string | null;
  sessionId?: string | null;
  /** The App key that authenticated the request, when one did. */
  appKeyId?: string | null;
  /** Set during an administrator's impersonation of the user. */
  impersonation?: unknown;
}

/** A committed move of nodes: the memory they left, the one they are in, and every node relocated. */
export interface NodesMoved {
  fromMemoryId: string;
  toMemoryId: string;
  /** Every relocated node (the named one and its rebased descendants), with the address it left and its new one. */
  moved: Array<{ id: string; previousLoc: string; loc: string }>;
  /** The request's client id, or null. */
  clientId: string | null;
}

/** What the platform's own embedding service spent on one node. */
export interface EmbeddingSpend {
  nodeId: string;
  nodeLoc: string;
  memoryId: string;
  /** The memory's organization, or null for a memory a person owns. */
  organizationId: string | null;
  /** The embedding client's provider and model. */
  provider: string;
  model: string;
  /** Estimated input tokens of the text sent. */
  tokensIn: number;
}

/** What an App key's call to a door is, for its use record: a read, or a signing write. */
export type KeyCallUse = 'read' | 'signing';

/** Run `call` for the App key `caller` and record the use; answers (or throws) exactly what the call does. */
export type RecordedCall = <T>(
  db: PrismaClient,
  caller: AppKeyCaller,
  use: KeyCallUse,
  call: () => Promise<T>,
  countOf: ((answer: T) => number | null) | null,
) => Promise<T>;

/** Whether a use read the nodes' content or wrote the nodes. */
export type NodeUse = 'read' | 'write';

/** What `resolveUrn` answers for a URN that names a thing the caller may read (the GraphQL `UrnResolution`). */
export interface UrnResolution {
  kind: string;
  id: string;
  memoryId?: string | null;
  organizationId?: string | null;
  /** `'data'` when the URN named the `#data` view of its thing. */
  fragment?: string;
}

/** A URN as `resolveUrn` read it, handed to the kind its type word names. */
export interface NamedByUrn {
  /** The URN as the caller gave it. */
  urn: string;
  /** The URN without its fragment. */
  baseUrn: string;
  /** `'data'` when the URN carried `#data` (only for a kind that accepts it), else undefined. */
  fragment: string | undefined;
  /** Whether the caller is a live member of the organization: an impersonation counts only in its own; a platform admin in every one. */
  isOrgMember: (orgId: string) => Promise<boolean>;
}

/** A kind of thing a URN can name that a module above `core` owns. */
export interface UrnKind {
  /** The URN grammar's type word for the kind (`hrn:<typeWord>:...`), lower case. Claimed by one kind only. */
  readonly typeWord: V2UrnType;
  /** Whether a `#data` fragment names the thing's data view. Absent: a URN of the kind with `#data` is null. */
  readonly acceptsDataFragment?: boolean;
  /**
   * The thing the URN names, behind the kind's own read gate: `{ kind, id, ... }` for a caller who may read it, null
   * for one who may not AND for a thing that does not exist, the same null. A fault propagates.
   */
  resolveForCaller(ctx: Context, named: NamedByUrn): Promise<UrnResolution | null>;
}

// ── Who may read or write a memory: the access rules the gate asks (see the section above) ──

/** One question to a rule. `db` is the client the gate holds: the request's, or the transaction the gate runs in. */
export interface AccessAsk {
  db: PrismaClient;
}

/** The caller as the gate holds it (`auth`'s context, or the GraphQL request's); a rule reads only these fields. */
export interface AccessCaller {
  userId?: string | null;
  roles?: readonly string[] | null;
  impersonation?: unknown;
  clientId?: string | null;
}

/** How a rule's answer combines with the gate (see "How an answer combines with the gate"). */
export type AccessEffect = 'widens' | 'narrows' | 'replaces';
/**
 * The rows a rule is about, by `core`'s columns: a `system` row, a personal or private row (a strict owner's), an
 * installed row (`class = 'system'` and `is_install_memory`, `isInstallMemoryRow`), an `app` row, or any row.
 */
export type AccessKind = 'system-row' | 'strict-owner-row' | 'installed-row' | 'app-row' | 'any-row';
/** What the gate decides when it asks: read a memory's content, open its record, write it, delete it, list its record. */
export type AccessOperation = 'read' | 'record' | 'write' | 'delete' | 'list';

/** A rule's key, carried as data: what rows it is about, which operations ask it, and how its answer combines. */
export interface AccessRuleKey<K extends AccessKind, O extends readonly AccessOperation[], E extends AccessEffect> {
  readonly kind: K;
  readonly operation: O;
  readonly effect: E;
}

/** A strict owner's row as the batch read gate loaded it: `core`'s columns only. */
export interface StrictOwnerHoldRow {
  class: string;
  userId: string | null;
  appId: string | null;
  userMemoryOfAgentId: string | null;
}

/** A batch's answers to {@link MemoryAccessRules.strictOwnerHold}, loaded once for the batch; each answers at once. */
export interface StrictOwnerHoldBatch {
  legacyRowHeld(userMemoryOfAgentId: string): boolean;
  ownerHolds(userMemoryOfAgentId: string): boolean;
}

/** An installed row as the gate loaded it: `core`'s columns only (the gate may hand over a row with more of them). */
export interface InstalledRow {
  id: string;
  class: string;
  appId: string | null;
  installOfAgentId: string | null;
  isInstallMemory: boolean;
  organizationId: string | null;
  ownerUserId: string | null;
}

/** The caller as the gate holds it, for an installed row: `auth`'s context, or the GraphQL request's. */
export interface InstalledRowCaller {
  userId?: string | null;
  roles?: readonly string[];
  impersonation?: { orgId: string } | null;
  clientId?: string | null;
  appId?: string | null;
  sessionId?: string | null;
}

/**
 * What a caller may do with an installed row, as far as the gate asks it through this rule: read its content, write it,
 * delete it. Who opens an installed row's RECORD is not asked here: the record gate (`canReadMemoryRecord`) still calls
 * `platform` directly, like every check that is not in the record yet.
 */
export interface InstalledRowAudience {
  read: boolean;
  write: boolean;
  delete: boolean;
}

/**
 * The caller as the App rules read it (`auth`'s context, the GraphQL request's, or a narrower one): the person, the App
 * and the session it acts through, an impersonation (its organization), and the client id (which marks a run).
 */
export interface AppIdCaller {
  userId?: string | null;
  appId?: string | null;
  sessionId?: string | null;
  impersonation?: { orgId: string } | null;
  clientId?: string | null;
}
/** The caller as {@link MemoryAccessRules.workingMemoryReach} reads it: the person, and an impersonation. */
export type WorkingMemoryCaller = Pick<AuthContext, 'userId' | 'impersonation'>;

/** An `app` row as the gate loaded it, for {@link MemoryAccessRules.personOwnedAppIdMembers}: `core`'s columns only. */
export interface AppIdMemberRow {
  id: string;
  class: string;
  appId: string | null;
  ownerUserId: string | null;
  userMemoryOfAgentId: string | null;
}

/**
 * The access rules `core`'s gate asks a module above, one member per rule. A rule added here must be stated by every
 * record that fills the slot (`platform`'s, and the memory-only record of `src/composition/memoryOnlyAccessRules.ts`):
 * the compiler refuses a record that leaves one out.
 */
export interface MemoryAccessRules {
  /**
   * Who manages the definition a `system` row holds. WIDENS: a yes admits the write, a managed id joins the readable
   * set; a no lets the gate's next check run.
   */
  definitionManagers: AccessRuleKey<'system-row', readonly ['write', 'read', 'record'], 'widens'> & {
    /** Write: may this caller write the row as whoever manages its definition? Re-reads the caller's live roles. */
    manages(ask: AccessAsk & { caller: AccessCaller; memoryId: string }): Promise<boolean>;
    /** Read: the `system` rows whose definition this user manages, narrowed as `onlyMemoryId` says (an empty string matches none). */
    managed(ask: AccessAsk & { userId: string; onlyMemoryId?: OnlyMemoryIds; restrictToOrgId?: string }): Promise<readonly string[]>;
    /** Record: is this owner-owned `system` row a definition (the platform-admin arm of the record gate)? */
    personOwnedDefinition(ask: AccessAsk & { memoryId: string }): Promise<boolean>;
  };
  /**
   * The hold on a strict owner's row made under an `app_id` (or under `user_memory_of_agent_id` alone), reached under
   * the `app_id` the call is evaluated as. NARROWS: a no refuses at that place; a yes lets the gate's next check run.
   */
  strictOwnerHold: AccessRuleKey<'strict-owner-row', readonly ['read', 'write'], 'narrows'> & {
    /** A row with no `app_id`: does the call's `app_id` still hold its `user_memory_of_agent_id`? */
    legacyRowHeld(ask: AccessAsk & { callAppId: string; userMemoryOfAgentId: string }): Promise<boolean>;
    /** Does the row's owner still hold its `user_memory_of_agent_id`? */
    ownerHolds(ask: AccessAsk & { userId: string; userMemoryOfAgentId: string }): Promise<boolean>;
    /** The two answers above, loaded once for a batch of rows read by a caller with an `app_id` and a user. */
    batch(ask: AccessAsk & { appId: string; userId: string; rows: readonly StrictOwnerHoldRow[] }): Promise<StrictOwnerHoldBatch>;
  };
  /**
   * What a caller may do with an installed row. REPLACES: for a row `isInstallMemoryRow` selects, the answer is the
   * gate's answer and no other check runs (no platform role, no owner arm); the sets name the installed rows the gate's
   * own queries leave out.
   */
  installedRow: AccessRuleKey<'installed-row', readonly ['read', 'write', 'delete', 'list'], 'replaces'> & {
    /** Read: the whole audience of one installed row, unfenced (the row read gate reads `read`, and so does a write's response). */
    audience(ask: AccessAsk & { caller: InstalledRowCaller; row: InstalledRow }): Promise<InstalledRowAudience>;
    /**
     * Write and delete: the audience under the writer's fence, with the GraphQL request context (`ctx.db` is the client;
     * see "Client" above for the locks, `installWritePreflight` and `installWritePreview`).
     */
    fencedAudience(ask: { ctx: Context; row: InstalledRow }): Promise<InstalledRowAudience>;
    /** Read set: the installed rows this caller reads the content of. */
    readable(ask: AccessAsk & { caller: InstalledRowCaller }): Promise<readonly string[]>;
    /** List set: the installed rows whose record a listing shows this caller. */
    listable(ask: AccessAsk & { caller: InstalledRowCaller }): Promise<readonly string[]>;
  };
  /**
   * The memories a caller reaches through the `app_id`s it takes part in, and those `app_id`s. WIDENS: a memory in the
   * reach joins the access map and the App-derived set at its level; an `app_id` in the set admits the participant's
   * write at the place it is asked. A miss lets the gate's next check run.
   */
  appIdReach: AccessRuleKey<'any-row', readonly ['read', 'write', 'list', 'record'], 'widens'> & {
    /** Memory id → `READ_ONLY` or `READ_WRITE`: what the caller reaches through the Apps it takes part in (the App fold). */
    reach(ask: AccessAsk & { caller: AppIdCaller }): Promise<ReadonlyMap<string, string>>;
    /** The `app_id`s the caller takes part in, member rows included (a live, installed App). */
    participatingAppIds(ask: AccessAsk & { caller: AppIdCaller }): Promise<string[]>;
  };
  /**
   * The `app` rows that are a working memory (a Worker's) the caller holds or manages. WIDENS: a row in the set is read
   * and written at the place it is asked; a miss lets the gate's next check run.
   */
  workingMemoryReach: AccessRuleKey<'app-row', readonly ['read', 'write', 'list', 'record'], 'widens'> & {
    reach(ask: AccessAsk & { caller: WorkingMemoryCaller }): Promise<readonly string[]>;
  };
  /**
   * Whether the caller is a member of the person-owned App whose team space an `app` row is (not its owner). WIDENS: a
   * yes admits at the place it is asked; a no lets the gate's next check run.
   */
  personOwnedAppIdMembers: AccessRuleKey<'app-row', readonly ['read', 'write'], 'widens'> & {
    /** One row. With `hold` (the write's form) it keeps the rows it decided on `FOR SHARE` (see "Client" above). */
    isMember(ask: AccessAsk & { caller: AppIdCaller; row: AppIdMemberRow; hold?: boolean }): Promise<boolean>;
    /** The rows of `rows` it is a member for. */
    members(ask: AccessAsk & { caller: AppIdCaller; rows: readonly AppIdMemberRow[] }): Promise<ReadonlySet<string>>;
  };
  /**
   * The record gate's App-member fast path: the App of the caller's member row of an `app_id`, as far as the gate reads
   * it (its organization), or null when the caller holds no such row. WIDENS: the gate admits the record when the row
   * sits in that App's tenant (its own comparison); a null lets its next check run.
   */
  appIdMemberRecord: AccessRuleKey<'any-row', readonly ['record'], 'widens'> & {
    memberApp(ask: AccessAsk & { userId: string; appId: string }): Promise<{ organizationId: string | null } | null>;
  };
  /**
   * Not a rule (no key): before a transaction writes or deletes memories, the locks the authority of `installedRow` and
   * `definitionManagers` rests on. Effects only, in the transaction it is handed; answers nothing the gate reads.
   */
  writeAuthorityLocks: {
    /** One memory: the first statements of the transaction, before any memory, node or loc row. */
    first(ask: { tx: Prisma.TransactionClient; ctx: Context; memoryId: string }): Promise<void>;
    /** Several memories: every anchor of the set in one ordered acquisition, then `first` for each. */
    allFirst(ask: { tx: Prisma.TransactionClient; ctx: Context; memoryIds: readonly string[] }): Promise<void>;
    /** The anchors `first` would take for this memory, for a door that passes them to its own ordered acquisition. A read. */
    anchors(ask: { db: Pick<PrismaClient, 'memory' | 'app' | 'agent'>; caller: Pick<Context, 'userId'>; memoryId: string }): Promise<AuthorityAnchor[]>;
  };
}

export interface CoreNeeds {
  beforeMemoryRemoved: (tx: Prisma.TransactionClient, removal: MemoryRemoval) => Promise<void>;
  /** Runs in the door's transaction, under the memory row's lock; the filler throws its own refusal or returns. */
  beforeMemoryReconfigured: (tx: Prisma.TransactionClient, reconfiguration: MemoryReconfiguration) => Promise<void>;
  /** The families the modules above own, in the order they are asked. Answers at once; called on every door. */
  ownedNodeFamilies: () => readonly OwnedNodeFamily[];

  // Effects: see "What follows `core`'s own work" above.
  /** Nodes a caller read or wrote, on the outer client, after the work; not awaited, returns at once, never throws. */
  nodesUsed: Several<(db: PrismaClient, use: NodeUse, nodes: readonly NodeRef[], user: NodeUser) => void>;
  /** A committed move, on the outer client, after the commit; its promise is not awaited and must never reject. */
  nodesMoved: Several<(db: PrismaClient, move: NodesMoved) => Promise<void>>;
  /** One node's embedding spend, after its marker cleared; awaited, and must resolve (its answer is not read). */
  embeddingSpent: (db: PrismaClient, spend: EmbeddingSpend) => Promise<unknown>;
  /** An App key's call to a door, run once by the filler and recorded apart from it; the call's answer and error unchanged. */
  recordedCall: RecordedCall;

  // An answer: see "What a URN can name" above.
  /** The kinds of thing a URN can name that the filler's module owns. Answers at once; asked on every read of a kind. */
  urnKinds: Several<() => readonly UrnKind[]>;

  // An answer: see "Which data fields everyone in a memory shares" above.
  /** The flat `data` fields the definition behind `memory` declares shared by everyone; awaited. Default: none. */
  sharedDataFields: (db: PrismaClient, memory: DataHostMemory) => Promise<ReadonlySet<string>>;

  // An answer the gate asks: see "Who may read or write a memory" above.
  /** The access rules a module above answers for `core`'s memory gate. Answers at once; read wherever the gate asks a rule. */
  memoryAccessRules: () => MemoryAccessRules;
}

export const coreNeeds = defineNeeds<CoreNeeds>('core', {
  beforeMemoryRemoved: { required: true },
  beforeMemoryReconfigured: { required: true },
  ownedNodeFamilies: { required: true },
  nodesUsed: { several: true },
  nodesMoved: { several: true },
  embeddingSpent: { otherwise: () => Promise.resolve() },
  recordedCall: { otherwise: (_db, _caller, _use, call) => call() },
  urnKinds: { several: true },
  sharedDataFields: { otherwise: () => Promise.resolve(new Set<string>()) },
  memoryAccessRules: { required: true },
});
