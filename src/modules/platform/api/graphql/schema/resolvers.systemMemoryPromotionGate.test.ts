/**
 * Promoting an existing memory to an Agent's system memory (createAgent's
 * `systemMemoryId`, updateAgent's first attach and its locked re-check) is
 * gated on the TARGET, not only on the caller's role in the org:
 *
 * - the caller must be able to read the target. A missing, deleted or
 *   unreadable target answers one `MEMORY_NOT_FOUND`, byte for byte
 *   (cor:api:140:03, an unreadable memory answers as a missing one);
 * - a memory an Agent holds for one person (`userMemoryOfAgentId`) or for an
 *   App (`sharedMemoryOfAgentId`) is never promoted, even by its owner.
 *
 * One helper beside `assertNotInstallMemory` answers both, at all three sites.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { serveEveryAgent } from '../../../test/servedBootPrompt.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { waitForLockWaitersOfType } from '../../../../../shared/test/lockWait.js';
import { assertNotAgentHolding } from '../../../lib/agentSystemMemory.js';

vi.mock('../../../../../tools/gh/integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../../../../tools/gh/integrations/github/syncGraphFromGithub.js', () => ({
  syncGraphFromGithub: vi.fn().mockResolvedValue({ error: null }),
}));

const M = resolvers.Mutation as any;

const userCtx = (userId: string): Context => ({ db, userId, roles: ['READER'] }) as Context;

async function refusal(p: Promise<unknown>): Promise<GraphQLError> {
  try {
    await p;
  } catch (e) {
    return e as GraphQLError;
  }
  throw new Error('expected a rejection');
}

/** The bytes a client sees: message plus every extension. */
// #4140: a not-found now names the caller's OWN reference (cor:api:140:03), so ONLY that ref is masked before
// answers are compared: missing, deleted and unreadable must still be byte-identical apart from it. #4218: any
// OTHER 32-hex token (a hidden memory's id, an owner org's id) stays in the bytes, so a leak fails the compare.
const wire = (e: GraphQLError, callerRef: string) => JSON.stringify({
  message: e.message.split(callerRef).join('<ref>'),
  extensions: e.extensions ?? ((e as unknown as { code?: string }).code ? { code: (e as unknown as { code: string }).code } : {}),
});

let org: { id: string; urn: string };
let admin: { id: string }; // org ADMIN, cannot read the holding
let reader: { id: string }; // org READER who chats with the Agent
let ownerAdmin: { id: string }; // org ADMIN who chats with the Agent (owns their holding)
let agentA: { id: string; systemMemoryId: string };
let holding: { id: string }; // reader's per-user holding of Agent A
let ownHolding: { id: string }; // ownerAdmin's per-user holding of Agent A

async function seedConversations(systemMemoryId: string) {
  const nodes = [
    { loc: 'conversations:research', name: 'research', data: { stageOrder: ['scope'], isSetup: false } },
    { loc: 'conversations:research:scope', name: 'scope', data: { promptRef: 'prompts:research:scope' } },
    { loc: 'prompts:research', name: 'research' },
    { loc: 'prompts:research:scope', name: 'scope', content: 'Scope the research.' },
  ];
  for (const n of nodes) {
    await db.node.create({ data: {
      id: generateId(), memoryId: systemMemoryId, loc: n.loc, name: n.name, nodeType: 'system',
      data: ((n as { data?: object }).data ?? null) as never, content: (n as { content?: string }).content ?? null,
    } });
  }
}

async function holdingOf(userId: string): Promise<{ id: string }> {
  // #4046: seed a retained holding directly; an org READER cannot start an App-less definition-driven chat.
  // Promotion tests still exercise the exact App-less knowledge holding discriminator.
  return db.memory.create({ data: {
    urn: `${org.urn}:holding-${generateId()}`, name: 'Retained holding', class: 'knowledge',
    visibility: 'ORGANIZATION', organizationId: org.id,
    userMemoryOfAgentId: agentA.id, createdBy: userId,
  }, select: { id: true } });
}

/** An org Agent with no system memory yet (the updateAgent first-attach shape). */
async function brainlessAgent(name: string): Promise<{ id: string }> {
  const created = await M.createAgent({}, { orgRef: org.id, name }, userCtx(admin.id));
  await db.agent.update({ where: { id: created.id }, data: { systemMemoryId: null } });
  return { id: created.id };
}

