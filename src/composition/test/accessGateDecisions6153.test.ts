/**
 * #6153: a pin of every decision the memory ACCESS GATE makes today, per caller, memory and operation, recorded before
 * the gate is restructured (a later slice changes HOW `core` reaches the answers `platform` gives it: installs, App
 * folds, sessions, workers, grants, subscriptions). Whatever shape that takes, no decision may change: an access-control
 * change here is a cross-tenant leak or a lockout, so the whole table is compared with a golden copy and a mismatch
 * names every changed cell.
 *
 * One seeded world (real rows, built once), callers built by the real auth layer (`resolveAuthContext` on a request
 * carrying a real credential: user API keys, App keys, `X-Hadron-Session`, an impersonation JWT; `runAuthContext` for
 * runs; the active-App selection as `hadron_set_active_app` pins it after `resolveAppIdentifier`), and the REAL gate
 * functions of both implementations, through the composed process (`registerHooks.ts`, the composition's resolvers).
 * No module is mocked.
 *
 * Columns (one per decision function):
 *   mR    MCP   canReadMemory(db, auth, id)                         Y / -
 *   mRx   MCP   canReadMemory(db, auth, id, EXPLICIT_REF)           Y / -
 *   mW    MCP   canWriteToMemory(db, auth, id, EXPLICIT_REF)        Y / -
 *   mF    MCP   filterReadableMemoryIds(db, auth, every id) has id  Y / -   (the batch form of the row gate)
 *   mL    MCP   getAccessibleMemoryIds(db, auth) has id             Y / - / * (null: "all", the admin marker)
 *   gN    GQL   getAccessibleMemoryIds(ctx, id) has id              Y / -   (the node-content gate, point form)
 *   gL    GQL   memoryAccessFilter(ctx).memoryId.in has id          Y / -   (the list filter every node list uses)
 *   gRec  GQL   canReadMemoryRecord(ctx, row)                       Y / -   (the record gate, wider by design)
 *   gW    GQL   requireMemoryWriteAccess(ctx, id)                   W / refusal code
 *   gWp   GQL   the same with `installWritePreflight` (the node-write door's pooled pre-flight)
 *   gM    GQL   requireMemoryManageAccess(ctx, row, 'ADMIN')         M / refusal code
 *   eA    GQL   Query.effectiveAccess(user: self, resource: memory) letters r w m d (or -) / refusal code; `.` for a
 *               caller with no user (the audit needs a subject)
 *
 * KNOWN, NOT JUDGED HERE. Cells recorded in the golden exactly as the code answers today that look like defects or where
 * GraphQL and MCP disagree. This file pins them; it does not decide them (cross-check exceptions KNOWN-1..6 below;
 * KNOWN-7 is a manage cell, which no cross-check covers):
 *   KNOWN-1  o1-reader × p:in-app1 (a `writer` MemoryShare): GraphQL reads and writes (gN, gRec, gW via granteeShareAccess
 *            in getAccessibleMemoryIds / canReadMemoryRecord / requireMemoryWriteAccess); MCP refuses both
 *            (canReadMemoryRow and canWriteToMemory have no share arm). The same for o1-reader × p:free:o1:reader-share
 *            (a `reader` MemoryShare), except that GraphQL reads and refuses the write (granteeShareAccess' `requireWrite`).
 *   KNOWN-2  o1-contrib and o1-contrib+worker-session × k:o1:holding: GraphQL writes the creator's no-App chat holding
 *            (requireMemoryWriteAccess, "createdBy === ctx.userId"); MCP canWriteToMemory refuses the creator.
 *   KNOWN-3  o1-contrib+worker-session × k:o1:holding: GraphQL reads it (the node gate's createdBy clause excludes only run
 *            principals); MCP readsOwnNoAppHolding refuses any bound session (cor:agt:050:08: a worker never silently
 *            becomes its human creator).
 *   KNOWN-4  imp:padmin>o1-reader × g:o1 and × p:in-app1: requireMemoryWriteAccess answers W (no impersonation check on the
 *            group writer arm or the share arm; on p:in-app1 every read column refuses, a write beyond read). Not reachable
 *            today: the read-only impersonation plugin refuses every mutation and /mcp refuses impersonation.
 *   KNOWN-5  o1-admin / o1-owner × k:o1:in-app1, k:o1:in-app-gone: effectiveAccess answers rwmd (memoryGrants' ORG_ROLE arm,
 *            "ADMIN/OWNER keep access, they bypass those gates on the enforced side too"), but only a PLATFORM role bypasses
 *            them: gN, mR and gW refuse (#653). The audit over-reports (the #362 drift tell).
 *   KNOWN-6  run:app1:o1-contrib × p:in-app-gone, p:in-app1:no-sub: GraphQL's node gate reads, for a run, the owner's
 *            personal memory of ANOTHER App and of an Agent with no subscription (the user branch admits every userId match
 *            and filters only private rows through MCP for runs); MCP refuses both (App isolation, subscription).
 *   KNOWN-7  run:app1:o1-contrib × pv:free:o1, pv:in-app1: requireMemoryManageAccess answers M (owner check only, no
 *            isRunPrincipal) while #1719 R5a makes private categorically unavailable to every AppRun and every read and
 *            write column refuses. (No cross-check covers manage; the golden pins it.)
 *
 * ODDITIES, PINNED AND NOT JUDGED HERE. Cells that read oddly but are no disagreement a cross-check states, listed so a
 * reader of the golden does not take them for unnoticed:
 *   - o1-contrib+worker-session × pv:free:o1 and × pv:in-app1: a worker-bound session of the owner reads, writes and
 *     manages the owner's private memories (gM=M, eA=rwmd), as the owner does.
 *   - padmin × sys:agentSolo: writes (mW=Y, gW=W) a person-owned Agent's definition it may not read (mR, gN refuse; the
 *     audit reports r---).
 *   - padmin × install:app1: the pre-flight write (gWp=W), manage (gM=M) and delete (eA=-w-d) of an install memory whose
 *     content it may not read (mR, gN refuse), and its record (gRec=Y).
 *   - padmin × every memory: the MCP list answers `*` ("all", the admin marker), while the row gate refuses some of them
 *     (another user's owner-owned memories, a holding, the install memory's content); see the cross-check exception.
 *
 * Regenerate the golden (only after a decision change was judged intended, never to make a red run green):
 *   ACCESS_GATE_GOLDEN_WRITE=1 pnpm test src/composition/test/accessGateDecisions6153.test.ts
 * Refused under CI.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import {
  buildTable, byCode, callers, cellKey, COLUMNS, diff, ids, memories, parse, render, seedWorld, users, type Column, type Row,
  type Table,
} from './accessGateWorld6153.js';

const GOLDEN_PATH = fileURLToPath(new URL('./accessGateDecisions6153.golden.txt', import.meta.url));
const GOLDEN_WRITE_ENV = 'ACCESS_GATE_GOLDEN_WRITE';

// ── Cross-checks: what the repo states, each failure naming its cell ─────────────────────────────────────────────────

/**
 * Cells where a stated agreement does not hold TODAY, each found and explained from the code. A check fails on any
 * violation not listed here AND on a listed exception that no longer occurs, so the list cannot go stale silently.
 * Keys: `<check> | <caller> | <memory>`.
 */
