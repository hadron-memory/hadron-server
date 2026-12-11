/**
 * #6153: `core`'s slot `beforeMemoryReconfigured` (`src/modules/core/needs.ts`), at the two doors that ask it.
 *
 * Before the slot, `updateMemory` (when it sets a Git source) and `encryptMemory` (on a first encryption) asked
 * `platform`'s question code directly and worded the refusal themselves. Now they ask `core`'s register, and
 * `platform` answers and words it (`platform/lib/questions/memoryContainment.ts`). The tests that pinned this before
 * (`resolvers.questions1641.test.ts`) read only the code; this file holds the rest, through the real resolvers:
 *
 * - the whole refusal at each door (message and extensions, as the doors worded them before), and that nothing was
 *   written; so a door that names the other change, or a filler that words one change as the other, fails here;
 * - each door asks once, for its own change, with its transaction, and only where it asked before: `updateMemory` not
 *   when it sets no source;
 * - the refusal keeps its place among the door's checks where a test can reach the neighbour: before the URN rename at
 *   `updateMemory`, before the vector-index check at `encryptMemory`;
 * - the slot is required: with nothing filling it the server does not start and both doors refuse, also for a memory
 *   that holds no log; a composition with no module above `core` fills it on purpose with a filler that holds nothing,
 *   and then both doors admit.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { generateId } from '../../shared/lib/id.js';
import { assertRequiredNeedsFilled, NeedsSlotTakenError, NeedsUnfilledError, unfilledRequiredNeeds } from '../../shared/lib/needs.js';
import { coreNeeds, type MemoryReconfiguration } from '../../modules/core/needs.js';
import { platformAccessRules } from '../../modules/platform/lib/auth/memoryAccessRules.js';
import { questionLogBeforeMemoryReconfigured } from '../../modules/platform/lib/questions/memoryContainment.js';
import { encryptWithSecret } from '../../modules/platform/test/encryptMemoryWithSecret.js';
import { resolvers, type Context } from '../api/graphql/schema/resolvers.js';
import { provideCoreNeeds } from '../hooks.js';

let owner: { id: string };
let orgId: string;
let restore: (() => void) | null = null;

const as = (userId = owner.id): Context => ({ db, userId, roles: [] });
const M = resolvers.Mutation as unknown as Record<string, (p: unknown, a: unknown, c: Context) => Promise<any>>;
const SOURCE = 'https://github.com/x/y';
const dataKey = Buffer.alloc(32, 7).toString('base64');

const refusalOf = async (p: Promise<unknown>): Promise<GraphQLError> => {
  try { await p; } catch (e) { return e as GraphQLError; }
  throw new Error('expected a refusal');
};

/** A memory of the organization, `private` (the one class that encrypts) or `knowledge`, with a question log or not. */
async function memory(opts: { log?: boolean; memoryClass?: 'private' | 'knowledge' } = {}): Promise<{ id: string; urn: string }> {
  const made = await M.createMemory(null, { orgRef: orgId, name: `m-${generateId().slice(-6).toLowerCase()}`, memoryClass: opts.memoryClass ?? 'private' }, as());
  if (opts.log) await M.createQuestionLog(null, { memoryRef: made.id, loc: 'questions', defaultDeciders: [owner.id] }, as());
  return made;
}
const mirror = (id: string, extra: Record<string, unknown> = {}) => M.updateMemory(null, { ref: id, source: SOURCE, ...extra }, as());
const encrypt = (id: string) => encryptWithSecret(null, { memoryRef: id, dataKey }, as());
const stored = (id: string) => db.memory.findUniqueOrThrow({ where: { id }, select: { source: true, isEncrypted: true, urn: true, name: true } });