async function expectUnpromoted(memoryId: string) {
  const m = await db.memory.findUniqueOrThrow({ where: { id: memoryId } });
  expect(m.class).toBe('knowledge');
  expect(await db.agent.findFirst({ where: { systemMemoryId: memoryId } })).toBeNull();
}

/**
 * A context whose FIRST plain `memory.findUnique` on `memoryId` (updateAgent's
 * pre-lock read) answers the row with its holding links cleared, as if the
 * link landed after that read. The deciding transaction's re-read is real.
 */
function staleHoldingCtx(userId: string, memoryId: string): { ctx: Context; staleReads: () => number } {
  let stale = 0;
  const memoryDelegate = new Proxy(db.memory, {
    get(target, prop, receiver) {
      if (prop === 'findUnique') {
        return async (args: any) => {
          const row = await (target as any).findUnique(args);
          if (stale === 0 && row?.id === memoryId && !args?.select) {
            stale++;
            return { ...row, userMemoryOfAgentId: null, sharedMemoryOfAgentId: null };
          }
          return row;
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const staleDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'memory') return memoryDelegate;
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { ctx: { db: staleDb as typeof db, userId, roles: ['READER'] } as Context, staleReads: () => stale };
}

beforeEach(async () => {
  await cleanDb(db);
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({
    data: { id: generateId(), name: 'promote-gate', urn: `promote-gate-${suffix}.com` },
  });
  const mk = (n: number) =>
    db.user.create({ data: { id: generateId(), githubId: 930240 + n, githubUsername: `promote-${n}-${suffix}`, roles: ['READER'] } });
  admin = await mk(1);
  reader = await mk(2);
  ownerAdmin = await mk(3);
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: admin.id, role: 'ADMIN' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: reader.id, role: 'READER' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: ownerAdmin.id, role: 'ADMIN' } });

  agentA = await M.createAgent({}, { orgRef: org.id, name: 'Agent A', visibility: 'ORGANIZATION' }, userCtx(admin.id));
  await seedConversations(agentA.systemMemoryId);
  await serveEveryAgent(db);

  holding = await holdingOf(reader.id);
  ownHolding = await holdingOf(ownerAdmin.id);
});

describe('fixture', () => {
  it('the holdings are App-less knowledge memories linked to Agent A, and the admin cannot read the reader\'s', async () => {
    for (const h of [holding, ownHolding]) {
      const m = await db.memory.findUniqueOrThrow({ where: { id: h.id } });
      expect(m).toMatchObject({ class: 'knowledge', appId: null, userMemoryOfAgentId: agentA.id, organizationId: org.id });
    }
    const { getAccessibleMemoryIds } = await import('../../../../core/api/graphql/schema/resolvers.helpers.js');
    expect(await getAccessibleMemoryIds(userCtx(admin.id), holding.id)).toEqual([]);
    expect(await getAccessibleMemoryIds(userCtx(ownerAdmin.id), ownHolding.id)).toEqual([ownHolding.id]);
  });
});

describe('createAgent(systemMemoryId)', () => {
  it('an org ADMIN who cannot read a member\'s holding cannot promote it', async () => {
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: holding.id }, userCtx(admin.id)));
    expect(JSON.parse(wire(err, holding.id))).toEqual({ message: 'MEMORY_NOT_FOUND: nothing found for the given ref.', extensions: { code: 'MEMORY_NOT_FOUND' } });
    await expectUnpromoted(holding.id);
  });

  it('the holding\'s own owner cannot promote it either', async () => {
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: ownHolding.id }, userCtx(ownerAdmin.id)));
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toBe("A memory an Agent holds for a person or an App cannot become an Agent's system memory.");
    await expectUnpromoted(ownHolding.id);
  });

  it('unreadable, missing and deleted targets answer byte-identically', async () => {
    const deleted = await db.memory.create({
      data: { id: generateId(), name: 'gone', urn: `gone-${generateId()}`, organizationId: org.id, class: 'knowledge', deletedAt: new Date() },
    });
    const answers = [];
    for (const target of [holding.id, generateId(), deleted.id]) {
      answers.push(wire(await refusal(M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: target }, userCtx(admin.id))), target));
    }
    expect(new Set(answers).size).toBe(1);
    expect(JSON.parse(answers[0]!)).toEqual({ message: 'MEMORY_NOT_FOUND: nothing found for the given ref.', extensions: { code: 'MEMORY_NOT_FOUND' } });
  });

  it('CONTROL: a readable plain org memory is still promoted', async () => {
    const plain = await db.memory.create({
      data: { id: generateId(), name: 'plain', urn: `plain-${generateId()}`, organizationId: org.id, class: 'knowledge' },
    });
    const b = await M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: plain.id }, userCtx(admin.id));
    expect(b.systemMemoryId).toBe(plain.id);
    expect((await db.memory.findUniqueOrThrow({ where: { id: plain.id } })).class).toBe('system');
  });
});