const EXCEPTIONS: Record<string, string> = {};
function except(reason: string, check: string, callerNames: string[], memoryNames: string[]): void {
  for (const c of callerNames) for (const m of memoryNames) EXCEPTIONS[`${check} | ${c} | ${m}`] = reason;
}
const NO_USER_PRINCIPALS = [
  'key:app1', 'key:app1+session', 'key:app2', 'key:app-gone', 'key:solo-app', 'run:app1:userless', 'key:app-x', 'key:po-app',
];
const PUBLIC_KNOWLEDGE = ['k:o1:public', 'k:o2:public'];
const CONTRIB_STRICT = ['p:free:o1', 'p:in-app1', 'pv:free:o1', 'pv:in-app1'];
const PUBLIC_POINT_ONLY =
  'PUBLIC knowledge is read point-only by a principal with no user (#3306, ruling 0104): canReadMemoryRow ends with ' +
  'publicKnowledgeAmong, and GraphQL admits only NAMED PUBLIC targets ("never a global lookup"), so no list enumerates it';
except(PUBLIC_POINT_ONLY, 'mcp-list=point', NO_USER_PRINCIPALS, PUBLIC_KNOWLEDGE);
except(PUBLIC_POINT_ONLY, 'gql-list=point', NO_USER_PRINCIPALS, PUBLIC_KNOWLEDGE);
const PERSONAL_FREE_MAP =
  'MCP getAccessibleMemoryIds is getMemoryAccess (plus the personal-key ids), and that map is personal-free and ' +
  'holding-free by design ("the map is personal-free"; readsOwnNoAppHolding is "never an access-map entry"): MCP listings ' +
  'add the owner\'s own strict memories by their own query';
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib', 'o1-contrib+app1', 'o1-contrib+worker-session'], CONTRIB_STRICT);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib', 'o1-contrib+worker-session'], ['p:in-app-gone', 'p:in-app1:no-sub']);
// A worker session bound through the MCP REQUEST session (mcpRequestSessionContext) answers as one bound through the
// transport (auth.sessionId): o1-contrib+worker-session's exceptions, for the same reasons.
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib+mcp-request-session'], [
  ...CONTRIB_STRICT, 'p:free:o1:reader-share', 'p:in-app-gone', 'p:in-app1:no-sub',
]);
except('a chat holding\'s creator writes it through GraphQL (requireMemoryWriteAccess "creator-scoped" arm); MCP ' +
  'canWriteToMemory has no creator arm: as KNOWN-2 for o1-contrib+worker-session, the session bound through the MCP ' +
  'request session', 'gql-write=mcp-write', ['o1-contrib+mcp-request-session'], ['k:o1:holding']);
