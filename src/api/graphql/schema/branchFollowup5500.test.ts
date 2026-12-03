/**
 * #5500 (the #5412 optional-findings follow-up: optional findings of PR #5484's review seats), GraphQL and SQL side.
 *
 *   item 2/3 - the per-field guard pins compare the SERVED Node resolver, for a branch-only caller, with a literal table written
 *              here (not the guard's own), over a node that carries real values; a whole-memory grantee reads the same row through the
 *              same resolver and must NOT get the empty value, so a guard that did nothing (or an all-null fixture) cannot pass.
 *   item 4   - the SQL arm's `:` boundary, run against `nodes` itself, one placeholder per bound value.
 *   item 8   - what a direct call with no caller context does (the stated contract).
 *   item 9   - a caller that cannot hold a branch grant never reaches the branch map (no promise, no database read per node).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../../integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../test/helpers.js';
import { generateId } from '../../../lib/id.js';
import { resolvers, type Context } from './resolvers.js';
import { isBranchOnlyMemory } from './resolvers.helpers.js';
import { isPureAppKeyShape } from '../../../lib/appMemoryLinks.js';
import { BRANCH_GUARDED_FIELDS, withBranchNodeGuard } from './branchNodeFields.js';
import type { AuthContext } from '../../../middleware/auth.js';
import { upsertPlatformActions } from '../../../lib/grants/actions.js';
import { branchSqlClause } from '../../../lib/grants/branchRead.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../../lib/grants/grantFixtures3668.js';

vi.mock('../../../integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let alice: string;
let app: { id: string; urn: string };
let keyId: string;

const keyAuth = (): AuthContext => ({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
const keyCtx = (): Context => ({ db, ...keyAuth() } as unknown as Context);

async function alicesMemory() {
  const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
  await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
  return db.memory.create({
    data: { id: generateId(), name: 'a', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
  });
}
async function activeGrant(values: Record<string, unknown>) {
  return insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
    user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: values,
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
  } as never);
}

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const org = (await createDbOrgAndGraph(db, { orgName: 'br5500', graphName: 'base' })).org;
  alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
  keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
  await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, alice);
});

// ── items 2 and 3 ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** What a branch-only node must answer for each guarded field, as literals (NOT read from the guard's table). */
const EMPTY: Record<string, unknown> = {
  memory: null, outgoingEdges: [], incomingEdges: [], inheritedFrom: null, asComment: null, asset: null, eventCodeUrn: null, actionUrn: null,
  moveLinkWarnings: null, moveEdgeUrnChanges: null, lintWarnings: null,
  commentSummary: { openThreads: 0, resolvedThreads: 0, comments: 0, viewerOpenThreadId: null, oldestOpenThreadAt: null },
  revisionBytes: null, authorship: null, createdByWorker: null, createdByAgent: null, updatedByWorker: null, updatedByAgent: null,
  updatedByUser: null, createdByUser: null,
  approvalStatus: { state: 'NOT_APPLICABLE', approval: null },
  mintStatus: { minted: false, mintedAt: null, mintedBy: null, mintedByInfo: null, revision: null, hash: null },
  signatureStatus: { state: null, signatures: [], integrityProblems: 0 },
  signingRequests: [],
  signingRequestsPage: { items: [], total: 0, hasMore: false, nextCursor: null },
  contentValidation: { state: 'UNVALIDATED', latestReport: null },
  validationTasks: null,
  content: 'see {{> other:secret}}',
};

type NodeResolvers = Record<string, (p: unknown, a: unknown, c: unknown, i: unknown) => unknown>;
const served = (): NodeResolvers => (resolvers as unknown as { Node: NodeResolvers }).Node;
const read = async (field: string, row: unknown, ctx: Context) =>
  served()[field]!(row, {}, ctx, { fieldName: field, path: { key: field } });

/** A node carrying real values for every record the guard hides that a fixture can fill, beside a node it points at. */
async function richNode(memoryId: string) {
  const target = await db.node.create({ data: { id: generateId(), memoryId, loc: 'docs:target', name: 't', content: 'zebrafish target' } as never });
  const n = await db.node.create({
    data: {
      id: generateId(), memoryId, loc: 'docs:api', name: 'api', content: 'see {{> other:secret}}',
      authorshipKind: 'HUMAN', authoredByHuman: alice, authoredAt: new Date(),
      createdBy: alice, updatedBy: alice, updatedByUserId: alice,
      approvedRevNo: 1, approvedBy: alice, approvedByInfo: 'alice', approvedAt: new Date(), approvalHash: 'h1',
      mintedAt: new Date(), mintedBy: alice, mintedByInfo: 'alice', mintedRevNo: 1, mintedHash: 'h1',
    } as never,
  });
  await db.edge.create({ data: { id: generateId(), memoryId, sourceId: n.id, targetId: target.id, name: 'relates_to', loc: 'e1' } as never });
  await db.edge.create({ data: { id: generateId(), memoryId, sourceId: target.id, targetId: n.id, name: 'relates_to', loc: 'e2' } as never });
  return db.node.findUniqueOrThrow({ where: { id: n.id }, include: { memory: true, outgoingEdges: true, incomingEdges: true } });
}