describe('updateAgent(systemMemoryId) first attach', () => {
  it('pre-lock site: an org ADMIN who cannot read a member\'s holding cannot attach it', async () => {
    const c = await brainlessAgent('C');
    const err = await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: holding.id }, userCtx(admin.id)));
    expect(JSON.parse(wire(err, holding.id))).toEqual({ message: 'MEMORY_NOT_FOUND: nothing found for the given ref.', extensions: { code: 'MEMORY_NOT_FOUND' } });
    await expectUnpromoted(holding.id);
  });

  it('pre-lock site: the holding\'s owner cannot attach it', async () => {
    const c = await brainlessAgent('C');
    const err = await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: ownHolding.id }, userCtx(ownerAdmin.id)));
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toBe("A memory an Agent holds for a person or an App cannot become an Agent's system memory.");
    await expectUnpromoted(ownHolding.id);
  });

  it('locked site: a holding link that lands after the pre-lock read is refused under the locks', async () => {
    const c = await brainlessAgent('C');
    const { ctx, staleReads } = staleHoldingCtx(ownerAdmin.id, ownHolding.id);
    const err = await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: ownHolding.id }, ctx));
    expect(staleReads()).toBe(1); // the pre-lock read really saw no link
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toBe("A memory an Agent holds for a person or an App cannot become an Agent's system memory.");
    await expectUnpromoted(ownHolding.id);
    expect((await db.agent.findUniqueOrThrow({ where: { id: c.id } })).systemMemoryId).toBeNull();
  });

  it('unreadable, missing and deleted targets answer byte-identically', async () => {
    const c = await brainlessAgent('C');
    const deleted = await db.memory.create({
      data: { id: generateId(), name: 'gone', urn: `gone-${generateId()}`, organizationId: org.id, class: 'knowledge', deletedAt: new Date() },
    });
    const answers = [];
    for (const target of [holding.id, generateId(), deleted.id]) {
      answers.push(wire(await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: target }, userCtx(admin.id))), target));
    }
    expect(new Set(answers).size).toBe(1);
    expect(JSON.parse(answers[0]!)).toEqual({ message: 'MEMORY_NOT_FOUND: nothing found for the given ref.', extensions: { code: 'MEMORY_NOT_FOUND' } });
  });

  it('CONTROL: a readable plain org memory is still attached', async () => {
    const c = await brainlessAgent('C');
    const plain = await db.memory.create({
      data: { id: generateId(), name: 'plain', urn: `plain-${generateId()}`, organizationId: org.id, class: 'knowledge' },
    });
    const updated = await M.updateAgent({}, { ref: c.id, systemMemoryRef: plain.id }, userCtx(admin.id));
    expect(updated.systemMemoryId).toBe(plain.id);
  });
});