except('GraphQL\'s user branch reads the creator\'s holding (its createdBy clause excludes only run principals); MCP ' +
  'readsOwnNoAppHolding refuses any bound session, the MCP request session\'s included (cor:agt:050:08): as KNOWN-3 for ' +
  'o1-contrib+worker-session', 'gql-read=mcp-read', ['o1-contrib+mcp-request-session'], ['k:o1:holding']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib+app1'], ['p:in-app1:no-sub']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['run:app1:o1-contrib'], ['p:free:o1', 'p:in-app1']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib', 'o1-contrib+app1', 'o1-contrib+worker-session', 'run:app1:o1-contrib'],
  ['p:free:o1:reader-share']);
except('A selection focuses MCP DISCOVERY only: without an explicit reference canReadMemoryRow evaluates a strict owner\'s ' +
  'memory against the selected App (#1503, strictOwnerCallAppId), so a row of another App is refused (mRx admits it, ' +
  'directMemoryOwner). The GraphQL node gate applies no selection to a direct user ("a selection never narrows", cor:acl:020:01)',
  'gql-read=mcp-read', ['o1-contrib+app1'], ['p:in-app-gone']);
except('KNOWN-6: the GraphQL node gate\'s user branch admits every personal/private row with userId = the caller ' +
  '(ownAndHoldings), and for a run principal filters only PRIVATE rows through MCP\'s gate; MCP refuses a run the owner\'s ' +
  'personal memory of another App (isolation) or of an Agent with no active subscription',
  'gql-read=mcp-read', ['run:app1:o1-contrib'], ['p:in-app-gone', 'p:in-app1:no-sub']);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['solo'], ['p:free:solo']);