describe('items 2 and 3: every guarded field, against literals and a whole-memory control', () => {
  it('the literal table covers exactly the guarded fields (a field added to the guard is decided here too)', () => {
    expect(Object.keys(EMPTY).sort()).toEqual([...BRANCH_GUARDED_FIELDS].sort());
  });

  for (const field of BRANCH_GUARDED_FIELDS) {
    it(`${field}: a branch-only caller gets the literal empty value`, async () => {
      const m = await alicesMemory();
      const row = await richNode(m.id);
      await activeGrant({ memory: m.id, branch: 'docs' });
      expect(await read(field, row, keyCtx())).toEqual(EMPTY[field]);
    });
  }

  // The control: the same row, read through the same served resolver by a caller of the WHOLE memory, is not the empty value, so
  // the field above is empty because of the guard and not because the fixture holds nothing. Fields the fixture cannot fill from
  // a column (no comment, asset, signing request, worker or validation row here) are listed with their reason.
  const UNFILLED: Record<string, string> = {
    asComment: 'the node is not a comment', asset: 'the node holds no asset', eventCodeUrn: 'the node is no agent event code',
    actionUrn: 'the node is no action', moveLinkWarnings: 'only a move answers it', moveEdgeUrnChanges: 'only a move answers it',
    revisionBytes: 'a revision snapshot is not made here', createdByWorker: 'no worker wrote it', createdByAgent: 'no agent wrote it',
    updatedByWorker: 'no worker wrote it', updatedByAgent: 'no agent wrote it', signatureStatus: 'no signature row',
    signingRequests: 'no signing request', signingRequestsPage: 'no signing request',
    contentValidation: 'no report, and UNVALIDATED is the whole-memory answer too', validationTasks: 'the node has no role rule',
    inheritedFrom: 'a base memory is read through, not stored', commentSummary: 'no comment thread, and the zeros are the whole-memory answer too',
    lintWarnings: 'null without a lint run',
  };
  for (const field of BRANCH_GUARDED_FIELDS) {
    if (field in UNFILLED) continue;
    it(`${field}: a whole-memory grantee reading the same row does NOT get the empty value`, async () => {
      const m = await alicesMemory();
      const row = await richNode(m.id);
      await activeGrant({ memory: m.id });
      const got = await read(field, row, keyCtx());
      expect(got).not.toEqual(EMPTY[field]);
    });
  }

  it('content: a branch-only caller gets the raw stored text; a whole-memory grantee gets the include resolved', async () => {
    const m = await alicesMemory();
    await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'other:secret', name: 's', content: 'SECRET BODY' } as never });
    const row = await richNode(m.id);
    await activeGrant({ memory: m.id, branch: 'docs' });
    expect(await read('content', row, keyCtx())).toBe(row.content);
    const m2 = await alicesMemory();
    await db.node.create({ data: { id: generateId(), memoryId: m2.id, loc: 'other:secret', name: 's', content: 'SECRET BODY' } as never });
    const row2 = await richNode(m2.id);
    await activeGrant({ memory: m2.id });
    const whole = String(await read('content', row2, keyCtx()));
    expect(whole).toContain('SECRET BODY');
    expect(whole).not.toContain('{{>');
  });
});

// ── item 4 ───────────────────────────────────────────────────────────────────────────────────────────────────────────────