describe('createAgent(systemMemoryId) is serialized with a revocation of the caller\'s access', () => {
  it('an org-member removal started while the promotion is deciding waits on its anchors and cannot commit mid-decision', async () => {
    // An org knowledge memory the promoting admin reads and writes through
    // their org membership; the revocation is removing them from the org.
    const target = await db.memory.create({
      data: { id: generateId(), name: 'race-knowledge', urn: `race-k-${generateId()}`, organizationId: org.id, class: 'knowledge' },
    });
    const memberRow = () => db.orgMember.findFirst({ where: { organizationId: org.id, userId: admin.id, deletedAt: null } });
    expect(await memberRow()).not.toBeNull();
    let removal: Promise<unknown> | null = null;
    let removalSettled = false;
    let blockedOnAnchor = false;
    let rowDuringPause: unknown = 'unread';
    // Pause the promotion's write (after its readability decision, inside its
    // transaction) and start the real revocation door from another connection.
    const paused = new Proxy(db, {
      get(base, key) {
        if (key === '$transaction') {
          return (fn: any, ...rest: any[]) => db.$transaction(async (tx: any) => {
            const memory = new Proxy(tx.memory, {
              get(d: any, k) {
                if (k === 'update') {
                  return async (a: any) => {
                    if (a.where?.id === target.id && a.data?.class === 'system' && !removal) {
                      removal = M.removeOrgMember({}, { orgRef: org.id, userRef: admin.id }, userCtx(ownerAdmin.id))
                        .finally(() => { removalSettled = true; });
                      try {
                        await waitForLockWaitersOfType(db, 'advisory', 1, 2_000);
                        blockedOnAnchor = true;
                      } catch { /* not blocked: the mutant case */ }
                      rowDuringPause = await memberRow();
                    }
                    return d.update(a);
                  };
                }
                const v = d[k];
                return typeof v === 'function' ? v.bind(d) : v;
              },
            });
            const wrapped = new Proxy(tx, { get(t: any, k) { if (k === 'memory') return memory; const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
            return fn(wrapped);
          }, ...rest);
        }
        const v = (base as any)[key];
        return typeof v === 'function' ? v.bind(base) : v;
      },
    });

    const b = await M.createAgent({}, { orgRef: org.id, name: 'Race B', systemMemoryRef: target.id }, { ...userCtx(admin.id), db: paused as typeof db } as Context);
    expect(removal).not.toBeNull();
    expect(blockedOnAnchor).toBe(true); // the revocation waited on the promotion's anchors
    expect(rowDuringPause).not.toBeNull(); // and had not committed while the promotion decided
    // Serialized: the promotion decided while the membership was live and
    // committed first; the removal then committed after it.
    expect(b.systemMemoryId).toBe(target.id);
    const removalOutcome = await (removal as unknown as Promise<unknown>).then(() => 'committed', (e: Error) => e.message);
    expect(removalSettled).toBe(true);
    expect(removalOutcome).toBe('committed');
    expect(await memberRow()).toBeNull();
  });
});

describe('the target must be writable, not a group memory, and the platform ADMIN path is explicit', () => {
  const READ_ONLY = /not authorized|forbidden|write/i;
  const GROUP = "A group memory cannot become an Agent's system memory: its members would lose it.";

  async function groupMemory() {
    const g = await db.memory.create({
      data: { id: generateId(), name: 'grp', urn: `grp-${generateId()}`, organizationId: org.id, class: 'group', visibility: 'GROUP' },
    });
    await db.memoryMember.createMany({ data: [
      { memoryId: g.id, userId: ownerAdmin.id, role: 'owner' },
      { memoryId: g.id, userId: admin.id, role: 'reader' },
    ] });
    return g;
  }

  async function expectGroupUntouched(id: string) {
    const m = await db.memory.findUniqueOrThrow({ where: { id } });
    expect(m.class).toBe('group');
    expect(await db.agent.findFirst({ where: { systemMemoryId: id } })).toBeNull();
  }

  it('create: a group READER who is an org ADMIN (the §10 probe) is refused, and nothing changes', async () => {
    const g = await groupMemory();
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: g.id }, userCtx(admin.id)));
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toBe(GROUP);
    await expectGroupUntouched(g.id);
  });

  it('update pre-lock: the same group reader is refused', async () => {
    const g = await groupMemory();
    const c = await brainlessAgent('C');
    const err = await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: g.id }, userCtx(admin.id)));
    expect(err.message).toBe(GROUP);
    await expectGroupUntouched(g.id);
  });

  async function readOnlyTarget() {
    // An org-B knowledge memory the org-A admin reads (a READER of org B) but cannot write.
    const orgB = await db.organization.create({ data: { id: generateId(), name: 'promote-b', urn: `promote-b-${generateId()}.com` } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgB.id, userId: admin.id, role: 'READER' } });
    return db.memory.create({
      data: { id: generateId(), name: 'read-only', urn: `ro-${generateId()}`, organizationId: orgB.id, class: 'knowledge' },
    });
  }

  it('create: a readable but unwritable target is refused by the write gate, not as not-found', async () => {
    const t = await readOnlyTarget();
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: t.id }, userCtx(admin.id)));
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.extensions?.code).toBe('FORBIDDEN');
    expect(err.message).toMatch(READ_ONLY);
    await expectUnpromoted(t.id);
  });

  it('update pre-lock: the same readable but unwritable target is refused by the write gate', async () => {
    const t = await readOnlyTarget();
    const c = await brainlessAgent('C');
    const err = await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: t.id }, userCtx(admin.id)));
    expect(err.extensions?.code).toBe('FORBIDDEN');
    await expectUnpromoted(t.id);
  });

  it('the group OWNER is refused too: a group memory is never promoted', async () => {
    const g = await groupMemory();
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: g.id }, userCtx(ownerAdmin.id)));
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    expect(err.message).toBe(GROUP);
    await expectGroupUntouched(g.id);
  });

  it('a platform ADMIN (an explicit accessible set, not null) may promote a readable org memory, by design', async () => {
    const pa = await db.user.create({ data: { id: generateId(), githubId: 930299, githubUsername: `promote-pa-${generateId()}`, roles: ['ADMIN'] } });
    const plain = await db.memory.create({
      data: { id: generateId(), name: 'plain', urn: `plain-${generateId()}`, organizationId: org.id, class: 'knowledge' },
    });
    const b = await M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: plain.id }, { db, userId: pa.id, roles: ['ADMIN'] } as Context);
    expect(b.systemMemoryId).toBe(plain.id);
  });

  it('a platform ADMIN still gets MEMORY_NOT_FOUND for a deleted target', async () => {
    const pa = await db.user.create({ data: { id: generateId(), githubId: 930298, githubUsername: `promote-pa2-${generateId()}`, roles: ['ADMIN'] } });
    const deleted = await db.memory.create({
      data: { id: generateId(), name: 'gone', urn: `gone-${generateId()}`, organizationId: org.id, class: 'knowledge', deletedAt: new Date() },
    });
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'B', systemMemoryRef: deleted.id }, { db, userId: pa.id, roles: ['ADMIN'] } as Context));
    expect(JSON.parse(wire(err, deleted.id)).extensions.code).toBe('MEMORY_NOT_FOUND');
  });
});