/** Empty `core`'s register and put back every slot but `beforeMemoryReconfigured`, as the composition filled them. */
function emptyReconfiguredSlot(): void {
  const removal = coreNeeds.use('beforeMemoryRemoved');
  const families = coreNeeds.use('ownedNodeFamilies');
  restore = coreNeeds.clearForTests();
  coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
  coreNeeds.provide('beforeMemoryRemoved', 'platform', removal);
  coreNeeds.provide('ownedNodeFamilies', 'platform', families);
}

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Reconfigured Org', urn: 'reconfigured.example' } });
  orgId = org.id;
  owner = await db.user.create({ data: { githubId: 615311, githubUsername: 'rc-owner', handle: 'rc-owner', roles: [] } });
  await db.orgMember.create({ data: { organizationId: org.id, userId: owner.id, role: 'ADMIN' } });
});
afterEach(() => { restore?.(); restore = null; });

describe('who fills it', () => {
  it('the composition names `platform`, and fills the slot again after it was emptied', () => {
    expect(coreNeeds.providers().beforeMemoryReconfigured).toEqual(['platform']);
    restore = coreNeeds.clearForTests();
    coreNeeds.provide('memoryAccessRules', 'platform', platformAccessRules);
    expect(coreNeeds.providers().beforeMemoryReconfigured).toEqual([]);
    provideCoreNeeds();
    expect(coreNeeds.providers().beforeMemoryReconfigured).toEqual(['platform']);
    expect(coreNeeds.use('beforeMemoryReconfigured')).toBe(questionLogBeforeMemoryReconfigured);
  });

  it('is one module: a second module that provides is refused', () => {
    expect(() => coreNeeds.provide('beforeMemoryReconfigured', 'another', async () => {})).toThrow(NeedsSlotTakenError);
    expect(coreNeeds.providers().beforeMemoryReconfigured).toEqual(['platform']);
  });
});

describe('a memory that holds a question log, through the real doors', () => {
  it('updateMemory refuses the Git mirror with the words it used before, and writes nothing', async () => {
    const m = await memory({ log: true, memoryClass: 'knowledge' });
    const e = await refusalOf(mirror(m.id));
    expect(e.message).toBe('This memory holds a question log, so it cannot be git-mirrored.');
    expect(e.extensions).toEqual({ memoryId: m.id, code: 'QUESTION_LOG_MIRRORED' });
    expect((await stored(m.id)).source).toBeNull();
  });

  it('updateMemory that sets no source is not asked, and the update goes through', async () => {
    const m = await memory({ log: true, memoryClass: 'knowledge' });
    await M.updateMemory(null, { ref: m.id, name: 'still fine' }, as());
    expect((await stored(m.id)).name).toBe('still fine');
  });

  it('encryptMemory refuses with the words it used before, and leaves the memory plaintext', async () => {
    const m = await memory({ log: true });
    const e = await refusalOf(encrypt(m.id));
    expect(e.message).toBe('This memory holds a question log, so it cannot be encrypted.');
    expect(e.extensions).toEqual({ memoryId: m.id, code: 'QUESTION_LOG_ENCRYPTED' });
    expect((await stored(m.id)).isEncrypted).toBe(false);
  });

  it('a memory with no log is mirrored and encrypted', async () => {
    const plain = await memory({ memoryClass: 'knowledge' });
    await mirror(plain.id);
    expect((await stored(plain.id)).source).toBe(SOURCE);
    const priv = await memory();
    await encrypt(priv.id);
    expect((await stored(priv.id)).isEncrypted).toBe(true);
  });
});

describe('what each door asks', () => {
  it('each door asks once, for its own change, with its transaction; an update that sets no source does not ask', async () => {
    const [plain, priv] = [await memory({ memoryClass: 'knowledge' }), await memory()];
    const asked: string[] = [];
    emptyReconfiguredSlot();
    coreNeeds.provide('beforeMemoryReconfigured', 'recorder', async (tx, r: MemoryReconfiguration) => {
      // An interactive transaction's client has no `$transaction` of its own; the shared client has.
      asked.push(`${r.memoryId === plain.id ? 'plain' : r.memoryId === priv.id ? 'priv' : r.memoryId} ${r.change} ${'$transaction' in tx ? 'client' : 'tx'}`);
    });
    await M.updateMemory(null, { ref: plain.id, name: 'no source' }, as());
    await mirror(plain.id);
    await encrypt(priv.id);
    expect(asked).toEqual(['plain git-mirror tx', 'priv encryption tx']);
  });
});