except('MCP getAccessibleMemoryIds answers null ("all", the admin marker) for a platform ADMIN/OWNER; the marker is not a ' +
  'list, and the row gate still refuses another person\'s personal, private and user-owned memories (spec 047, #676), a ' +
  'no-App holding, and an install memory\'s content (#2044)', 'mcp-list=point', ['padmin'], [
  'app:team:solo-app', 'install:app1', 'k:o1:holding', 'p:free:o1', 'p:free:o1:reader-share', 'p:free:solo', 'p:in-app-gone',
  'p:in-app1', 'p:in-app1:no-sub', 'pv:free:o1', 'pv:in-app1', 'sys:agentSolo', 'uo:k:solo',
]);
except(PERSONAL_FREE_MAP, 'mcp-list=point', ['o1-contrib', 'o1-contrib+app1'], ['k:o1:holding']);
except(
  'MCP never runs its gate for an anonymous caller (/mcp answers 401, server.401.test.ts), so its row gate has no ' +
  'anonymous arm; GraphQL\'s last branch of getAccessibleMemoryIds serves PUBLIC, App-less, ownerless memories to anyone',
  'gql-read=mcp-read', ['anon'], PUBLIC_KNOWLEDGE,
);
except(
  'MCP\'s row gate loads the row by id and never reads deletedAt (the platform-admin shortcut admits it); MCP doors ' +
  'resolve a ref to a LIVE memory before they ask. The GraphQL node gate filters deletedAt: null itself',
  'gql-read=mcp-read', ['padmin'], ['k:o1:deleted'],
);
// KNOWN, NOT JUDGED HERE (see the block at the top of this file): GraphQL and MCP disagree.
except('KNOWN-1: a #778 MemoryShare is honoured by GraphQL (granteeShareAccess) and has no arm in MCP\'s gates',
  'gql-read=mcp-read', ['o1-reader'], ['p:in-app1']);
except('KNOWN-1: a #778 MemoryShare is honoured by GraphQL (granteeShareAccess) and has no arm in MCP\'s gates',
  'gql-write=mcp-write', ['o1-reader'], ['p:in-app1']);
except('KNOWN-1: a #778 MemoryShare is honoured by GraphQL (granteeShareAccess) and has no arm in MCP\'s gates; this one is a ' +
  '`reader` share, so GraphQL reads and does not write', 'gql-read=mcp-read', ['o1-reader'], ['p:free:o1:reader-share']);
except('a #778 MemoryShare admits its grantee to a free-standing personal memory (granteeShareAccess: "the share alone ' +
  'admits" once the grantee is a live member of the owning organization); a `reader` share reads, never writes (KNOWN-1 for ' +
  'MCP)', 'free-strict-owner-only', ['o1-reader'], ['p:free:o1:reader-share']);
except('KNOWN-2: a chat holding\'s creator writes it through GraphQL (requireMemoryWriteAccess "creator-scoped" arm); ' +
  'MCP canWriteToMemory has no creator arm (the access map never holds a holding)', 'gql-write=mcp-write', ['o1-contrib', 'o1-contrib+worker-session'], ['k:o1:holding']);
except('KNOWN-3: a worker-bound session of the holding\'s creator reads it through GraphQL (the user branch\'s createdBy clause ' +
  'excludes only run principals); MCP readsOwnNoAppHolding refuses any bound session (cor:agt:050:08)',
  'gql-read=mcp-read', ['o1-contrib+worker-session'], ['k:o1:holding']);
except('KNOWN-4: an impersonation reaches requireMemoryWriteAccess\'s user path, which checks no impersonation for a group ' +
  '(getOrgWritableMemoryIds) or a share (granteeShareAccess); the read-only impersonation plugin refuses every mutation ' +
  'before a door runs, and MCP refuses impersonation at init', 'gql-write=mcp-write', ['imp:padmin>o1-reader'], ['g:o1', 'p:in-app1']);
except('KNOWN-5: effectiveAccess grants an org ADMIN/OWNER FULL on App-scoped knowledge ("they bypass those gates on the ' +
  'enforced side too"), but only a PLATFORM role bypasses them: the node gate and requireMemoryWriteAccess (#653 branch) refuse',
  'audit-read=gql-read', ['o1-admin', 'o1-owner'], ['k:o1:in-app1', 'k:o1:in-app-gone']);
except('effectiveAccess does not model the creator-scoped holding read and under-reports it on purpose ("under-reporting ' +
  'a holding owner is the safe direction", memoryGrants)', 'audit-read=gql-read', ['o1-contrib'], ['k:o1:holding']);
except('effectiveAccess reports the #1787 record read of a user-owned Agent\'s definition to a platform admin; the content ' +
  'gate refuses it until #1734 (isWriteBeyondRead: a write beyond read, #2206)', 'audit-read=gql-read', ['padmin'], ['sys:agentSolo']);
except('an explicit MemoryMember reader grant (cor:acl:010:01): membership in the group, not in the organization',
  'outsider-no-read', ['app-member'], ['g:o1:in-app1']);