/**
 * A db whose `$transaction` (the promotion's deciding transaction) first runs
 * `before(n)` on the real db and waits for it to commit: an ownership transfer
 * that wins the race between the owner snapshot and the anchors.
 */
function transactionHookDb(before: (n: number) => Promise<void>): { db: typeof db; transactions: () => number } {
  let n = 0;
  const hooked = new Proxy(db, {
    get(base, key) {
      if (key === '$transaction') {
        return async (...args: any[]) => {
          n++;
          await before(n);
          return (db.$transaction as any)(...args);
        };
      }
      const v = (base as any)[key];
      return typeof v === 'function' ? v.bind(base) : v;
    },
  });
  return { db: hooked as typeof db, transactions: () => n };
}

describe('a promotion target whose owner moves before the anchors are held (private#25 LOCAL P2)', () => {
  let orgB: { id: string };
  let orgC: { id: string };
  let foreignOwner: { id: string }; // OWNER of B and C; the caller is in neither
  const NOT_FOUND = { message: 'MEMORY_NOT_FOUND: nothing found for the given ref.', extensions: { code: 'MEMORY_NOT_FOUND' } };

  beforeEach(async () => {
    const s = generateId().toLowerCase();
    orgB = await db.organization.create({ data: { id: generateId(), name: 'drift-b', urn: `drift-b-${s}.com` } });
    orgC = await db.organization.create({ data: { id: generateId(), name: 'drift-c', urn: `drift-c-${s}.com` } });
    foreignOwner = await db.user.create({ data: { id: generateId(), githubId: 930299, githubUsername: `drift-owner-${s}`, roles: ['READER'] } });
    for (const o of [orgB, orgC]) {
      await db.orgMember.create({ data: { id: generateId(), organizationId: o.id, userId: foreignOwner.id, role: 'OWNER' } });
    }
  });

  const transferTo = (memoryId: string, orgId: string) =>
    M.transferMemoryOwnership({}, { memoryRef: memoryId, orgRef: orgId }, userCtx(foreignOwner.id));
  const knowledgeIn = (orgId: string, name: string) => db.memory.create({
    data: { id: generateId(), name, urn: `${name}-${generateId()}`, organizationId: orgId, class: 'knowledge' },
  });

  it('create: an unreadable target moved between foreign orgs answers the uniform not-found, not an ownership error', async () => {
    const secret = await knowledgeIn(orgB.id, 'secret');
    const hook = transactionHookDb(async (n) => { if (n === 1) await transferTo(secret.id, orgC.id); });
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'Drift', systemMemoryRef: secret.id }, { ...userCtx(admin.id), db: hook.db } as Context));
    expect(JSON.parse(wire(err, secret.id))).toEqual(NOT_FOUND);
    expect((await db.memory.findUniqueOrThrow({ where: { id: secret.id } })).organizationId).toBe(orgC.id); // the transfer really won
    await expectUnpromoted(secret.id);
  });

  it('create: a readable target moved to an org the caller cannot read answers the uniform not-found', async () => {
    const target = await knowledgeIn(org.id, 'moving');
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: foreignOwner.id, role: 'OWNER' } });
    const hook = transactionHookDb(async (n) => { if (n === 1) await transferTo(target.id, orgC.id); });
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'Drift', systemMemoryRef: target.id }, { ...userCtx(admin.id), db: hook.db } as Context));
    expect(JSON.parse(wire(err, target.id))).toEqual(NOT_FOUND);
    expect(hook.transactions()).toBe(2); // decided again, under the new owner's anchors
    await expectUnpromoted(target.id);
  });

  it('create: a target moved to another org the caller CAN read is decided again under its new owner (owner refusal, after a retry)', async () => {
    const target = await knowledgeIn(org.id, 'moving-readable');
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: foreignOwner.id, role: 'OWNER' } });
    await db.orgMember.create({ data: { id: generateId(), organizationId: orgC.id, userId: admin.id, role: 'ADMIN' } });
    const hook = transactionHookDb(async (n) => { if (n === 1) await transferTo(target.id, orgC.id); });
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'Drift', systemMemoryRef: target.id }, { ...userCtx(admin.id), db: hook.db } as Context));
    expect(err).toBeInstanceOf(GraphQLError);
    expect(err.message).not.toMatch(/ownership changed/i);
    expect(err.extensions?.code).not.toBe('MEMORY_NOT_FOUND'); // readable: the owner-congruence refusal speaks
    expect(hook.transactions()).toBe(2);
    await expectUnpromoted(target.id);
  });

  it('create: an owner that keeps moving runs out of attempts with the uniform not-found', async () => {
    const target = await knowledgeIn(orgB.id, 'churn');
    const hook = transactionHookDb(async (n) => { await transferTo(target.id, n % 2 === 1 ? orgC.id : orgB.id); });
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'Drift', systemMemoryRef: target.id }, { ...userCtx(admin.id), db: hook.db } as Context));
    expect(JSON.parse(wire(err, target.id))).toEqual(NOT_FOUND);
    expect(hook.transactions()).toBe(3);
    await expectUnpromoted(target.id);
  });

  it('update first attach: a target readable at the pre-lock read and moved away before the locks answers the uniform not-found', async () => {
    const c = await brainlessAgent('C');
    const target = await knowledgeIn(org.id, 'moving-u');
    await db.orgMember.create({ data: { id: generateId(), organizationId: org.id, userId: foreignOwner.id, role: 'OWNER' } });
    const hook = transactionHookDb(async (n) => { if (n === 1) await transferTo(target.id, orgC.id); });
    const err = await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: target.id }, { ...userCtx(admin.id), db: hook.db } as Context));
    expect(JSON.parse(wire(err, target.id))).toEqual(NOT_FOUND);
    expect(hook.transactions()).toBe(2);
    await expectUnpromoted(target.id);
    expect((await db.agent.findUniqueOrThrow({ where: { id: c.id } })).systemMemoryId).toBeNull();
  });
});

