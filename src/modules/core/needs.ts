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
 * ## What can own a scope or a template (an answer)
 *
 * A scope (`lib/scopes.ts`) and a memory config template (`api/graphql/schema/resolvers.memoryConfigTemplate.ts`) are
 * `core`'s rows, and each has exactly one owner. `core` keeps the owners it answers itself (`lib/ownerKinds.ts`,
 * `CORE_OWNER_WORDS`: an organization, a person, this server) and the owner COLUMNS of both tables. Any other owner (an
 * App or an Agent in a full server) is of a kind a module above registers here, and `core`'s doors ask the register,
 * by the kind's word (the value of `ScopeOwnerType` / `MemoryConfigTemplateOwnerType`) or by the column it fills
 * (`OWNER_COLUMNS`). One column, `CONTEXT_COLUMN` (`appId`), also names a CONTEXT: the owner a request's `appId` (a
 * credential's or a selection) names, in which a scope name is resolved and whose memories the built-in `app` view lists.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `ownerKinds` (several) | Which kinds of owner of a scope or a template do the modules above own, and what does each answer about its owners for a caller? | `platform` (`APP` on `appId`: a scope's owner, a template's owner and the context; then `AGENT` on `agentId`: a scope's owner) | Nothing but `core`'s own owners: see below. |
 *
 * **What an empty slot, and a missing kind, answer.** Never more than a full server answers, and with no new existence
 * oracle:
 * - A row whose owner column no kind claims is nobody's: no read, list, update, delete, search, session restore or
 *   trigger admits it (a full server never stores one, since only the kinds' own doors write those columns).
 * - A request that names an owner of no registered kind is refused before any read, with the text it was always
 *   refused with for a word the API does not know (`Unknown ownerType "X".`, `field: ownerType`; the scope and template
 *   filters, `createMemoryConfigTemplate`), or for `createScope`'s owner field with `Unknown owner kind "<field>".`,
 *   which names the field and never the value, after the one-owner check.
 * - A context argument (`scopes(filter.appRef)`, `scopeExplain(appRef)`, a search's `appRef`) answers as a context
 *   that does not exist: the empty page, the null, no context. A credential with no user reaches no scope at all when no
 *   context kind is registered. The `app` view lists nothing, labelled with the id it was asked for.
 * - A run's snapshot whose word no kind claims reads its owner's URN as an organization's (null), as it always has for a
 *   word it did not know.
 * The slot is not required; a process that never loaded the composition is refused at the read (`NeedsNotComposedError`).
 *
 * **What a kind can rely on, and must keep to:**
 * - A word and a column are claimed once; a kind may not claim a word of `CORE_OWNER_WORDS`; only the kind of
 *   `CONTEXT_COLUMN` may have `context`. Each is refused with `OwnerKindTakenError`, which names what was claimed and
 *   both claimants: at the composition's start and at every read, so which kind answers is never decided by load order.
 * - **Order.** `core` asks the kinds where it asks every kind (the readable list, the organization view, the managed
 *   list) in the order they were registered, after its own owners, and each member at the place in the door's order
 *   of checks where the door read the owner before the register (#6153): `ownerForWrite` after `createScope`'s writer,
 *   name and one-owner checks and before its memory refs; `template.manages` before any write and again inside the
 *   write's transaction after its last lock wait; `lockLive` after the organization's default-saves lock and before the
 *   rule references' locks.
 * - **Client.** Each member reads with the client it is handed (`ask.ctx.db`, `ask.db`, `ask.tx`), which is the
 *   transaction client where the door holds one: the template write's recheck hands a context whose `db` is the
 *   transaction (with the request caches stripped), `lockLive` the transaction itself, and a trigger's scope check the
 *   caller's transaction context.
 * - **Locks.** Only `template.lockLive` takes locks (`FOR SHARE`, on `ask.tx`); every other member only reads. No member
 *   writes.
 * - **Answers.** A member answers a value, never a refusal: every refusal, its code and its text are `core`'s
 *   (`manages: false` is the door's `Forbidden`, `reads: false` its not-found). The exceptions are the two that resolve a
 *   reference, `resolve` and `scope.ownerForWrite`: a reference that names nothing throws the kind's typed not-found
 *   (recognised by `refNamesNothing(e, { ambiguousNamesNothing: true })`), which the door folds or hands on unchanged as
 *   it always has. What a member throws otherwise is a fault and reaches the caller unchanged.
 * - **Where.** `readableWhere`, `inOrganizationWhere` and `managedWhere` answer Prisma filters over `core`'s `scopes` and
 *   `memory_config_templates`; null is "none".
 * - **Memo.** A member keeps nothing between calls. The kinds list answers at once (`ownerKinds()` is read on every
 *   door); the members are awaited, and may load their module on the call.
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
 * App whose team space a row is, whether it holds a member row of a row's `app_id`, which locks a write's authority
 * rests on, what the callers with no user reach: an App-key session bound to its memory, an App's signed read and
 * write grants, an App key's own App's memories, and the personal App key of a person's App; and who opens a `system`
 * row's record.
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
 * | `definitionManagers` | a `system` row | write, read, record | widens | the write gates' arms for a `system` row (MCP `canWriteToMemory`, GraphQL `requireMemoryWriteAccess`), the org-readable set (`getOrgReadableMemoryIds`); and (`definitions`, #6715) where the platform role's shortcut skips an Agent's instructions: the row read gate (`canReadMemoryRow`, point and batch), MCP `canWriteToMemory` and both branches of `requireMemoryWriteAccess` |
 * | `strictOwnerHold` | a personal or private row | read, write | narrows | MCP `canWriteToMemory` and the row read gate (`canReadMemoryRow`, point and batch), after the call's `app_id` is fixed |
 * | `installedRow` | an installed row (`isInstallMemoryRow`) | read, write, delete, list | replaces | the row read gate (`canReadMemoryRow`), the MCP access map (`getMemoryAccess`), the GraphQL readable set (`getAccessibleMemoryIds`), both branches of `requireMemoryWriteAccess`, `requireMemoryDeleteAccess`, the `Query.memories` listing, and a write's response (`concealWriteBeyondRead`) |
 * | `appIdReach` | any row | read, write, list, record | widens | the MCP access map (`getMemoryAccess`: the reach, and the `app` rows a participant writes), MCP `canWriteToMemory` for an `app` row, a write refusal's hint (`explainWriteRefusal`), and the GraphQL App-derived set (`appDerivedMemoryIds`, read by `getAccessibleMemoryIds` and so by the record gate) |
 * | `workingMemoryReach` | an `app` row | read, write, list, record | widens | the MCP access map, MCP `canWriteToMemory` (a person-owned row, and an organization's working memory), the row read gate (`canReadMemoryRow`, point and batch: `filterReadableMemoryIds`), the GraphQL App-derived set, and the platform-administrator branch of the GraphQL readable set |
 * | `personOwnedAppIdMembers` | an `app` row | read, write | widens | the person-owned branch of MCP `canWriteToMemory` (with the write's hold) and of the row read gate, and the `app` rows a participant writes in the MCP access map |
 * | `appIdMemberRecord` | any row | record | widens | the App-member fast path of the record gate (`canReadMemoryRecord`), before its tenant comparison |
 * | `boundSessionReach` | any row | read, write, list, record | replaces | for a caller with an App and a session and no user: the MCP access map (`getMemoryAccess`), MCP `canWriteToMemory`, and the GraphQL readable set (`getAccessibleMemoryIds`, its first branch) |
 * | `readGrantReach` | any row | read, list, record | widens | the row read gate (`canReadMemoryRow`, point and batch), the GraphQL readable set and record gate (`canReadMemoryRecord`), the App key's `Query.memories` listing, and the branch detail of GraphQL `nodeBranchScopes` and of MCP's branch read (`core/mcp/branchRead.ts`, which `readProjection.ts` asks inside its read transaction); and, advisory (no gate: its answer decides no read or write), `reachesAnyone`, asked by the task-visibility warning (`taskMemoryCoversTargetReaders`): a yes makes the warning say containment is unproven |
 * | `runWriteGrant` | any row | write | widens | MCP `canWriteToMemory`, for a write that names its destination (core's `opts.destination &&` guard stays in front of it) |
 * | `ownAppIdMemory` | an `app` row | read, list | widens | the row read gate (point and batch, after its own pre-check `mayBe`), and the App key's `Query.memories` listing |
 * | `personalKeyReach` | a personal or private row (it names personal rows only) | read, list, record | widens | the row read gate (point and batch), the MCP list (`getAccessibleMemoryIds`), the GraphQL readable set and record gate, and the App key's `Query.memories` listing |
 * | `systemRecordAudience` | a `system` row | record | replaces | the record gate (`canReadMemoryRecord`), for a `system` row, at its two places: a person's own session on an install memory, and a person with no session, no impersonation and no run (a list asks it with one memo, `batch`, built from the list's caller) |
 *
 * One member of the record is not a rule but a fence, and carries no key: `writeAuthorityLocks`. A door asks it as the
 * first statements of a transaction that will write or delete a memory (the memory delete, the node restore, the node
 * write doors), or for the anchors it passes to `withAuthorizedMemoryTx` (the content validation report), so that the
 * locks the authority of `installedRow` and `definitionManagers` rests on are taken before any memory, node or loc row
 * (the order of the authority-anchor protocol). It answers no question and changes no answer; it orders a write after a
 * revoker that won. One asker is not a write door: a signature's decline and completion. Through the ceremony
 * (`core/lib/signing/requestCeremony.ts`) they ask `anchors` for the signer and the node's memory and hand the set to
 * the ceremony's spend (`auth`'s `spendSigningCeremonyInTransaction`), which takes it shared in ONE ordered acquisition
 * with the signer's user anchor exclusive, before the ceremony row; then `requireSigner` (`core/lib/signing/requests.ts`)
 * asks `first` as its first statement, which re-acquires those anchors (already held) and takes their rows, before the
 * request's node row and before the signer check. So the signer check of an Agent's system memory or an App's install
 * memory is ordered after a demotion or a deletion that won, and the anchors are never taken user-first, which a
 * revoker taking the Agent or App and then the user could cycle with (#6153).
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
 *   the gate's sets where the gate's own queries leave installed rows out. `systemRecordAudience` is asked for a `system`
 *   row at the two places the record gate's own tests select; its no is the gate's no (no organization fast path, no
 *   platform-administrator shortcut runs after it).
 * - Registration order decides nothing: there is one provider, and `core` fixes where each member is asked.
 *
 * **What a filler can rely on, and must keep to:**
 * - **Where asked.** `core` asks each member at the place where its gate called the function the member holds, with
 *   the same arguments, so the order of the gate's checks is `core`'s code.
 * - **Client.** A member reads with `ask.db` and nothing else: the client the gate holds, which may be a transaction
 *   client (a write's recheck inside its transaction, after `definitionManagers`' authority is locked; the read
 *   transaction of `readProjection.ts`, for `readGrantReach.reachDetail`). It opens no transaction and writes nothing.
 *   Four members take locks, and only these: `installedRow.fencedAudience`, `writeAuthorityLocks`,
 *   `personOwnedAppIdMembers.isMember` asked with `hold` (the write's form: on a transaction client it keeps the App and
 *   member rows it decided on `FOR SHARE` to the commit), and `runWriteGrant.admits`, which is asked in the writer's
 *   transaction and takes `FOR SHARE` on the App, the memory, the grants it counts and their givers' rows (their user
 *   and organization member rows) before it decides. `fencedAudience` is handed the
 *   GraphQL request context and reads with its `ctx.db`: on a transaction client (a client with no `$transaction`) it
 *   takes the authority locks of the row `FOR SHARE` before it decides; on the pooled client it takes none, and its
 *   write answer counts only when the context says
 *   `installWritePreflight` (a door that rechecks inside its own transaction), or the context says
 *   `installWritePreview` (a plan, which reserves nothing). `writeAuthorityLocks.first` and `allFirst` lock on the
 *   transaction they are handed; `anchors` only reads. The members of S6 take no lock: `systemRecordAudience.opens`
 *   and `readGrantReach.reachesAnyone` only read, and `systemRecordAudience.batch` reads nothing.
 * - **Answers.** A member answers a value and never a refusal: every refusal and its code are the gate's. What it
 *   throws is a fault and reaches the gate's caller unchanged.
 * - **Memo.** A member keeps nothing between calls. A batch's answers live in what `batch` returns, which `core` keeps
 *   for that one batch; so does the memo `systemRecordAudience.batch` returns, which is opaque to `core` and bound to the
 *   caller it was built from (the same object: asked with another caller, `opens` throws, a fault). `core`'s request memos stay where they are (`*Cache` keys of the request context, which
 *   `withoutRequestCaches` strips); a filler that memoized elsewhere would make a fresh recheck replay a stale answer.
 * - **Answers at once.** `memoryAccessRules()` answers the record at once (it is read on every gate call), and so do
 *   the answers a `batch` returns (they are asked per row), `ownAppIdMemory.mayBe` (a pre-check on a loaded row) and
 *   `systemRecordAudience.batch` (built at a list's first `system` row, where the gate held it at once before). The other members are awaited, and may load their module
 *   on the call.
 *
 * ## What a module above writes inside `core`'s memory doors (hooks that write; required)
 *
 * When `core` encrypts a memory, or promotes an anonymous memory to its user as an encrypted one, a module above may
 * keep rows of its own beside the memory's nodes that were written in plaintext and must be sealed or cleared in the
 * SAME transaction, so that the memory is never encrypted while one of them is left readable; a row it cannot seal
 * refuses the change. When `core` changes a memory's visibility, a module above may hold rows that the old visibility
 * justified and the new one does not, and may refuse the change. `core` declares the moments; the module above fills
 * them. The owner's ruling (Holger, 2026-12-12, Q3 of #6153: "A"): a hook may write its own module's rows inside
 * `core`'s transaction, and each such hook states what it writes and which locks it takes. Until #6153 the doors called
 * `platform` directly; the statements, their order, their client and their locks are the same
 * (`src/composition/test/memoryChangePins6153.test.ts` holds each door to a recording made before the cut). The
 * functions the doors call are in `lib/memoryChangeHooks.ts`.
 *
 * | Slot | The moment | Client | What `core` holds then | Filled by |
 * |---|---|---|---|---|
 * | `memoryEncryptedOnPromotion` | `linkMemoryToUser` promotes an anonymous memory with a key: after `core` encrypted every live node, before it mints the new URN | the promotion's transaction | the user row `FOR SHARE`, the memory row `FOR UPDATE`, every live node of the memory `FOR UPDATE` (in id order) | `platform` (the state and the stored answers of the memory's chats) |
 * | `memoryNodeEncrypted` | `encryptMemory` converts one node: after `core` sealed the node's reconciliation snapshot, before it encrypts the node's own fields | that node's conversion transaction | the memory row `FOR SHARE` (its authority and key checked again), the node row `FOR UPDATE` | `platform` (the same, for a chat whose root is this node) |
 * | `memoryEncryptionHeldBack` | Either door ends with rows a module above held back: `encryptMemory` after all its passes and its history passes (after the bare history refusal, which wins); the promotion right after `memoryEncryptedOnPromotion` answered | none at `encryptMemory`; at the promotion it runs inside the promotion's transaction | at the promotion, the promotion's locks | `platform` (the content-free `ENCRYPTION_INCOMPLETE` of #3575) |
 * | `beforeMemoryVisibilityChange` | `updateMemory` names a visibility: after the class guards of the visibility, before the `maxRevCount` guard and before the transaction | the request's client | nothing | `platform` (a PUBLIC Agent of the memory's own tenant that refers to it) |
 * | `memoryVisibilityChanged` | `updateMemory` named a visibility: in its transaction, right after `core` wrote the memory row | the update's transaction | the memory row `FOR UPDATE` | `platform` (the same check again, then the Agent references the new visibility no longer justifies) |
 *
 * **Why these are slots of their own and not members of `beforeMemoryReconfigured`.** That slot's filler "takes no
 * lock of its own and writes nothing", runs before the write and is asked once, in the flip transaction of a first
 * encryption. These fillers write and lock, run at other moments (each node's conversion, the promotion, after the
 * passes, after the visibility write) and the promotion never asks that slot. Folding them in would break its promise,
 * so it keeps it, and so does `beforeMemoryRemoved`.
 *
 * **Why an empty slot refuses.** Each filler either refuses (rows that cannot be sealed; a visibility the module's rule
 * forbids) or keeps the module's rows consistent with `core`'s change (no plaintext left in an encrypted memory; no
 * reference left that only a PUBLIC memory justified). An absent module must not mean an absent check, so a composition
 * that fills nothing does not start, and the doors throw (`NeedsUnfilledError`). A composition with no module above
 * `core` fills each on purpose with a filler that does nothing, because it has no such rows
 * (`src/composition/memoryOnlyMemoryChanges.ts`): it holds nothing back, rewrites nothing, refuses nothing.
 *
 * **What a filler can rely on, and must keep to:**
 * - **Client and transaction.** It runs on the client it is handed, and only on it: the door's own transaction where the
 *   table says so (it never opens a transaction and never commits; a throw rolls the door's whole transaction back),
 *   the request's client for `beforeMemoryVisibilityChange`, none for `memoryEncryptionHeldBack`.
 * - **What it may write: its own module's rows only**, and only these. `memoryEncryptedOnPromotion` and
 *   `memoryNodeEncrypted` may rewrite the rows the module keeps beside the memory's nodes (for `platform`:
 *   `chat_root_engine_states.state`, sealed under the key; `chat_turns.result`, a plaintext answer set to null), never
 *   a node, a revision or the memory. `memoryVisibilityChanged` may soft-delete the module's references to the memory
 *   (for `platform`: `agent_memory_items.deleted_at` and `deleted_by`, stamped with `actor`). The other two write nothing.
 * - **Which locks it takes.** Besides the row locks of its own updates: `memoryEncryptedOnPromotion` takes `FOR UPDATE`
 *   on the node row of each node it is about to rewrite rows for, in node id order, before it reads that node's memory
 *   again and skips one that has left the memory (these include tombstoned nodes, which `core` did not lock; the live
 *   ones are already `core`'s, so it waits on nobody for them). The other four take no lock of their own.
 * - **Answers.** `memoryEncryptedOnPromotion` answers the node ids whose rows it held back (could not seal and left as
 *   they were); `core` then asks `memoryEncryptionHeldBack` when there is one. `memoryNodeEncrypted` answers
 *   `{ heldBack, converted }`: `heldBack` adds the node to the pass's held set (the last pass's set is what `core`
 *   reports), `converted` says a row was rewritten and counts as the pass's progress where the node's own fields
 *   needed none. `memoryEncryptionHeldBack` is handed the facts `core` collected (the memory, the door, the held node
 *   ids, whether a full pass found nothing to convert, whether progress was committed) and THROWS its refusal; were it
 *   to return, `core` throws an error of its own, so the door never ends as complete with rows held back. The
 *   visibility fillers return, or throw their refusal.
 * - **A refusal is the filler's own thrown error** and reaches the door's caller unchanged; `core` adds no handling.
 * - A process that reads a slot without having loaded the composition is refused (`NeedsNotComposedError`).
 *
 * ## Who is acting on an `app` row, for an act of `core`'s (required; it takes locks and writes)
 *
 * `core` keeps the switch of an asset's public link (`lib/asset/publicLink.ts`, cor:dmo:060:15) and decides it for every
 * memory class itself, but for an asset in an `app` row the one who may switch it is whoever manages the row's App, as a
 * person, or a worker of theirs acting on their instruction (an instructed act, cor:dmo:050:12), judged on its holder.
 * Who manages an App, which instruction holds, and the record of an instructed act are a module above's. `core` asks
 * them through one record, in its own words, at the places its door calls them (the owner's ruling "A" on #6153: `core`
 * keeps the switch and asks one required slot for the App case; and "Q3: A": a module above may write its own rows inside
 * `core`'s transaction through a slot that states what it writes and which locks it takes).
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `appRowActs` | Who is acting on this `app` row's App (a person, an instructed worker, or nobody), the locks that answer rests on, and the record of an instructed act. | the composition, from `platform` (who acts, and the locks) and `proj` (the record), under the name `platform+proj` | **Refused.** The slot is required: the server does not start, and every switch of an asset's link in an `app` row throws (`NeedsUnfilledError`). |
 *
 * **Why an empty slot refuses.** The answer keeps people out: an `app` row's link is switched only by whoever the
 * module above admits. A composition that has not said who that is must not answer as if anyone, or no one, did. A
 * server composed without the modules above fills it on purpose with "nobody manages an `app` row's link"
 * (`src/composition/memoryOnlyAppRowActs.ts`): `admit` answers nobody, the locks take nothing, the record writes nothing.
 *
 * **Its own entry, not a member of `memoryAccessRules`:** those members write nothing and answer a value the memory gate
 * combines by a fixed effect; this record is asked by one door, answers WHO acts (an admission the door carries into its
 * write and has judged again), and one member writes.
 *
 * **What a filler can rely on, and must keep to** ({@link AppRowActs}, per member):
 * - **Where asked.** `core` asks each member at the place its door called the module above before the slot, with the
 *   same arguments and the same client, and keeps every condition around the call and every check before it (the row is
 *   live, unencrypted, not a session's, a worker's or an install memory, and its App is live and installed). The order
 *   of the door's statements is `core`'s code.
 * - **Answers.** `admit` answers an admission (`core`'s own type, `lib/auth/actInstruction.ts`) or null; never a
 *   refusal. `core` turns null into its own refusal. The other members answer nothing.
 * - **Faults.** What a member throws reaches the door's caller unchanged; inside the transaction it also rolls the
 *   transaction back, with everything written in it.
 * - **Memo.** A member keeps nothing between calls.
 * - **Answers at once.** `appRowActs()` answers the record at once; its members are awaited, and may load their module on
 *   the call.
 *
 * ## Which Git source and branches a memory may be given (an answer, required)
 *
 * A memory's row has three fields that say where it is mirrored: `source` (the repository) and `readBranch` and
 * `writeBranch`. They are `core`'s columns, and `core`'s doors `createMemory` and `updateMemory` write them, but what
 * a valid value is belongs to the integration that uses them: the values reach `git` as a remote address and as
 * arguments, so the check is that integration's security guard and names its host. The owner's ruling (Holger,
 * 2026-12-13, turns 193 and 194 of the design discussion: "I want as little integration logic as possible in the
 * core"; "B"): the integration keeps the check and `core` asks it. Until then the doors called `tools/gh` directly; the
 * answers are the same, word for word (`src/composition/test/memoryGitFields6153.test.ts` holds both doors to a
 * recording made before the cut). The function the doors call is in `lib/memoryGitFields.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `memoryGitFields` | A caller is about to write these values into a memory's Git fields: may each be stored? | `tools/gh` (a GitHub repository address; a branch name `git` cannot read as an option) | **Refused.** The slot is required: the server does not start, and the two doors throw (`NeedsUnfilledError`). |
 *
 * **Why an empty slot refuses.** The check keeps an address and an argument away from `git`: an absent module must not
 * mean an absent check, or a value nobody judged would be stored and a later composition with the integration would
 * read it. A server composed without a Git integration fills the slot on purpose with "no value may be stored"
 * (`src/composition/memoryOnlyGitFields.ts`): nothing there could use one. Clearing a field, or leaving it out, is
 * always admitted there.
 *
 * **What the filler can rely on, and must keep to:**
 * - **Where asked.** By `createMemory` and `updateMemory`, before either opens its transaction, at the place they
 *   called the integration before, after the door's own argument guards. Asked once with `source` alone, then once
 *   with the two branches: the order of the two refusals is the doors'.
 * - **The values are the caller's, as sent.** A key left out (or `undefined`) is not being written; `null` clears the
 *   field. The filler judges only the keys it is given, `source` first, then `readBranch`, then `writeBranch`, and
 *   answers the first refusal.
 * - **Answers at once, reads and writes nothing, takes no lock.** It is given no client.
 * - **Answers** null when every given value may be stored, or the refusal of one: the field and the words for the
 *   caller. Never throws a refusal: `core` turns the answer into its own typed error (`INVALID_MEMORY_SOURCE` for the
 *   source, `INVALID_GIT_BRANCH` for a branch), so the codes stay the doors'. A fault it throws reaches the caller
 *   unchanged.
 * - It is the check at the door only. The integration checks the stored values again wherever it uses them, because a
 *   row can arrive by another way (a migration, a restore, a direct write).
 * - A process that reads the slot without having loaded the composition is refused (`NeedsNotComposedError`).
 *
 * ## Which errors are a caller's refusal (an answer, required)
 *
 * A refusal a caller may read in full, its code and its text, and a server fault it may not (#1789, cor:api:260:01), are told
 * apart by the class of the error: `formatGraphQLError`, `isTrustedRefusal` and `isExpectedClientError`
 * (`api/graphql/formatError.ts`) at the GraphQL boundary, and `toolErrorResult` and `withToolErrorBoundary`
 * (`mcp/toolError.ts`) at the MCP one. The classes belong to every module (`platform`'s template depth, `proj`'s team read
 * budget, `fed`'s federation refusal, `tools/gh`'s Git failure), so `core` cannot list them and declares two slots instead
 * (#6871; Holger's blanket ruling for slots that carry existing behaviour byte-identically, QOS = A, 2026-12-16). The
 * functions moved down from the composition word for word; the modules' MCP tools import them from here.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `clientErrorMappings` | The ordered list of the classes of error that are a caller's refusal: for each, its code, its extensions, its fixed text if it has one, and whether Sentry skips it. | the composition (`composition/api/graphql/clientErrorMappings.ts`) | **Refused.** The slot is required: the server does not start, and every read of the list throws (`NeedsUnfilledError`). |
 * | `toolRefusal` | Is this error a refusal that an MCP tool answers in a form of its own that `core` cannot build: a superseded session, a federated URN, an `args` nesting past the limit? | the composition (`composition/mcp/toolRefusals.ts`, over `platform` and `fed`) | **Refused.** The slot is required: the server does not start, and every MCP tool error that reaches it throws (`NeedsUnfilledError`). |
 *
 * **Why an empty slot refuses.** `isTrustedRefusal` trusts a `GraphQLError` that carries a code of its own, so an entry
 * that is missing does not simply conceal a class: `AuthStoreBusyError` would answer with its thrown text instead of its
 * fixed one. A class that is mapped but absent from the list answers as a fault, and a refusal a caller should read is
 * reported as one. An absent list must not mean an empty list, so the slot is required and no deployment runs without it.
 *
 * **What the filler can rely on, and must keep to:**
 * - **Order.** The mappings are tried in the order given and the first match answers. The composition's list is the list
 *   that `formatError.ts` held before the move, in the same order; `clientErrorMappings6871.test.ts` pins every entry's
 *   class, order, code, fixed text and Sentry column.
 * - **Answers at once, reads and writes nothing.** Both slots are read on every error; neither takes a client.
 * - **Each entry states its Sentry column** (`silenceInSentry`), so adding a mapping forces the question.
 * - `toolRefusal` answers null for an error that is none of its three, and `core` goes on to its own classes.
 *
 * ## What a memory inherits (an answer the node reads ask; optional)
 *
 * An Agent that extends another reads the base's nodes in its own system memory, live and under the base's addresses,
 * marked as inherited (cor:dmo:050:14). Which memory inherits from which, and which of a base's nodes pass down (never
 * its boot prompt, never a comment, never a node the child overrides at the same loc), is the Agent side's: it reads
 * `agents`. `core`'s node reads (`findNodes`, `node`, `nodeBatch`, `memoryLocSegments`, the MCP read projection) only
 * ask. The owner's ruling (Holger, 2026-12-13, turn 201 of the design discussion): "Yes" to the hook, with a server
 * without the Agent side reading exactly the memory's own nodes. The functions the reads call are in
 * `lib/memoryInheritance.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `memoryInheritance` (one, optional) | A record of five answers about what the requested memories inherit (below). | `platform` (an Agent's base chain: `platform/lib/agentBaseInheritance.ts` over `effectiveSystemMemory.ts`) | Its stated default, `NO_INHERITANCE`: nothing is inherited. |
 *
 * **Why "nothing is inherited" is the default, and not a refusal.** Every answer only WIDENS a read that `core` has
 * already gated: the scope gains the bases' memories, a loc with no node of the memory's own resolves to a base's, an
 * inherited row passes its re-check, an inherited node shows its edges. With the default a read sees the requested
 * memories' own nodes and no others, which is what a full server shows for a memory no Agent holds, or whose Agent
 * extends nothing. No row is ever marked inherited, so the three answers that are asked only about an inherited row
 * (`stillInherited`, `inheritedEdges`, and `retainEffective` past its first line) are never reached; their defaults
 * are the narrow ones all the same (not inherited; no edges; the rows as given). A process that never loaded the
 * composition is refused at the read.
 *
 * **What the filler can rely on, and must keep to:**
 * - It is called with the client the asking read holds: the request's client, or the transaction client of a
 *   reconciled read (`stillInherited` inside `nodeBatch`'s per-row read). It only reads.
 * - **The caller has already gated the requested memories.** The filler widens them by exactly what reading them
 *   through their bases shows, nothing more, and judges nobody's access: `inheritedEdges` is handed the read's own
 *   `canReadMemory` for the endpoints that lie outside the chain.
 * - `effectiveScope` returns the array it was given, untouched, when nothing widens it.
 * - `inheritedNodeAtLoc` answers only a node that is INHERITED at the loc (with the base it comes from and `via`, the
 *   memory asked about); it answers null when the memory holds its own node there, or none passes down. `core` reads
 *   the memory's own node itself.
 * - `retainEffective` keeps the order of the rows, passes every row of a requested memory untouched, and stamps
 *   `inheritedFrom` (with `via`) on each inherited row it keeps.
 * - What it throws reaches the caller.
 *
 * ## Which keys of a node's properties merge member by member (an answer; optional)
 *
 * A patch of a node's `properties` replaces each top-level key whole (`updateNodeProperties`, and the task door's
 * update when it is asked to merge). A key whose value is nested by the contract of the feature that owns it is the
 * exception: its object patch is applied as a JSON Merge Patch, so a client that writes one member keeps the others
 * (#1227, #1291). `core` owns the merge (`lib/propertiesPatch.ts`); which keys take it is the owning feature's. The
 * owner's ruling (Holger, 2026-12-14, design discussion): "B", the core owns the general merge and asks which keys
 * merge member by member, and a server without the Agent side merges no key that way.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `mergedPropertyKeys` (one, optional) | Which top-level keys of a node's `properties` are merged member by member when an object patches them? | `platform` (`exports`, the skill exports of a task, an object keyed by host: `platform/lib/skilldoc/exportsMerge.ts`) | Its stated default, `NO_MERGED_KEYS`: no key. |
 *
 * **Why "no key" is the default, and not a refusal.** The answer changes only how a patch the door has already
 * admitted is folded into the stored bag: for a named key, member by member; for every other key, whole. With the
 * default every key is replaced whole, which is the rule of the bag itself and what a full server does for every key
 * nobody names. Nothing is admitted, read or shown that would not be otherwise; a server with no feature above that
 * nests a key has no key to merge. A process that never loaded the composition is refused at the read.
 *
 * **What the filler can rely on, and must keep to:**
 * - It is asked inside the write's transaction, under the node's lock, and answers at once: it takes no argument,
 *   reads nothing and awaits nothing. The same keys for every node and every caller.
 * - It names keys only. `core` does the merge, and the merged bag passes every check the door runs on a bag (the
 *   reserved JSON keys, the kind's own validation, the memory's schema, the size ceiling), exactly as a replaced one.
 * - A named key merges only when the patch gives it an object; `null`, a scalar or an array replaces it, as for any key.
 *
 * ## What a task create adds for the Agent side (a record; optional)
 *
 * The task door's create (`createTaskNode`, and MCP `hadron_create_task`, which calls it) takes two extras in the same
 * call (#4864): `index`, which lists the new task in an Agent's task list (an edge to the node the Agent's
 * `tasksIndexRef` names, written with the node in the write's one transaction, cor:dmo:050:15), and `skill`, which
 * switches on the task's skill export (an enabled `exports.claudeSkill` block, judged by the skill lint). Both are the
 * Agent side's: they read `agents` and the skill declaration. `core`'s door only hands them on. The owner's ruling
 * (Holger, 2026-12-14, turn 205 of the design discussion): "A", a server without the Agent side refuses a create that
 * asks for either, so nobody believes a task was listed or exported. The functions the door calls are in
 * `lib/taskCreateExtras.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `taskCreateExtras` (one, optional) | A record of two answers: the edge that lists the new task in an Agent's task list, and the properties with the skill export switched on. | `platform` (`platform/lib/taskCreateExtras.ts` over `taskIndexEdge.ts`) | Its stated default, none: a create that sends `index` or `skill` is refused `TASK_EXTRA_UNAVAILABLE` and writes nothing. |
 *
 * **Why an empty slot refuses, though it is optional.** The two extras are requests the caller makes explicitly, and
 * each promises something the caller relies on (the task shows in the Agent's list; the host exports it as a skill). To
 * ignore one would be to answer success for a promise not kept. A create that sends neither (or sends them as null) is
 * never asked about and is the same on every server, so the server starts without a filler and loses nothing else.
 * A process that never loaded the composition is refused at the ask.
 *
 * **What the filler can rely on, and must keep to:**
 * - **Where asked.** Only by the task door's create, never by another kind's door. `withSkillExport` before the write
 *   (where the skill lint always ran, so its refusal is about the caller's own input and comes before the memory's
 *   gates); `indexEdge` inside the writer, after the memory's read and write gates, the task writer level and the
 *   existing-loc refusal, so none of its refusals tells a caller who may not write the memory anything about an Agent.
 *   The core's refusal for a missing filler comes at the same two places.
 * - **The inputs are the caller's, as sent**, with null treated as not sent; `indexEdge` gets the request's context and
 *   the memory the task is created in.
 * - `indexEdge` answers one inline edge (the target node's id and the edge's name); `core` writes it with the node in the
 *   write's transaction, so either both exist or neither. It reads only, on the request's client.
 * - `withSkillExport` answers the whole properties bag to store; the bag then passes every check the door runs on a bag.
 * - It throws its own refusals (typed GraphQL errors); what it throws reaches the caller unchanged, and nothing is written.
 *
 * ## Which parents a write adds above the node it writes (a record; optional)
 *
 * A write that adds a chatbot Agent's conversation, stage or prompt node also adds the empty container parents above it
 * (`conversations`, `prompts`, `prompts:<name>`; #5390), so a tree that shows a node only under its parent shows the
 * Agent's whole design. Which locs gain parents, in which memories, and what the parents hold is the chatbot side's:
 * it reads `agents` through the Agent's base chain. `core`'s writer only asks, and counts what it is told at the owner
 * limit. The owner's ruling (Holger, 2026-12-14, turn 207 of the design discussion): "yes", `core` asks the chatbot
 * side which parents to add, and a server without the chatbot side adds none and refuses nothing. The functions the
 * writer calls are in `lib/containerParents.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `containerParents` (one, optional) | A record of three answers: which parents a write of nodes at given locs must add in a memory, the adding of them, and the retrofit of one Agent's memory (#6885: `platform`'s Agent skeleton asks it). | `chatbot` (`chatbot/lib/containerParents.ts` over `chatbotAncestors.ts`) | Its stated default, `NO_CONTAINER_PARENTS`: no parent is added. |
 *
 * **Why "no parent" is the default, and not a refusal.** The caller never asks for a parent: it writes one node, and
 * the parents are a convenience of the feature whose nodes those are. With the default the write adds exactly the node
 * it names, which is what a full server does at every loc outside the chatbot families and in every memory that is not
 * an Agent's own. Nothing is refused that would be admitted otherwise; the owner limit counts the node alone. A process
 * that never loaded the composition is refused at the ask.
 *
 * **What the filler can rely on, and must keep to:**
 * - **Where asked.** By `core`'s writer, inside the write's transaction, only for a fresh insert or the revive of a
 *   tombstone (never an update of a live node), after the memory's gates and under the advisory keys of the written
 *   loc's strict ancestors, which are the only locs it may answer. `missing` is asked before the owner-limit check,
 *   which counts what it answers with the node; `create` is then handed exactly that answer, before the node is written.
 * - `missing` reads only, and answers locs that are strict ancestors of the given locs, none of them given, shallowest
 *   first and without duplicates; an empty list when the write adds no parent.
 * - `create` writes those parents and nothing else, and leaves a row another writer inserted at one of them in place.
 * - What either throws reaches the caller, and the write's transaction rolls back.
 *
 * ## Which tasks an Agent lists
 *
 * A node write may name the role task it followed (`lib/taskUsed.ts`, #6360), and a worker may name only a task in
 * its Agent's list. `core` holds tasks as runnable nodes; which of them an Agent lists is the Agent's definition,
 * which a module above owns.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `agentListsTask` (one, required) | Does this Agent's effective task list, under the list's own read gate, hold this node? | `platform` (`platform/lib/agentListsTask.ts` over the task list of cor:dmo:050:15) | **Refused.** The server does not start, and a write that asks throws `NeedsUnfilledError`. |
 *
 * It is a check, so an empty slot refuses (the reason under "Why an empty slot refuses"). The filler runs inside the
 * write's transaction and on it, after the authoring check and before the first write; it reads, takes no lock and
 * writes nothing. A caller who may not list the Agent's tasks is answered false, never an error.
 *
 * ## Where a write that names an App's install memory runs (a record; optional)
 *
 * `createNode` and `updateNode` (and MCP `hadron_create_node` / `hadron_update_node`, which call them) take
 * `install: { appRef, agentRef }` in place of `memoryRef`: the write goes into the App's install memory of that Agent,
 * the memory an App's manager customises the Agent in (#2044, cor:agt:040:06). Everything about that memory is the
 * App/Agent side's: who may write it (the App's participant and manager gates), the authority it is written under (the
 * App, the Agent and their tenant, held against the revokers), whether the Agent is installed and licensed, and the
 * memory's creation on the first customisation. `core`'s doors only hand the write over. The owner's ruling (Holger,
 * 2026-12-15, turn 209 of the design discussion): "A", `core` hands such a write to the App/Agent side through a slot,
 * and a server without that side refuses it. The function the doors call is in `lib/installTarget.ts`.
 *
 * | Slot | What `core` asks | Filled by | When nothing fills it |
 * |---|---|---|---|
 * | `installTarget` (one, optional) | A record of one answer: run a write against the install memory a target names, in the transaction that holds its authority, creating the memory first when asked to. | `platform` (`platform/lib/installTarget.ts` over `platform/api/graphql/schema/installMemory.ts`) | Its stated default, none: a write that names `install` is refused `INSTALL_TARGET_UNAVAILABLE` and writes nothing. |
 *
 * **Why an empty slot refuses, though it is optional.** The caller names a target explicitly, and there is no memory
 * the write could go to instead: to drop the target would write somewhere the caller did not ask, and to answer
 * success would be a write that never happened. A write that names a memory is never asked about and is the same on
 * every server, so the server starts without a filler and loses nothing else. A process that never loaded the
 * composition is refused at the ask.
 *
 * **What the filler can rely on, and must keep to:**
 * - **Where asked.** Only by the two doors, after their own shape refusals (`install` with `memoryRef`, or on an
 *   update with `ref`), before anything is read or written. `create: true` from `createNode`, `create: false` from
 *   `updateNode`. The core's refusal for a missing filler comes at the same place.
 * - **The target is the caller's, as sent.** The filler resolves it, runs its own gates, and throws its own refusals
 *   (typed GraphQL errors) before `work` is called; what it throws reaches the caller unchanged, and nothing is written.
 * - It calls `work` at most once, inside a transaction it holds, with that transaction, a context for it, and the
 *   install memory's id; with `create: false` it never creates the memory and refuses when there is none. The memory it
 *   creates and `work`'s writes commit or roll back together, so a refused write leaves no memory behind.
 * - It answers what `work` answered. `core`'s write runs every gate it runs for any memory inside `work`.
 */
import type { Edge, Node, Prisma, PrismaClient } from '../../generated/prisma/index.js';
import { defineNeeds, type Several } from '../../shared/lib/needs.js';
import type { EncryptionKey } from '../../shared/lib/crypto.js';
import type { V2UrnType } from '../../shared/lib/urn.js';
import type { AppKeyCaller } from '../auth/lib/auth/appKeyCaller.js';
import type { AuthContext } from '../auth/middleware/auth.js';
import type { MembershipReads } from '../auth/lib/auth/liveMemberships.js';
import type { AuthorityAnchor } from '../auth/lib/auth/authorityAnchors.js';
import type { Context } from './api/graphql/schema/resolvers.helpers.js';
import type { DataHostMemory } from './lib/memoryDataView.js';
import type { EffectiveScope, InheritedFrom } from './lib/inheritedFrom.js';
import type { OnlyMemoryIds } from './lib/auth/memoryIdScope.js';
import type { WriteDestination } from './lib/auth/writeDestination.js';
import type { ActAdmission, ActInstruction } from './lib/auth/actInstruction.js';
import type { ClientErrorMapping } from './lib/clientErrorMapping.js';
import type { ToolRefusalResult } from './mcp/toolError.js';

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
 * delete it. Who opens an installed row's RECORD is not asked here: the record gate (`canReadMemoryRecord`) asks
 * {@link MemoryAccessRules.systemRecordAudience}, as for every `system` row.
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

/** A memory's row as the App key's `Query.memories` listing loads it, with the `include` the listing hands over. */
export type KeyListingMemory<I extends Prisma.MemoryInclude> = Prisma.MemoryGetPayload<{ include: I }>;

/**
 * The App key's listing of its installed Agents' memories ({@link MemoryAccessRules.appIdReach}'s `keyListing`): the App's
 * owner (the listing's own tenant comparison reads it), and the memory of every item, in order, that the App's installed,
 * licensed, live Agents hold in a role that grants the App its memory.
 */
export interface AppKeyListing<I extends Prisma.MemoryInclude> {
  ownerUserId: string | null;
  memories: KeyListingMemory<I>[];
}

/** An App's read grants' reach, whole and by branch ({@link MemoryAccessRules.readGrantReach}'s `reachDetail`). */
export interface ReadGrantDetail {
  /** The memories read whole. */
  whole: ReadonlySet<string>;
  /** Memory id → the loc prefixes (branches) it is read under. */
  branches: ReadonlyMap<string, string[]>;
}

/** The caller as {@link MemoryAccessRules.systemRecordAudience} reads it: the GraphQL request's context. */
export interface SystemRecordCaller {
  userId?: string | null;
  roles?: readonly string[];
  impersonation?: { orgId: string } | null;
  clientId?: string | null;
}

declare const systemRecordMemoBrand: unique symbol;
/**
 * One list's memo of {@link MemoryAccessRules.systemRecordAudience}: opaque to `core`, which only keeps it for that list
 * and hands it back with every row. Why opaque: what is memoized (the caller's Apps, the managed definitions, each App's
 * fold) is `platform`'s grant data, and `core` reads only the yes or no; it must not learn `platform`'s grant types.
 */
export interface SystemRecordMemo {
  readonly [systemRecordMemoBrand]: true;
}

/** An `app` row as the row read gate loaded it, for {@link MemoryAccessRules.ownAppIdMemory}'s pre-check: `core`'s columns only. */
export interface OwnAppIdRow {
  class: string;
  appId: string | null;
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
    managed(ask: AccessAsk & {
      userId: string; onlyMemoryId?: OnlyMemoryIds; restrictToOrgId?: string;
      /** #7053: the request's own membership memo (`core` keeps it; the filler only reads memberships through it). */
      memberships?: MembershipReads;
    }): Promise<readonly string[]>;
    /**
     * #6715 (QMT A, QMX A; cor:dmo:050:13): which of these `system` rows hold an Agent's instructions, i.e. a live
     * Agent points at them, whoever owns it and whatever its tenant. The platform role's shortcut skips exactly these
     * rows (it neither reads nor writes an Agent's instructions) and still covers a `system` row no live Agent points at,
     * which is nobody's instructions. A record that cannot tell answers every row it is asked about (the narrower answer).
     */
    definitions(ask: AccessAsk & { memoryIds: readonly string[] }): Promise<readonly string[]>;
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
    /**
     * List: the App key's `Query.memories` listing of its installed Agents' memories, rows loaded with `include`; null when
     * the App is missing, deleted or uninstalled (the listing answers an empty page). The listing applies its own filters,
     * its tenant comparison and the record gate to each row.
     */
    keyListing<I extends Prisma.MemoryInclude>(ask: AccessAsk & { appId: string; include: I }): Promise<AppKeyListing<I> | null>;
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
   * What a caller with an App and a session and no user (an App key bound to a session) reaches: the session's memory
   * and the memories its Agent reaches. REPLACES: for a caller of that shape (the gate's own test) the answer is the
   * gate's answer; nothing after it runs.
   */
  boundSessionReach: AccessRuleKey<'any-row', readonly ['read', 'write', 'list', 'record'], 'replaces'> & {
    /** Record and list (GraphQL): the memory ids the session may reach. */
    ids(ask: AccessAsk & { appId: string; sessionId: string; caller: AuthContext }): Promise<readonly string[]>;
    /** Read and list (MCP): memory id → `READ_ONLY` or `READ_WRITE`, the session's own `app` memory the one it writes. */
    reach(ask: AccessAsk & { appId: string; sessionId: string; caller: AuthContext }): Promise<ReadonlyMap<string, string>>;
    /** Write: may the session write this memory (its own, and only while the session is the App's)? */
    writes(ask: AccessAsk & { appId: string; sessionId: string; caller: AuthContext; memoryId: string }): Promise<boolean>;
  };
  /**
   * What an App's signed `memory.read` grants let a pure App key or a userless run read. WIDENS: a memory in the reach
   * is read at the place it is asked; a branch admits the nodes under it only where the gate asks the detail.
   */
  readGrantReach: AccessRuleKey<'any-row', readonly ['read', 'list', 'record'], 'widens'> & {
    /** The memories read whole (of `onlyIds` among them, when given). */
    reach(ask: AccessAsk & { caller: AuthContext; onlyIds?: readonly string[] }): Promise<ReadonlySet<string>>;
    /** The memories read whole and the branches of the others (of `onlyIds` among them, when given). */
    reachDetail(ask: AccessAsk & { caller: AuthContext; onlyIds?: readonly string[] }): Promise<ReadGrantDetail>;
    /**
     * Advisory, not a gate (the task-visibility warning): does any App's live `memory.read` or `memory.write` grant name
     * this memory, whole or by a branch, or a live `memory.read` its organization (`organizationId`, when not null)? The
     * grant's giver and target are not re-judged, so a yes can overcount (a false warning, never a false silence).
     */
    reachesAnyone(ask: AccessAsk & { memoryId: string; organizationId: string | null }): Promise<boolean>;
  };
  /**
   * Whether an App's signed `memory.write` grants let its userless run write this memory at the destination it names.
   * WIDENS: a yes admits the write; a no lets the gate's next check run. Takes locks (see "Client" above).
   */
  runWriteGrant: AccessRuleKey<'any-row', readonly ['write'], 'widens'> & {
    admits(ask: AccessAsk & { caller: AuthContext; memoryId: string; destination: WriteDestination }): Promise<boolean>;
  };
  /**
   * An App key's own App's shared `app` memories. WIDENS: a row in the set is read at the place it is asked; a miss lets
   * the gate's next check run.
   */
  ownAppIdMemory: AccessRuleKey<'app-row', readonly ['read', 'list'], 'widens'> & {
    /** A pre-check on a loaded row, at once: could it be in the set? A no means it is not; a yes means ask `reach`. */
    mayBe(caller: AuthContext, row: OwnAppIdRow): boolean;
    /** The memories (of `onlyIds` among them, when given). */
    reach(ask: AccessAsk & { caller: AuthContext; onlyIds?: readonly string[] }): Promise<ReadonlySet<string>>;
  };
  /**
   * The personal memories the key of a person's App reads (its owner's). WIDENS: a memory in the set is read at the
   * place it is asked; a miss lets the gate's next check run.
   */
  personalKeyReach: AccessRuleKey<'strict-owner-row', readonly ['read', 'list', 'record'], 'widens'> & {
    /** The memories (`onlyId` alone, when given). */
    reach(ask: AccessAsk & { caller: AuthContext; onlyId?: string }): Promise<readonly string[]>;
  };
  /**
   * Who opens the record of a `system` row (an installed row included): the Agent's or App's audience, or whoever
   * manages its definition. REPLACES: where the record gate asks it, its answer is the gate's answer for the row, and
   * nothing after it runs (no organization fast path, no platform-administrator shortcut).
   */
  systemRecordAudience: AccessRuleKey<'system-row', readonly ['record'], 'replaces'> & {
    /** Does this caller open this row's record? With `memo` (a list's, from `batch` for this same caller object). */
    opens(ask: AccessAsk & { caller: SystemRecordCaller; memoryId: string; memo?: SystemRecordMemo }): Promise<boolean>;
    /** A memo for one list read by `caller`, at once; asked with another caller, `opens` throws (a fault, never an answer). */
    batch(ask: { caller: SystemRecordCaller }): SystemRecordMemo;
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

// ── What can own a scope or a memory config template (an answer; see the section above) ──

/** An owner column of `core`'s scope and template rows that a kind above `core` fills. `core` keeps the columns. */
export type OwnerColumn = 'appId' | 'agentId';

/** The owner columns a kind may fill, in the order `core` reads them (a row has exactly one owner filled). */
export const OWNER_COLUMNS: readonly OwnerColumn[] = ['appId', 'agentId'];

/**
 * The column whose owner can be a CONTEXT: the column a request's `appId` (a credential's, or a selection) names, and
 * the one every context argument of the scope doors resolves to.
 */
export const CONTEXT_COLUMN: OwnerColumn = 'appId';

/** What an owner brings as a context, for the caller who asked. */
export interface OwnerContext {
  /** Its organization, or null (a person's). */
  organizationId: string | null;
  /** The owners of other kinds it brings, by column, in the order their tier is asked after the context's own. */
  brings: ReadonlyArray<{ column: OwnerColumn; ids: readonly string[] }>;
}

/** What a kind answers about scopes its owners own. Each member reads with `ask.ctx.db` (the client the door holds). */
export interface OwnerKindScopes {
  /**
   * createScope: the reference resolved as the kind's own write doors resolve it (a reference that names nothing, or
   * an owner the caller may not read, throws the kind's typed not-found, unchanged to the caller), and whether the
   * caller may manage that owner.
   */
  ownerForWrite(ask: { ctx: Context; ref: string }): Promise<{ id: string; manages: boolean }>;
  /** updateScope, deleteScope: may the caller manage this owner? A removed owner is no. */
  manages(ask: { ctx: Context; id: string }): Promise<boolean>;
  /** May the caller read a scope this owner owns? A removed owner is no. */
  reads(ask: { ctx: Context; id: string }): Promise<boolean>;
  /**
   * The scopes of the kind's owners this caller (a user) may read, as a filter over scopes; null: none. With
   * `platformAdmin`: every scope of the kind that a platform administrator lists.
   */
  readableWhere(ask: { ctx: Context; memberOrgIds: readonly string[]; platformAdmin: boolean }): Promise<Prisma.ScopeWhereInput | null>;
  /** The scopes of the kind's owners that belong to `organizationId`, as a filter over scopes. */
  inOrganizationWhere(ask: { organizationId: string }): Promise<Prisma.ScopeWhereInput>;
}

/** What a kind answers about templates its owners own. */
export interface OwnerKindTemplates {
  /** May the caller manage this owner? Reads with `ask.ctx.db`: a transaction client in the write's recheck. */
  manages(ask: { ctx: Context; id: string }): Promise<boolean>;
  /**
   * Inside the create's transaction: share-lock the owner's row (and what its liveness rests on) and say whether it is
   * live. The ONE member that takes locks (`FOR SHARE`, on `ask.tx`); it writes nothing. Asked after the organization's
   * default-saves lock and before the rule references' locks.
   */
  lockLive(ask: { tx: Prisma.TransactionClient; id: string }): Promise<boolean>;
  /** The templates of the kind's owners this caller manages, as a filter over templates; null: none. */
  managedWhere(ask: { ctx: Context; platformAdmin: boolean; adminOrgIds: readonly string[] }): Promise<Prisma.MemoryConfigTemplateWhereInput | null>;
}

/** What an owner that can be a context answers (only the kind of {@link CONTEXT_COLUMN}). */
export interface OwnerKindContext {
  /**
   * What it brings for this caller: for a user, when the caller may read it; with no user, when it is the caller's own
   * `appId`. Null when not, and when it is removed: the same null. Reads with `ask.ctx.db`.
   */
  of(ask: { ctx: Context; id: string }): Promise<OwnerContext | null>;
  /** The memories it lists for the built-in `app` view, in order; none when it is removed. Not intersected with access. */
  listedMemories(ask: { db: PrismaClient; id: string }): Promise<string[]>;
  /** Its organization, a removed row's included; null for a person's and for a missing row. */
  organizationOf(ask: { db: PrismaClient; id: string }): Promise<string | null>;
}

/** A kind of owner of a scope or a template that a module above `core` registers. */
export interface OwnerKind {
  /**
   * The value of `ScopeOwnerType` / `MemoryConfigTemplateOwnerType` that names it (a value of the enum of each part it
   * has). Claimed by one kind; never a word `core` answers itself.
   */
  readonly word: string;
  /** The owner column it fills. Claimed by one kind. */
  readonly column: OwnerColumn;
  /**
   * A reference to an owner of the kind, with no gate. A reference that names nothing throws only what
   * `refNamesNothing(e, { ambiguousNamesNothing: true })` recognises; anything else is a fault.
   */
  resolve(ask: { db: PrismaClient; ref: string }): Promise<{ id: string }>;
  /** The owner's URN, or null when there is none; a removed owner's only with `includeRemoved`. */
  urnOf(ask: { db: PrismaClient; id: string; includeRemoved: boolean }): Promise<string | null>;
  /** Present when the kind may own a scope. */
  readonly scope?: OwnerKindScopes;
  /** Present when the kind may own a template. */
  readonly template?: OwnerKindTemplates;
  /** Present only on the kind of {@link CONTEXT_COLUMN}: an owner that is a context. */
  readonly context?: OwnerKindContext;
}

// ── What a module above writes inside `core`'s memory doors (see the section above) ──

/** An anonymous memory being promoted as an encrypted memory, and the key it is encrypted under. */
export interface MemoryPromotionEncryption {
  memoryId: string;
  key: EncryptionKey;
}

/** One node of a memory being encrypted, in its conversion transaction, and the memory's key. */
export interface MemoryNodeEncryption {
  memoryId: string;
  nodeId: string;
  key: EncryptionKey;
}

/** What a module above did for one node: held back a row it could not seal, and whether it rewrote a row. */
export interface NodeEncryptionOutcome {
  heldBack: boolean;
  converted: boolean;
}

/** The facts `core` collected when an encryption leaves rows a module above held back. */
export interface MemoryEncryptionHeldBack {
  memoryId: string;
  /** Which door: the promotion of an anonymous memory, or `encryptMemory`. */
  door: 'promotion' | 'encryption';
  /** The nodes whose rows were held back (the last pass's set at `encryptMemory`). */
  heldBackNodeIds: ReadonlySet<string>;
  /** Whether a full pass found nothing more to convert (false: the held set is the last pass's, not a final count). */
  scanFinished: boolean;
  /** Whether conversion work has already committed (never, at the promotion: its refusal commits nothing). */
  progressCommitted: boolean;
}

/** A memory's row as the visibility doors hand it over: `core`'s columns only. */
export interface VisibilityChangingMemory {
  id: string;
  class: string;
  appId: string | null;
  organizationId: string | null;
  ownerUserId: string | null;
  userMemoryOfAgentId: string | null;
  visibility: string | null;
}

/** A visibility change: the memory (before the change, or as written) and the visibility it is given. */
export interface MemoryVisibilityChange {
  memory: VisibilityChangingMemory;
  nextVisibility: string | null;
}

// ── Who is acting on an `app` row, for an act of `core`'s (see the section above) ──

/** The App of an `app` row, as `core` read it before it asks (live and installed): `core`'s columns only. */
export interface ActingApp {
  id: string;
  organizationId: string | null;
  ownerUserId: string | null;
}

/** An admission of a worker acting on its holder's instruction (`core`'s own type). */
export type InstructedActAdmission = Extract<ActAdmission, { kind: 'instructed-worker' }>;

/** The act `core` records, in its own word for its door: the switch of an asset's public link that changed the flag. */
export type AppRowAct = 'asset.public-link';

/**
 * Who is acting on an `app` row's App for an act of `core`'s, the locks that answer rests on, and the record of an
 * instructed act. One member per place the door asks; the place, client, locks held and writes are stated on each.
 */
export interface AppRowActs {
  /**
   * Who is acting: a person (as themselves), a worker on its holder's valid `instruction` (judged on the holder, never
   * on the worker), or null for nobody. With `expected`, null for any principal other than `expected` (the one whose
   * locks the door took). Asked three times by the switch: before its transaction (`ctx` is the request's, nothing
   * held, no `expected`); in its transaction's check, under the anchors, after `lockDecidingRows` (`ctx.db` is the
   * transaction's, `expected` is the first answer); and in its write after `lockInstructedActorRows` (the same, `expected`
   * is the check's answer). And once by the read side (`Asset.canManagePublicLink`, the request's `ctx`, no
   * `instruction`: a worker is then never admitted). Reads with `ctx.db`; takes no lock; writes nothing.
   */
  admit(ask: { ctx: Context; app: ActingApp; instruction?: ActInstruction | null; expected?: ActAdmission }): Promise<ActAdmission | null>;
  /**
   * In the transaction's check, under the anchors (the App, the memory, their owners, the caller) and after `core`
   * locked the caller's user row, organization member row and group member row `FOR SHARE` and read the App row: lock
   * the rows `admit` decides on for `ctx`'s user `FOR SHARE` on `tx`, to the commit, so a demotion that committed first
   * is seen and one arriving later waits. Takes those locks only; writes nothing; answers nothing.
   */
  lockDecidingRows(ask: { tx: Prisma.TransactionClient; ctx: Context; app: ActingApp }): Promise<void>;
  /**
   * When the first admission is an instructed worker: right after the anchors and the memory's `FOR SHARE` recheck,
   * before any other row lock of the door, take the worker's assignment lock on `tx` (a transaction-scoped advisory
   * lock), so the door runs after, or before, a writer that decides on the worker. Takes that lock only; writes
   * nothing; answers nothing.
   */
  lockInstructedActor(ask: { tx: Prisma.TransactionClient; admission: InstructedActAdmission }): Promise<void>;
  /**
   * When the check's admission is an instructed worker: the first statement of the door's write, before `core` judges
   * again (`admit` with this admission as `expected`) and before it locks the asset's row. Locks the worker's row
   * `FOR UPDATE` and the session's (`sessionId`, when given) `FOR SHARE` on `tx`, to the commit, so a release of the
   * worker or an end of the session that won the race is seen. Takes those locks only; writes nothing; answers nothing.
   */
  lockInstructedActorRows(ask: { tx: Prisma.TransactionClient; admission: InstructedActAdmission; sessionId?: string }): Promise<void>;
  /**
   * The last statement of the door's write, after the asset's row is locked and updated and `core`'s audit row is
   * written, when an admission was made, the row had an `app_id` (`appId`) and the act changed the flag: WRITES, on `tx`
   * (inside `core`'s transaction, so it commits or rolls back with the act), one row of the filler's module recording an
   * instructed act (who acted, on whose instruction, the act; ids only), and nothing for a person's act. Takes no lock.
   */
  recordAct(ask: { tx: Prisma.TransactionClient; appId: string; admission: ActAdmission; act: AppRowAct }): Promise<void>;
}

/** A memory's Git fields as a caller is about to write them. A key left out is not written; null clears the field. */
export interface MemoryGitFields {
  source?: string | null;
  readBranch?: string | null;
  writeBranch?: string | null;
}

/** Why one of them may not be stored: the field, and the words for the caller. */
export interface MemoryGitFieldRefusal {
  field: 'source' | 'readBranch' | 'writeBranch';
  message: string;
}

/** The client a node read holds when it asks about inheritance: the request's, or a reconciled read's transaction. */
export type InheritanceReader = PrismaClient | Prisma.TransactionClient;

/** An edge of an inherited node, resolved through the child it was read through: the edge, and its other end's identity and name. */
export interface InheritedEdge {
  edge: Edge;
  endpoint: Pick<Node, 'id' | 'memoryId' | 'loc' | 'role' | 'deletedAt' | 'name'> & { inheritedFrom?: InheritedFrom };
}

/** What `core`'s node reads ask about inheritance: see "What a memory inherits" above. Every answer only widens a gated read. */
export interface MemoryInheritance {
  /** The read scope of `memoryIds` with what they inherit: the same array, untouched, when nothing widens it. */
  effectiveScope(db: InheritanceReader, memoryIds: string[]): Promise<EffectiveScope>;
  /** The node `memoryId` INHERITS at `loc`, with the base it comes from; null when it holds its own node there or none passes down. */
  inheritedNodeAtLoc(db: InheritanceReader, memoryId: string, loc: string): Promise<{ id: string; memoryId: string; inheritedFrom: InheritedFrom } | null>;
  /** The rows of a listing read through `scope` that are, now, still part of it; rows of the requested memories pass untouched. Order kept. */
  retainEffective<T extends { id: string; memoryId: string; role?: string | null }>(db: InheritanceReader, rows: T[], scope: EffectiveScope): Promise<T[]>;
  /** Is `row`, as read, still the node its child (`from.via`) passes down at its loc? */
  stillInherited(db: InheritanceReader, from: InheritedFrom, row: { id: string; loc: string; role?: string | null }): Promise<boolean>;
  /** An inherited node's edges in one direction, resolved through the child `via`; an end outside the chain shows only when `canReadMemory` admits its memory. */
  inheritedEdges(
    db: Pick<PrismaClient, '$queryRaw' | 'edge' | 'node'>,
    ask: {
      nodeId: string; via: string; direction: 'out' | 'in'; canReadMemory: (memoryId: string) => Promise<boolean>;
      /** A budget on the edges returned: the walk throws once more would be admitted (#2854). */
      maxResults?: number;
      /** #2854: apply the projection's concealment before an edge counts toward `maxResults`. */
      concealFrom?: { nodeMemoryId: string };
    },
  ): Promise<InheritedEdge[]>;
}

/** The stated default of `memoryInheritance`: nothing is inherited, so a read sees the requested memories' own nodes. */
export const NO_INHERITANCE: MemoryInheritance = {
  effectiveScope: async (_db, memoryIds) => ({ memoryIds, excludeNodeIds: [], inheritedFrom: new Map<string, InheritedFrom>(), roots: [] }),
  inheritedNodeAtLoc: async () => null,
  retainEffective: async (_db, rows) => rows,
  stillInherited: async () => false,
  inheritedEdges: async () => [],
};

/** The stated default of `mergedPropertyKeys`: no key of `properties` merges member by member; a patch replaces each key whole. */
export const NO_MERGED_KEYS: readonly string[] = Object.freeze([]);

/** The task door's `index`: the Agent whose task list shows the new task, and the label it shows (#4864). */
export type TaskIndexInput = { agent: string; trigger: string };
/** The task door's `skill`: the name and description of the skill export it switches on (#4864). */
export type TaskSkillExportInput = { name: string; description: string };

/** What the task door's create asks the Agent side for: see "What a task create adds for the Agent side" above. */
export interface TaskCreateExtras {
  /** The inline edge that lists a task created in `memoryId` in the Agent's task list: its target node and its name. */
  indexEdge(ctx: Context, memoryId: string, index: TaskIndexInput): Promise<{ targetId: string; name: string }>;
  /** The properties to store once the skill export is switched on: the caller's bag with an enabled block merged in. */
  withSkillExport(properties: unknown, skill: TaskSkillExportInput, node: { loc: string; content: string }): Promise<Record<string, unknown>>;
}

/** What `core`'s writer asks the module whose nodes gain parents: see "Which parents a write adds above the node it writes" above. */
export interface ContainerParents {
  /** The parents a write of nodes at `locs` must add in `memoryId`, shallowest first. Reads only. */
  missing(tx: Prisma.TransactionClient, memoryId: string, locs: readonly string[]): Promise<string[]>;
  /** Adds the parents `missing` answered, in the write's transaction. */
  create(tx: Prisma.TransactionClient, memoryId: string, locs: readonly string[], createdBy: string | null): Promise<void>;
  /**
   * The retrofit of one Agent system memory (#5390 Wanted 3, #6885): adds the parents its live nodes lack and returns the
   * locs created. Idempotent. The caller holds the memory row lock and has re-judged the memory under it.
   */
  seed(tx: Prisma.TransactionClient, memoryId: string, createdBy: string | null): Promise<string[]>;
}

/** A write's target in an App's install memory: the App and the Agent, as the caller named them (#2044). */
export type InstallTarget = { appRef: string; agentRef: string };

/** What `core`'s node doors ask the App/Agent side: see "Where a write that names an App's install memory runs" above. */
export interface InstallTargetWrites {
  /**
   * Run `work` against the install memory `target` names, in the transaction that holds its authority: create the
   * memory first when `create` is true and there is none; refuse when it is false and there is none.
   */
  withInstallMemory<T>(
    ctx: Context,
    target: InstallTarget,
    work: (tx: Prisma.TransactionClient, txCtx: Context, memory: { id: string }) => Promise<T>,
    options: { create: boolean },
  ): Promise<T>;
}

/** The stated default of `containerParents`: a write adds no parent above the node it writes. */
export const NO_CONTAINER_PARENTS: ContainerParents = Object.freeze({
  missing: async () => [],
  create: async () => {},
  seed: async () => [],
});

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

  // An answer: see "What can own a scope or a template" above.
  /** The kinds of owner of a scope or a template that the filler's module owns. Answers at once; asked on every door. */
  ownerKinds: Several<() => readonly OwnerKind[]>;

  // An answer: see "Which data fields everyone in a memory shares" above.
  /** The flat `data` fields the definition behind `memory` declares shared by everyone; awaited. Default: none. */
  sharedDataFields: (db: PrismaClient, memory: DataHostMemory) => Promise<ReadonlySet<string>>;

  // An answer the gate asks: see "Who may read or write a memory" above.
  /** The access rules a module above answers for `core`'s memory gate. Answers at once; read wherever the gate asks a rule. */
  memoryAccessRules: () => MemoryAccessRules;

  // What a module above writes inside `core`'s memory doors: see that section above. All required.
  /** In the promotion's transaction: seal or clear the module's rows of the memory; answers the nodes it held back. */
  memoryEncryptedOnPromotion: (tx: Prisma.TransactionClient, promotion: MemoryPromotionEncryption) => Promise<ReadonlySet<string>>;
  /** In one node's conversion transaction: seal or clear the module's rows of that node. */
  memoryNodeEncrypted: (tx: Prisma.TransactionClient, node: MemoryNodeEncryption) => Promise<NodeEncryptionOutcome>;
  /** An encryption leaves held-back rows: the filler throws its refusal (if it returns, `core` throws its own error). Reads and writes nothing. */
  memoryEncryptionHeldBack: (report: MemoryEncryptionHeldBack) => void;
  /** Before the update's transaction, on the request's client: the filler throws its refusal or returns. Writes nothing. */
  beforeMemoryVisibilityChange: (db: PrismaClient, change: MemoryVisibilityChange) => Promise<void>;
  /** In the update's transaction, after the row is written: may refuse, then soft-deletes the module's references. */
  memoryVisibilityChanged: (tx: Prisma.TransactionClient, change: MemoryVisibilityChange & { actor: string | null }) => Promise<void>;
  // A required record that takes locks and writes: see "Who is acting on an `app` row" above.
  /** Who acts on an `app` row's App for an act of `core`'s, its locks, and the record of an instructed act. Answers at once. */
  appRowActs: () => AppRowActs;
  // A required answer: see "Which Git source and branches a memory may be given" above.
  /** Whether the given values may be stored in a memory's Git fields: null, or the first refusal. Answers at once; reads nothing. */
  memoryGitFields: (fields: MemoryGitFields) => MemoryGitFieldRefusal | null;
  // A required answer: see "Which errors are a caller's refusal" above.
  /** The ordered classes of error that are a caller's refusal (#6871). Answers at once. */
  clientErrorMappings: () => readonly ClientErrorMapping[];
  /** An MCP tool's answer for the refusals only a module above can build, or null for any other error. Answers at once. */
  toolRefusal: (error: unknown) => ToolRefusalResult | null;
  // An optional answer: see "What a memory inherits" above.
  /** What the requested memories inherit, as a record of five answers. Answers at once. Default: nothing is inherited. */
  memoryInheritance: () => MemoryInheritance;
  // An optional answer: see "Which keys of a node's properties merge member by member" above.
  /** The top-level keys of a node's `properties` whose object patch merges member by member. Answers at once. Default: none. */
  mergedPropertyKeys: () => readonly string[];
  // An optional record: see "What a task create adds for the Agent side" above.
  /** The Agent side's two extras of the task door's create, or null. Answers at once. Default: null (the door refuses either extra). */
  taskCreateExtras: () => TaskCreateExtras | null;
  // An optional record: see "Which parents a write adds above the node it writes" above.
  /** The parents a write adds above the node it writes, as a record of two answers. Answers at once. Default: none. */
  containerParents: () => ContainerParents;
  // A required answer: see "Which tasks an Agent lists" above.
  /** Whether the Agent's effective task list, as the caller may list it, holds the node; on the write's transaction. */
  agentListsTask: (tx: Prisma.TransactionClient, ctx: AuthContext, agentId: string, nodeId: string) => Promise<boolean>;
  // An optional record: see "Where a write that names an App's install memory runs" above.
  /** The App/Agent side's runner of a write into an App's install memory, or null. Answers at once. Default: null (the doors refuse `install`). */
  installTarget: () => InstallTargetWrites | null;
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
  ownerKinds: { several: true },
  sharedDataFields: { otherwise: () => Promise.resolve(new Set<string>()) },
  memoryAccessRules: { required: true },
  // What a module above writes inside `core`'s memory doors.
  memoryEncryptedOnPromotion: { required: true },
  memoryNodeEncrypted: { required: true },
  memoryEncryptionHeldBack: { required: true },
  beforeMemoryVisibilityChange: { required: true },
  memoryVisibilityChanged: { required: true },
  appRowActs: { required: true },
  memoryGitFields: { required: true },
  clientErrorMappings: { required: true },
  toolRefusal: { required: true },
  memoryInheritance: { otherwise: () => NO_INHERITANCE },
  mergedPropertyKeys: { otherwise: () => NO_MERGED_KEYS },
  taskCreateExtras: { otherwise: () => null },
  containerParents: { otherwise: () => NO_CONTAINER_PARENTS },
  agentListsTask: { required: true },
  installTarget: { otherwise: () => null },
});