describe('item 4: the SQL arm\'s `:` boundary, on its own (the Prisma re-judge is a second layer, not this pin)', () => {
  /** Run `branchSqlClause` as a WHERE over `nodes`, binding each value as a numbered placeholder, and return the locs it admits. */
  async function admitted(memoryId: string, rows: Array<{ memoryId: string; prefixes: string[] }>): Promise<string[]> {
    const values: unknown[] = [];
    const bind = (v: unknown) => { values.push(v); return '$' + String(values.length); };
    const clause = branchSqlClause(rows, bind);
    const scopeParam = '$' + String(values.length + 1);
    const out = await db.$queryRawUnsafe<Array<{ loc: string }>>(
      `SELECT loc FROM nodes WHERE memory_id = ANY(${scopeParam}::text[]) AND ${clause}`, ...values, [memoryId],
    );
    return out.map((r) => r.loc).sort(); // sorted here, not by the database: its collation must not matter
  }

  it('a prefix admits itself and what is under it on a `:`, never a sibling that merely starts with it', async () => {
    const m = await alicesMemory();
    for (const loc of ['a:b', 'a:b:c', 'a:b:c:d', 'a:bc', 'a:b-x', 'a', 'a:', 'ab', 'a:b2:c']) {
      await db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc } as never });
    }
    expect(await admitted(m.id, [{ memoryId: m.id, prefixes: ['a:b'] }])).toEqual(['a:b', 'a:b:c', 'a:b:c:d']);
  });

  it('`_` and `%` in a prefix are literal', async () => {
    const m = await alicesMemory();
    for (const loc of ['a_b', 'a_b:c', 'axb', 'axb:c', 'a%b', 'a%b:c', 'aZZb:c']) {
      await db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc } as never });
    }
    expect(await admitted(m.id, [{ memoryId: m.id, prefixes: ['a_b'] }])).toEqual(['a_b', 'a_b:c']);
    expect(await admitted(m.id, [{ memoryId: m.id, prefixes: ['a%b'] }])).toEqual(['a%b', 'a%b:c']);
  });

  it('a quote or backslash in a prefix is data, never SQL', async () => {
    const m = await alicesMemory();
    for (const loc of ["q'x", "q'x:c", 'q\\x', 'q\\x:c', 'qxx', 'qxx:c']) {
      await db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc } as never });
    }
    expect(await admitted(m.id, [{ memoryId: m.id, prefixes: ["q'x"] }])).toEqual(["q'x", "q'x:c"]);
    expect(await admitted(m.id, [{ memoryId: m.id, prefixes: ['q\\x'] }])).toEqual(['q\\x', 'q\\x:c']);
  });

  it('several prefixes are a union, and a memory with no branch row is untouched', async () => {
    const m = await alicesMemory();
    const free = await alicesMemory();
    for (const loc of ['x', 'x:1', 'y:1', 'z']) await db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: loc } as never });
    await db.node.create({ data: { id: generateId(), memoryId: free.id, loc: 'anything', name: 'n' } as never });
    expect(await admitted(m.id, [{ memoryId: m.id, prefixes: ['x', 'y:1'] }])).toEqual(['x', 'x:1', 'y:1']);
    expect(await admitted(free.id, [{ memoryId: m.id, prefixes: ['x'] }])).toEqual(['anything']);
  });

  it('no branch rows, or a row with no prefix, adds no clause', () => {
    expect(branchSqlClause(undefined, () => '$1')).toBe('');
    expect(branchSqlClause([{ memoryId: 'm', prefixes: [] }], () => '$1')).toBe('');
  });
});

// ── items 8 and 9 ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A database handle that fails the test on any use: proves a path never reached the database. */
const tripwireDb = new Proxy({}, {
  get: (_t, k) => {
    if (k === 'then' || typeof k === 'symbol') return undefined; // inspection and thenable probes are not database use
    throw new Error(`database touched: ${String(k)}`);
  },
});

describe('item 8: a direct call with no caller context (the stated contract)', () => {
  it('answers the original resolver, synchronously: the guard speaks for a caller, and there is none', () => {
    const guarded = withBranchNodeGuard({ outgoingEdges: (p: { marker: string }) => p.marker }) as unknown as NodeResolvers;
    expect(guarded.outgoingEdges!({ memoryId: 'm1', marker: 'raw' }, {}, undefined, undefined)).toBe('raw');
    expect(guarded.outgoingEdges!({ memoryId: 'm1', marker: 'raw' }, {}, {}, undefined)).toBe('raw');
  });
});

describe('item 9: a caller that cannot hold a branch grant never reaches the branch map', () => {
  const guarded = () => withBranchNodeGuard({ outgoingEdges: (p: { marker: string }) => p.marker }) as unknown as NodeResolvers;
  const row = { memoryId: 'm1', marker: 'raw' };

  it('a signed-in person: the original answer, synchronously, with no database read and no promise', () => {
    const r = guarded().outgoingEdges!(row, {}, { db: tripwireDb, userId: 'u1', roles: [] }, undefined);
    expect(r).toBe('raw');
    expect(r).not.toBeInstanceOf(Promise);
  });

  it('a session-bound key, an impersonated caller and a caller with no App likewise', () => {
    for (const ctx of [
      { db: tripwireDb, appId: 'a1', sessionId: 's1' },
      { db: tripwireDb, appId: 'a1', impersonation: { by: 'x' } },
      { db: tripwireDb, roles: [] },
    ]) {
      expect(guarded().outgoingEdges!(row, {}, ctx, undefined)).toBe('raw');
    }
  });

  it('a pure App key still consults the branch map (the control: the short-circuit is not a blanket bypass)', async () => {
    // Async wrapper: a synchronous throw from the guard also counts as reaching the database.
    await expect((async () => guarded().outgoingEdges!(row, {}, { db: tripwireDb, appId: 'a1', appKeyId: 'k1' }, undefined))()).rejects.toThrow(/database touched/);
  });
});