describe('updateAgent first attach is serialized with a revocation of the caller\'s access (§10 P3-a/b)', () => {
  /**
   * Pause updateAgent's promotion write (after its locked decision) and start
   * removeOrgMember for the promoting admin from another connection: it must
   * wait on the promotion's anchors.
   */
  async function raceUpdate(memberRoles: string[] | undefined) {
    const c = await brainlessAgent('C');
    const target = await db.memory.create({
      data: { id: generateId(), name: 'race-u', urn: `race-u-${generateId()}`, organizationId: org.id, class: 'knowledge' },
    });
    const memberRow = () => db.orgMember.findFirst({ where: { organizationId: org.id, userId: admin.id, deletedAt: null } });
    let removal: Promise<unknown> | null = null;
    let blockedOnAnchor = false;
    let rowDuringPause: unknown = 'unread';
    const paused = new Proxy(db, {
      get(base, key) {
        if (key === '$transaction') {
          return (fn: any, ...rest: any[]) => (typeof fn !== 'function' ? (db.$transaction as any)(fn, ...rest) : db.$transaction(async (tx: any) => {
            const memory = new Proxy(tx.memory, {
              get(d: any, k) {
                if (k === 'update') {
                  return async (a: any) => {
                    if (a.where?.id === target.id && a.data?.class === 'system' && !removal) {
                      removal = M.removeOrgMember({}, { orgRef: org.id, userRef: admin.id }, userCtx(ownerAdmin.id));
                      try {
                        await waitForLockWaitersOfType(db, 'advisory', 1, 2_000);
                        blockedOnAnchor = true;
                      } catch { /* not blocked: the mutant case */ }
                      rowDuringPause = await memberRow();
                    }
                    return d.update(a);
                  };
                }
                const v = d[k];
                return typeof v === 'function' ? v.bind(d) : v;
              },
            });
            const wrapped = new Proxy(tx, { get(t: any, k) { if (k === 'memory') return memory; const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } });
            return fn(wrapped);
          }, ...rest));
        }
        const v = (base as any)[key];
        return typeof v === 'function' ? v.bind(base) : v;
      },
    });
    const updated = await M.updateAgent({}, {
      ref: c.id, systemMemoryRef: target.id, ...(memberRoles ? { memberRoles } : {}),
    }, { ...userCtx(admin.id), db: paused as typeof db } as Context);
    expect(removal).not.toBeNull();
    expect(blockedOnAnchor).toBe(true);
    expect(rowDuringPause).not.toBeNull();
    expect(updated.systemMemoryId).toBe(target.id);
    expect(await (removal as unknown as Promise<unknown>).then(() => 'committed', (e: Error) => e.message)).toBe('committed');
    expect(await memberRow()).toBeNull();
  }

  it('P3-a: memberRoles unchanged, the first-attach anchors alone hold the revoker', async () => {
    await raceUpdate(undefined);
  });

  it('P3-b: memberRoles set, the promotion anchors joined into that single acquisition hold the revoker', async () => {
    await raceUpdate(['owner', 'member']);
  });
});