except('the record only, through the AppMember fast path of canReadMemoryRecord (#982): an App\'s own member opens an ' +
  'App-scoped memory\'s RECORD; its nodes stay refused', 'outsider-no-read', ['app-member'], ['k:o1:in-app1']);
// app-member is a member of app1 and of no organization: what it reads of O1 it reads as a PARTICIPANT of the App.
except('participation in the App, not membership in its organization: an App member at any role reads and writes the ' +
  'App\'s TEAM SPACE (#1003 getAppTeamSpaceAccess, #1196 participantTeamSpaceFolds)', 'outsider-no-read', ['app-member'], ['app:team:app1']);
except('participation in the App: the own system memory of every Agent installed and licensed in an App the user ' +
  'participates in, READ only (#2206 case 3, participantSystemMemoryFolds)', 'outsider-no-read', ['app-member'], ['sys:agentA']);
except('participation in the App: a live App\'s install memory is read by the App\'s participants and written by its ' +
  'managers alone (#2044, installMemoryAudience, cor:agt:040:06)', 'outsider-no-read', ['app-member'], ['install:app1']);
except('a personal App key (#6055, personalAppKeyReadIds): the key of the owner\'s own person-owned App reads the owner\'s ' +
  'personal reach, READ only', 'free-strict-owner-only', ['key:solo-app'], ['p:free:solo']);

type Check = { name: string; holds: (caller: string, mem: string, row: Row) => boolean };

const PLAIN_USERS = ['padmin', 'o1-owner', 'o1-admin', 'o1-contrib', 'o1-reader', 'o1-departed', 'o2-contrib', 'app-member', 'nobody', 'solo'];
const READ_COLUMNS: Column[] = ['mR', 'mRx', 'mF', 'gN', 'gRec'];
const reads = (row: Row) => READ_COLUMNS.some((c) => row[c] === 'Y') || row.mL === 'Y' || row.gL === 'Y';
const writes = (row: Row) => row.mW === 'Y' || row.gW === 'W' || row.gWp === 'W';
/**
 * Callers with no membership in O1: a member of O2, a user with none, an App member with none, O2's App key, and a member
 * of a person-owned App (po-app, owned by an O1 reader) with none.
 */
const OUTSIDERS_OF_O1 = ['o2-contrib', 'nobody', 'app-member', 'key:app2', 'po-member-out'];
/** O1's memories that are not PUBLIC, by the seeded rows' owner and visibility (every class, whatever the name). */
const o1NonPublicMemories = (): string[] =>
  Object.keys(memories).filter((m) => memories[m]!.organizationId === ids.o1 && memories[m]!.visibility !== 'PUBLIC').sort(byCode);

function checks(table: Table): Check[] {
  const ownerOf: Record<string, string> = {
    'p:free:o1': 'o1-contrib', 'p:free:o1:reader-share': 'o1-contrib', 'pv:free:o1': 'o1-contrib', 'p:free:solo': 'solo',
  };
  const o1Judged = new Set(o1NonPublicMemories());
  return [
    // The MCP batch form is the row gate over many ids: it must answer exactly as the point gate.
    { name: 'mcp-batch=point', holds: (_c, _m, r) => r.mF === r.mR },
    // A memory readable singly is in the MCP list and the reverse. '*' is the admin "all" marker: it is read as Y, so a
    // row the marker covers and the point gate refuses is a named exception, not a silent pass.
    { name: 'mcp-list=point', holds: (_c, _m, r) => (r.mL === '*' ? 'Y' : r.mL) === r.mR },
    // The GraphQL node gate, point form and list filter, answer the same predicate.
    { name: 'gql-list=point', holds: (_c, _m, r) => r.gL === r.gN },
    // GraphQL and MCP agree on reading a memory's content and on writing it, for the same principal.
    { name: 'gql-read=mcp-read', holds: (_c, _m, r) => r.gN === r.mR },
    { name: 'gql-write=mcp-write', holds: (_c, _m, r) => (r.gW === 'W') === (r.mW === 'Y') },
    // The audit explains the gate (#362: "READ there but Forbidden in a per-kind query means the gate drifted"): for a
    // person acting as themself, effectiveAccess' read answer is the node-content gate's.
    {
      name: 'audit-read=gql-read',
      holds: (c, _m, r) => !PLAIN_USERS.includes(c) || (r.eA.startsWith('r')) === (r.gN === 'Y'),
    },
    // A soft-deleted membership never authorizes: the departed ADMIN answers exactly as a user with no membership.
    { name: 'departed=nobody', holds: (c, m, r) => c !== 'o1-departed' || JSON.stringify(r) === JSON.stringify(table.get(cellKey('nobody', m))) },
    // An outsider never reads a non-PUBLIC memory of another organization: every memory whose seeded row is O1's.
    {
      name: 'outsider-no-read',
      holds: (c, m, r) => !OUTSIDERS_OF_O1.includes(c) || !o1Judged.has(m) || !reads(r),
    },
    // A free-standing personal/private memory is its owner's alone (the owner acting as themself or through their own App selection, session or run).
    {
      name: 'free-strict-owner-only',
      holds: (c, m, r) => !(m in ownerOf) || (!reads(r) && !writes(r)) || callers[c]!.userId === users[ownerOf[m]!] && !callers[c]!.impersonation,
    },
  ];
}