describe('where each door asks: its place among the checks in the transaction', () => {
  // The neighbouring checks in the transaction repeat checks made before it opens, so only a change made between the
  // two reads could reach them. A filler stands in for that change: it sees, and sets, what the door's own
  // transaction holds at the moment of the ask.
  it('updateMemory asks before it records the rename: a rename sent with the source is not yet recorded or applied', async () => {
    const m = await memory({ memoryClass: 'knowledge' });
    const seen: unknown[] = [];
    emptyReconfiguredSlot();
    coreNeeds.provide('beforeMemoryReconfigured', 'recorder', async (tx, r) => {
      seen.push(await tx.urnAlias.count({ where: { entityId: r.memoryId } }), (await tx.memory.findUniqueOrThrow({ where: { id: r.memoryId } })).urn);
    });
    await mirror(m.id, { urn: 'renamed' });
    expect(seen).toEqual([0, m.urn]);
    expect(await db.urnAlias.count({ where: { entityId: m.id } })).toBe(1);
  });

  it('encryptMemory asks before the vector-index check in its transaction', async () => {
    // The index is turned on between the check before the transaction and the transaction (the first `$transaction`
    // of the call is the flip's), so only the check inside it sees the index; the log is there throughout.
    const m = await memory({ log: true });
    let turnedOn = false;
    const racing = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== '$transaction') return Reflect.get(target, prop, receiver);
        return async (...args: unknown[]) => {
          if (!turnedOn) { turnedOn = true; await db.memory.update({ where: { id: m.id }, data: { vectorIndexEnabled: true } }); }
          return (target.$transaction as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    const e = await refusalOf(encryptWithSecret(null, { memoryRef: m.id, dataKey }, { db: racing, userId: owner.id, roles: [] } as Context));
    expect(turnedOn).toBe(true);
    expect(e.extensions).toEqual({ memoryId: m.id, code: 'QUESTION_LOG_ENCRYPTED' });
    // Without the log, the same race meets the vector-index check inside the transaction.
    await db.memory.update({ where: { id: m.id }, data: { vectorIndexEnabled: false } });
    await db.node.deleteMany({ where: { memoryId: m.id, role: 'question.log' } });
    turnedOn = false;
    const next = await refusalOf(encryptWithSecret(null, { memoryRef: m.id, dataKey }, { db: racing, userId: owner.id, roles: [] } as Context));
    expect(turnedOn).toBe(true);
    expect(next.message).toBe('Disable the vector index (or acknowledge the inversion disclosure) before encrypting.');
  });
});

describe('with nothing filling the slot', () => {
  it('does not start: the start check names the slot', () => {
    emptyReconfiguredSlot();
    expect(unfilledRequiredNeeds()).toEqual(['core.beforeMemoryReconfigured']);
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
  });

  it('both doors refuse, also for a memory that holds no log, and write nothing', async () => {
    const [plain, priv] = [await memory({ memoryClass: 'knowledge' }), await memory()];
    emptyReconfiguredSlot();
    await expect(mirror(plain.id)).rejects.toBeInstanceOf(NeedsUnfilledError);
    await expect(encrypt(priv.id)).rejects.toBeInstanceOf(NeedsUnfilledError);
    expect((await stored(plain.id)).source).toBeNull();
    expect((await stored(priv.id)).isEncrypted).toBe(false);
  });
});

describe('a composition with no module above `core`', () => {
  it('says so with a filler that holds nothing, and then both doors admit, a memory with a log too', async () => {
    const [logged, priv] = [await memory({ log: true, memoryClass: 'knowledge' }), await memory({ log: true })];
    emptyReconfiguredSlot();
    coreNeeds.provide('beforeMemoryReconfigured', 'memory-only', async () => {});
    expect(unfilledRequiredNeeds()).toEqual([]);
    await mirror(logged.id);
    expect((await stored(logged.id)).source).toBe(SOURCE);
    await encrypt(priv.id);
    expect((await stored(priv.id)).isEncrypted).toBe(true);
  });
});