describe('an App\'s shared holding (sharedMemoryOfAgentId) is never promoted (BLIND P3)', () => {
  // post-push.sql's CHECK ties a shared holding to class='app' with an app_id,
  // so at every door the install refusal answers first; the holding
  // discriminator stays as defense in depth and is pinned directly below.
  async function sharedHolding() {
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'Shared', urn: `${org.urn}:shared-${generateId().toLowerCase()}` } });
    await db.appAgent.create({ data: { appId: app.id, agentId: agentA.id } });
    return db.memory.create({ data: {
      id: generateId(), organizationId: org.id, urn: `${org.urn}:shared-h-${generateId().toLowerCase()}`, name: 'shared-holding',
      class: 'app', appId: app.id, sharedMemoryOfAgentId: agentA.id,
    } });
  }
  const expectHoldingUnpromoted = async (id: string) => {
    const m = await db.memory.findUniqueOrThrow({ where: { id } });
    expect(m.class).toBe('app');
    expect(m.sharedMemoryOfAgentId).toBe(agentA.id);
    expect(await db.agent.findFirst({ where: { systemMemoryId: id } })).toBeNull();
  };

  it('create', async () => {
    const h = await sharedHolding();
    const err = await refusal(M.createAgent({}, { orgRef: org.id, name: 'S', systemMemoryRef: h.id }, userCtx(admin.id)));
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    await expectHoldingUnpromoted(h.id);
  });

  it('update first attach', async () => {
    const c = await brainlessAgent('C');
    const h = await sharedHolding();
    const err = await refusal(M.updateAgent({}, { ref: c.id, systemMemoryRef: h.id }, userCtx(admin.id)));
    expect(err.extensions?.code).toBe('BAD_USER_INPUT');
    await expectHoldingUnpromoted(h.id);
  });

  it('the holding discriminator refuses sharedMemoryOfAgentId on its own', () => {
    expect(() => assertNotAgentHolding({ sharedMemoryOfAgentId: agentA.id, userMemoryOfAgentId: null }))
      .toThrow("A memory an Agent holds for a person or an App cannot become an Agent's system memory.");
    expect(() => assertNotAgentHolding({ sharedMemoryOfAgentId: null, userMemoryOfAgentId: null })).not.toThrow();
  });
});
