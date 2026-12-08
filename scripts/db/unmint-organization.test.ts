/**
 * #6210: the hand-run step that removes one organization's mint records. A dry run reads and writes nothing; an
 * apply needs the count and the fingerprint a dry run printed and writes nothing when either differs; only the five
 * mint columns change, and only in the memories the named organization owns that are not a person's.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { main, type UnmintOrganizationIo } from './unmint-organization.js';

const url = () => process.env.DATABASE_URL!;
async function run(argv: string[], env: NodeJS.ProcessEnv = { DATABASE_URL: url() }, io: Partial<UnmintOrganizationIo> = {}) {
  const lines: string[] = [];
  const code = await main(argv, { env, log: (l) => lines.push(l), ...io });
  return { code, lines };
}
/** What a dry run tells the operator to pass to the apply. */
async function dryRun(org = 'own.example') {
  const { lines } = await run(['--org', org]);
  const m = /--apply --expect (\d+) --fingerprint ([0-9a-f]{64})\)$/.exec(lines.at(-1)!);
  if (!m) throw new Error(`no apply arguments in: ${lines.at(-1)}`);
  return { expect: m[1]!, fingerprint: m[2]!, lines };
}
const apply = async (org = 'own.example', io: Partial<UnmintOrganizationIo> = {}) => {
  const seen = await dryRun(org);
  return run(['--org', org, '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint], undefined, io);
};
const FP = 'a'.repeat(64);

const MINTED_AT = new Date('2026-11-02T10:00:00Z');
const UPDATED_AT = new Date('2026-11-03T10:00:00Z');
const mintRecord = { mintedAt: MINTED_AT, mintedBy: 'user-1', mintedRevNo: 3, mintedHash: 'h'.repeat(64) };
const node = (memoryId: string, loc: string, extra: Record<string, unknown> = {}) => db.node.create({
  data: { id: generateId(), memoryId, loc, name: loc, content: `Body ${loc}`, updatedAt: UPDATED_AT, ...extra },
});
const mintColumns = { mintedAt: true, mintedBy: true, mintedByInfo: true, mintedRevNo: true, mintedHash: true } as const;
const unminted = { mintedAt: null, mintedBy: null, mintedByInfo: null, mintedRevNo: null, mintedHash: null };
const mintedCount = (memoryId: string) => db.node.count({ where: { memoryId, mintedAt: { not: null } } });

let own: { id: string };
let ownDeleted: { id: string };
let other: { id: string };

/** Hadron-like: a live memory (two minted specs, one minted non-spec, one tombstone, one draft) and a deleted one. */
beforeEach(async () => {
  await cleanDb(db);
  const mine = await createDbOrgAndGraph(db, { orgName: 'own.example', graphName: 'specs' });
  own = mine.graph;
  ownDeleted = await db.memory.create({ data: {
    id: generateId(), organizationId: mine.org.id, urn: 'own.example:old', name: 'old', class: 'knowledge', deletedAt: new Date(),
  } });
  other = (await createDbOrgAndGraph(db, { orgName: 'other.example', graphName: 'specs' })).graph;
  await node(own.id, 'pas:010', { tags: ['spec'], ...mintRecord });
  await node(own.id, 'pas:020', { role: 'spec.rule', mintedAt: MINTED_AT, mintedByInfo: 'app:legacy' });
  await node(own.id, 'notes', { ...mintRecord });
  await node(own.id, 'pas:030', { tags: ['spec'], ...mintRecord, deletedAt: new Date() });
  await node(own.id, 'pas:040', { tags: ['spec'] });
  await node(ownDeleted.id, 'pas:010', { tags: ['spec'], ...mintRecord });
  await node(other.id, 'pas:010', { tags: ['spec'], ...mintRecord });
});

describe('unmint-organization', () => {
  it('a dry run counts per memory and in total, names the apply, and writes nothing', async () => {
    const everyNode = () => db.node.findMany({ orderBy: { id: 'asc' } });
    const before = await everyNode();
    const { code, lines } = await run(['--org', 'own.example']);
    expect(await everyNode()).toEqual(before);
    expect(code).toBe(0);
    expect(lines).toContain(`db.unmint_organization.memory id=${own.id} minted_nodes=4 minted_specs=3 memory_deleted=false`);
    expect(lines).toContain(`db.unmint_organization.memory id=${ownDeleted.id} minted_nodes=1 minted_specs=1 memory_deleted=true`);
    expect(lines).toHaveLength(3);
    expect(lines.at(-1)).toMatch(/ dry_run organization=\S+ organization_deleted=false memories=2 minted_nodes=5 minted_specs=4 org_personal_not_touched=0 org_apps_person_owned_not_touched=0 fingerprint=([0-9a-f]{64}) \(to remove them: --apply --expect 5 --fingerprint \1\)$/);
    // The same records give the same fingerprint again.
    expect((await dryRun()).fingerprint).toBe((await dryRun()).fingerprint);
    expect(lines.join('\n')).not.toContain(other.id);
    expect(await mintedCount(own.id)).toBe(4);
    expect(await mintedCount(ownDeleted.id)).toBe(1);
  });

  it('--apply removes all five columns from the organization\'s nodes, live, deleted and in a deleted memory, and nothing else', async () => {
    const before = await db.node.findMany({ where: { memoryId: own.id }, orderBy: { loc: 'asc' } });
    const { code, lines } = await apply();
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/ applied organization=\S+ unminted_nodes=5$/);
    for (const memoryId of [own.id, ownDeleted.id]) {
      for (const n of await db.node.findMany({ where: { memoryId }, select: mintColumns })) expect(n).toEqual(unminted);
    }
    // Everything but the mint record is as it was: content, tags, role, the tombstone, and `updated_at`.
    const after = await db.node.findMany({ where: { memoryId: own.id }, orderBy: { loc: 'asc' } });
    expect(after.map((n) => ({ ...n, ...unminted }))).toEqual(before.map((n) => ({ ...n, ...unminted })));
    expect(after.every((n) => n.updatedAt.getTime() === UPDATED_AT.getTime())).toBe(true);
    // Another organization's mint record is untouched.
    expect(await db.node.findFirstOrThrow({ where: { memoryId: other.id }, select: mintColumns })).toMatchObject({
      mintedAt: MINTED_AT, mintedBy: 'user-1', mintedRevNo: 3,
    });
  });

  it('a second apply finds nothing, and a dry run after it counts none', async () => {
    expect((await apply()).code).toBe(0);
    const again = await apply();
    expect(again.code).toBe(0);
    expect(again.lines[0]).toMatch(/unminted_nodes=0$/);
    const dry = await run(['--org', 'own.example']);
    expect(dry.lines).toHaveLength(1);
    expect(dry.lines[0]).toContain('memories=0 minted_nodes=0 minted_specs=0');
  });

  it('a count that differs from what it finds writes nothing and says both numbers', async () => {
    const { fingerprint } = await dryRun();
    for (const expected of ['4', '6', '0']) {
      const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', expected, '--fingerprint', fingerprint]);
      expect(code).toBe(1);
      expect(lines).toEqual([`db.unmint_organization.expectation_failed expected=${expected} found=5 fingerprint_matches=true (nothing written; run the dry run again)`]);
    }
    expect(await mintedCount(own.id)).toBe(4);
    expect(await mintedCount(ownDeleted.id)).toBe(1);
  });

  it('the right count with another fingerprint writes nothing', async () => {
    const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', '5', '--fingerprint', FP]);
    expect(code).toBe(1);
    expect(lines).toEqual(['db.unmint_organization.expectation_failed expected=5 found=5 fingerprint_matches=false (nothing written; run the dry run again)']);
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('a mint made after the dry run is seen: one more record, and the apply refuses', async () => {
    const seen = await dryRun();
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:040' }, data: { mintedAt: new Date(), mintedByInfo: 'later' } });
    expect((await run(['--org', 'own.example', '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint])).code).toBe(1);
    expect(await mintedCount(own.id)).toBe(5);
  });

  it('a replacement that keeps the count is seen: one record gone and another node minted, and the apply refuses', async () => {
    const seen = await dryRun();
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'notes' }, data: unminted });
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:040' }, data: { mintedAt: new Date(), mintedByInfo: 'later' } });
    expect((await dryRun()).expect).toBe('5');
    const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint]);
    expect(code).toBe(1);
    expect(lines[0]).toContain('expected=5 found=5 fingerprint_matches=false');
    // The mint the operator never saw is still there.
    expect((await db.node.findFirstOrThrow({ where: { memoryId: own.id, loc: 'pas:040' } })).mintedByInfo).toBe('later');
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('the same record on another node is seen: the fingerprint names the node, not only the values', async () => {
    const seen = await dryRun();
    const record = await db.node.findFirstOrThrow({ where: { memoryId: own.id, loc: 'notes' }, select: mintColumns });
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'notes' }, data: unminted });
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:040' }, data: record });
    const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint]);
    expect(code).toBe(1);
    expect(lines[0]).toContain('expected=5 found=5 fingerprint_matches=false');
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('a mint made again on the same node is seen: each of its values changes the fingerprint', async () => {
    const seen = await dryRun();
    const changes: Array<Record<string, unknown>> = [
      { mintedAt: new Date('2026-11-02T10:00:00.001Z') }, { mintedRevNo: 4 }, { mintedHash: 'i'.repeat(64) },
      { mintedBy: 'user-2' }, { mintedByInfo: 'app:other' },
    ];
    for (const data of changes) {
      const before = await db.node.findFirstOrThrow({ where: { memoryId: own.id, loc: 'pas:010' }, select: mintColumns });
      await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:010' }, data });
      const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint]);
      expect([data, code]).toEqual([data, 1]);
      expect(lines[0]).toContain('found=5 fingerprint_matches=false');
      await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:010' }, data: before });
    }
    expect((await apply()).code).toBe(0);
  });

  describe('a person\'s memory is counted apart and not touched', () => {
    let user: { id: string };
    let org: { id: string };
    beforeEach(async () => {
      org = await db.organization.findUniqueOrThrow({ where: { urn: 'own.example' } });
      user = await db.user.create({ data: { githubId: 621001, githubUsername: 'unmint-user', handle: 'unmint-user', roles: [] } });
    });

    it('a personal and a private memory stored under the organization', async () => {
      const mine = [];
      for (const cls of ['personal', 'private']) {
        const m = await db.memory.create({ data: {
          id: generateId(), organizationId: org.id, userId: user.id, urn: `own.example:${cls}-of-user`, name: cls, class: cls,
        } });
        await node(m.id, 'pas:010', { tags: ['spec'], ...mintRecord });
        mine.push(m);
      }
      const dry = await dryRun();
      expect(dry.lines).toHaveLength(3);
      for (const m of mine) expect(dry.lines.join('\n')).not.toContain(m.id);
      expect(dry.lines.at(-1)).toContain('minted_nodes=5 minted_specs=4 org_personal_not_touched=2 org_apps_person_owned_not_touched=0');
      expect((await apply()).code).toBe(0);
      for (const m of mine) expect(await mintedCount(m.id)).toBe(1);
      expect(await mintedCount(own.id)).toBe(0);
    });

    it('a memory a person owns inside one of the organization\'s Apps', async () => {
      const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'a', urn: 'own.example:a' } });
      const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'app', urn: 'own.example:app' } });
      const personal = await db.memory.create({ data: {
        id: generateId(), ownerUserId: user.id, userId: user.id, appId: app.id, userMemoryOfAgentId: agent.id,
        urn: 'unmint-user:app:personal', name: 'personal', class: 'personal',
      } });
      await node(personal.id, 'pas:010', { tags: ['spec'], ...mintRecord });
      const dry = await dryRun();
      expect(dry.lines.at(-1)).toContain('minted_nodes=5 minted_specs=4 org_personal_not_touched=0 org_apps_person_owned_not_touched=1');
      expect((await apply()).code).toBe(0);
      expect(await mintedCount(personal.id)).toBe(1);
    });
  });

  describe('beside other writers (a second connection)', () => {
    const other = () => new PrismaClient({ datasourceUrl: url() });
    /** Hold `sql`'s row locks on a second connection until the returned function is called. */
    async function hold(sql: string) {
      const client = other();
      let release!: () => void;
      const released = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => { locked = r; });
      const done = client.$transaction(async (tx) => {
        await tx.$queryRawUnsafe(sql);
        locked();
        await released;
      }, { timeout: 30_000 });
      await isLocked;
      return async () => { release(); await done; await client.$disconnect(); };
    }
    /** From a second connection, with a short wait: does `sql` get its lock? */
    async function blocked(sql: string): Promise<boolean> {
      const client = other();
      try {
        await client.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '200ms'`);
          await tx.$queryRawUnsafe(sql);
          throw new Error('rollback');
        });
        return false;
      } catch (e) {
        if ((e as Error).message === 'rollback') return false;
        if ((e as { meta?: { code?: string } }).meta?.code === '55P03') return true;
        throw e;
      } finally {
        await client.$disconnect();
      }
    }

    it.each([
      ['a node row it would change is held (a write in flight)', () => `SELECT id FROM nodes WHERE memory_id = '${own.id}' AND loc = 'pas:010' FOR UPDATE`],
      ['a memory row is held (a mint past its memory lock, or a transfer)', () => `SELECT id FROM memories WHERE id = '${own.id}' FOR UPDATE`],
    ])('%s: the apply gives up at its lock timeout, writes nothing and logs no message', async (_name, sql) => {
      const seen = await dryRun();
      const release = await hold(sql());
      try {
        const started = Date.now();
        const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint], undefined, { lockTimeoutMs: 300 });
        expect(code).toBe(1);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toMatch(/^db\.unmint_organization\.failed error=\w+( code=\w+)? pg=55P03$/);
        expect(Date.now() - started).toBeLessThan(5_000);
      } finally {
        await release();
      }
      expect(await mintedCount(own.id)).toBe(4);
      expect(await mintedCount(ownDeleted.id)).toBe(1);
      // With the holder gone, the same arguments go through.
      expect((await run(['--org', 'own.example', '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint])).code).toBe(0);
    });

    it('while it holds its locks, a transfer of the memory and a mint of it both wait, and an ordinary node insert does not', async () => {
      const otherOrg = await db.organization.findUniqueOrThrow({ where: { urn: 'other.example' } });
      const seen: Record<string, boolean> = {};
      const { code } = await apply('own.example', { onLocked: async () => {
        seen.transfer = await blocked(`UPDATE memories SET organization_id = '${otherOrg.id}' WHERE id = '${own.id}'`);
        seen.mintMemoryLock = await blocked(`SELECT id FROM memories WHERE id = '${own.id}' FOR UPDATE`);
        seen.mintedNode = await blocked(`SELECT id FROM nodes WHERE memory_id = '${own.id}' AND loc = 'pas:010' FOR UPDATE`);
        seen.unmintedNode = await blocked(`SELECT id FROM nodes WHERE memory_id = '${own.id}' AND loc = 'pas:040' FOR UPDATE`);
        seen.otherOrgMemory = await blocked(`SELECT id FROM memories WHERE id = '${other.id}' FOR UPDATE`);
        seen.insertKeyShare = await blocked(`SELECT id FROM memories WHERE id = '${own.id}' FOR KEY SHARE`);
      } });
      expect(code).toBe(0);
      expect(seen).toEqual({
        transfer: true, mintMemoryLock: true, mintedNode: true, unmintedNode: false, otherOrgMemory: false, insertKeyShare: false,
      });
    });
  });

  it('an unknown organization is refused before anything is read or written', async () => {
    for (const argv of [['--org', 'nobody.example'], ['--org', 'nobody.example', '--apply', '--expect', '0', '--fingerprint', FP], ['--org', 'OWN.example']]) {
      const { code, lines } = await run(argv);
      expect(code).toBe(1);
      expect(lines).toEqual(['db.unmint_organization.organization_not_found']);
    }
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('usage: --org is required, --apply, --expect and --fingerprint travel together, and nothing else is accepted', async () => {
    const full = ['--org', 'own.example', '--apply', '--expect', '5', '--fingerprint', FP];
    const bad = [
      [], ['--apply'], ['--org'], ['--org', ''], ['--org', '--apply'], ['--org', 'own.example', '--apply'],
      ['--org', 'own.example', '--expect', '5'], ['--org', 'own.example', '--fingerprint', FP],
      ['--org', 'own.example', '--apply', '--expect', '5'], ['--org', 'own.example', '--apply', '--fingerprint', FP],
      ['--org', 'own.example', '--expect', '5', '--fingerprint', FP],
      ['--org', 'own.example', '--apply', '--expect', '--fingerprint', FP],
      ...['-1', '5.0', '05', '1e1', ''].map((n) => ['--org', 'own.example', '--apply', '--expect', n, '--fingerprint', FP]),
      ...['abc', FP.slice(1), `${FP}a`, FP.toUpperCase(), `g${FP.slice(1)}`].map((f) => ['--org', 'own.example', '--apply', '--expect', '5', '--fingerprint', f]),
      ['--org', 'own.example', '--org', 'other.example'], ['--org', 'own.example', '--all'], ['own.example'],
      [...full, '--apply'], [...full, '--expect', '5'], [...full, '--fingerprint', FP],
    ];
    for (const argv of bad) {
      const { code, lines } = await run(argv);
      expect([argv, code]).toEqual([argv, 2]);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('db.unmint_organization.usage');
    }
    expect((await run(['--org', 'own.example'], {})).lines).toEqual(['db.unmint_organization.database_url_missing']);
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('a failure logs the error\'s class and never the URL, and exits 1', async () => {
    const badUrl = 'postgresql://nobody:hunter2@127.0.0.1:1/none?connect_timeout=2';
    const { code, lines } = await run(['--org', 'own.example'], { DATABASE_URL: badUrl });
    expect(code).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^db\.unmint_organization\.failed error=\w+( code=\w+)?( pg=\w+)?$/);
    expect(lines[0]).not.toMatch(/hunter2|127\.0\.0\.1|nobody/);
  });
});