function crossCheck(table: Table): { unexplained: string[]; stale: string[] } {
  const found = new Set<string>();
  const unexplained: string[] = [];
  for (const check of checks(table)) {
    for (const [key, row] of table) {
      const [caller, mem] = key.split(' | ') as [string, string];
      if (check.holds(caller, mem, row)) continue;
      const ex = `${check.name} | ${caller} | ${mem}`;
      found.add(ex);
      if (!(ex in EXCEPTIONS)) unexplained.push(`${ex}: ${COLUMNS.map((c) => `${c}=${row[c]}`).join(' ')}`);
    }
  }
  const stale = Object.keys(EXCEPTIONS).filter((ex) => !found.has(ex));
  return { unexplained, stale };
}

// ── The test ─────────────────────────────────────────────────────────────────────────────────────────────────────────

let table: Table;

beforeAll(async () => {
  await seedWorld();
  table = await buildTable();
}, 600_000);

afterAll(async () => {
  await cleanDb(db);
});

describe('#6153 the memory access gate, every decision pinned', () => {
  it('the golden can only be rewritten on purpose, and never under CI', () => {
    if (process.env[GOLDEN_WRITE_ENV] && process.env.CI) {
      throw new Error(`${GOLDEN_WRITE_ENV} is refused under CI: the golden is regenerated by a person, locally, after judging the change.`);
    }
  });

  it('every cell matches the golden', () => {
    const text = render(table);
    if (process.env[GOLDEN_WRITE_ENV] === '1' && !process.env.CI) writeFileSync(GOLDEN_PATH, text);
    const changed = diff(parse(readFileSync(GOLDEN_PATH, 'utf8')), table);
    expect(changed, `${changed.length} cells changed:\n${changed.join('\n')}`).toEqual([]);
  });

  it('the stated invariants hold, with every exception named and explained', () => {
    // 'outsider-no-read' judges every non-PUBLIC memory O1 owns, of every class: the list is the seeded rows', and a
    // memory added to the world under O1 changes it here.
    expect(o1NonPublicMemories()).toEqual([
      'app:session:app1', 'app:team:app1', 'app:worker:app1', 'g:o1', 'g:o1:in-app1', 'install:app1', 'k:o1:deleted',
      'k:o1:holding', 'k:o1:in-app-gone', 'k:o1:in-app1', 'k:o1:item-r', 'k:o1:item-rw', 'k:o1:org', 'p:free:o1',
      'p:free:o1:reader-share', 'p:in-app-gone', 'p:in-app1', 'p:in-app1:no-sub', 'pv:free:o1', 'pv:in-app1', 'sys:agentA', 'sys:agentPo',
      'sys:agentPo2', 'sys:agentPub', 'sys:agentZ',
    ]);
    const { unexplained, stale } = crossCheck(table);
    expect(unexplained, `unexplained:\n${unexplained.join('\n')}`).toEqual([]);
    expect(stale, `exceptions that no longer occur:\n${stale.join('\n')}`).toEqual([]);
  });
});