// ── BLIND F1: the short-circuit equals the branch map, shape by shape ────────────────────────────────────────────────────────

describe('the item-9 short-circuit decides exactly as isBranchOnlyMemory does, for every caller shape', () => {
  const shapes: Array<{ name: string; ctx: () => Record<string, unknown>; canHoldBranch: boolean }> = [
    { name: 'pure App key', ctx: () => ({ ...keyAuth() }), canHoldBranch: true },
    { name: 'userless run of the App', ctx: () => ({ appId: app.id, roles: [], clientId: `run:${generateId()}` }), canHoldBranch: true },
    { name: 'key with a session', ctx: () => ({ ...keyAuth(), sessionId: generateId() }), canHoldBranch: false },
    { name: 'key with a user', ctx: () => ({ ...keyAuth(), userId: alice }), canHoldBranch: false },
    { name: 'impersonated key', ctx: () => ({ ...keyAuth(), impersonation: { by: alice } }), canHoldBranch: false },
    { name: 'a person with no App', ctx: () => ({ userId: alice, roles: [] }), canHoldBranch: false },
  ];
  for (const sh of shapes) {
    it(sh.name, async () => {
      const m = await alicesMemory();
      await activeGrant({ memory: m.id, branch: 'docs' });
      const fresh = () => ({ db, ...sh.ctx() }) as unknown as Context;
      expect(isPureAppKeyShape(fresh() as never)).toBe(sh.canHoldBranch);
      // The invariant the short-circuit rests on: a caller it skips is never branch-only, so skipping cannot change the answer.
      const branchOnly = await isBranchOnlyMemory(fresh(), m.id);
      if (!sh.canHoldBranch) expect(branchOnly).toBe(false);
      // And the served field agrees: a skipped caller gets the field's own answer, a branch-only one the empty value.
      const row = await db.node.create({ data: { id: generateId(), memoryId: m.id, loc: 'docs:x', name: 'x', content: 'c' } as never });
      const guarded = withBranchNodeGuard({ outgoingEdges: (p: { outgoingEdges: unknown }) => p.outgoingEdges }) as unknown as NodeResolvers;
      const got = await guarded.outgoingEdges!({ ...row, outgoingEdges: [{ marker: 'own' }] }, {}, fresh(), undefined);
      expect(got).toEqual(branchOnly ? [] : [{ marker: 'own' }]);
    });
  }
});

// ── BLIND F2: the guard acts on every guarded field, whatever the fixture holds ──────────────────────────────────────────────

describe('items 2 and 3, fixture-independent: each guarded field is empty for a branch-only node and its own resolver for a whole reader', () => {
  it('with sentinel original resolvers, branch-only gets the literal empty value and a whole reader the sentinel, field by field', async () => {
    const SENTINEL = { sentinel: true };
    const originals = Object.fromEntries(BRANCH_GUARDED_FIELDS.map((f) => [f, () => SENTINEL]));
    const wrapped = withBranchNodeGuard(originals) as unknown as NodeResolvers;
    const branchMem = await alicesMemory();
    const wholeMem = await alicesMemory();
    await activeGrant({ memory: branchMem.id, branch: 'docs' });
    await activeGrant({ memory: wholeMem.id });
    const wrong: string[] = [];
    const ctx = keyCtx(); // one context: the branch map is memoized per request, as in a real query
    for (const field of BRANCH_GUARDED_FIELDS) {
      const args = field === 'signingRequestsPage' ? {} : undefined;
      const b = await wrapped[field]!({ memoryId: branchMem.id, content: EMPTY.content }, args, ctx, undefined);
      const w = await wrapped[field]!({ memoryId: wholeMem.id, content: EMPTY.content }, args, ctx, undefined);
      if (b === SENTINEL || JSON.stringify(b) !== JSON.stringify(EMPTY[field])) wrong.push(`${field}: branch-only answered ${JSON.stringify(b)}`);
      if (w !== SENTINEL) wrong.push(`${field}: a whole reader did not reach the original resolver`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);
});
