/**
 * #6210: the hand-run step that removes one organization's mint records. A dry run reads and writes nothing; an
 * apply needs the count and the fingerprint a dry run printed and writes nothing when either differs; only the five
 * mint columns change, and only in the memories the named organization owns that are not a person's. The apply
 * writes its own backup: exactly the records it removes, and no file when it removes nothing.
 */
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '../../src/generated/prisma/index.js';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { main, mintRecordFingerprint, type UnmintOrganizationIo } from './unmint-organization.js';

const url = () => process.env.DATABASE_URL!;
async function run(argv: string[], env: NodeJS.ProcessEnv = { DATABASE_URL: url() }, io: Partial<UnmintOrganizationIo> = {}) {
  const lines: string[] = [];
  const code = await main(argv, { env, log: (l) => lines.push(l), ...io });
  return { code, lines };
}
/** What a dry run tells the operator to pass to the apply. */
async function dryRun(org = 'own.example') {
  const { lines } = await run(['--org', org]);
  const m = /--apply --expect (\d+) --fingerprint ([0-9a-f]{64}) --backup <new file>\)$/.exec(lines.at(-1)!);
  if (!m) throw new Error(`no apply arguments in: ${lines.at(-1)}`);
  return { expect: m[1]!, fingerprint: m[2]!, lines };
}
/** A path for a backup file that does not exist yet; every call gives another one. */
const backupDir = mkdtempSync(join(tmpdir(), 'unmint-backup-'));
let backupNo = 0;
const newBackup = () => join(backupDir, `records-${process.pid}-${++backupNo}.jsonl`);
const applyArgs = (seen: { expect: string; fingerprint: string }, backup = newBackup(), org = 'own.example') =>
  ['--org', org, '--apply', '--expect', seen.expect, '--fingerprint', seen.fingerprint, '--backup', backup];
const apply = async (org = 'own.example', io: Partial<UnmintOrganizationIo> = {}, backup = newBackup()) => {
  const seen = await dryRun(org);
  return { ...(await run(applyArgs(seen, backup, org), undefined, io)), backup, seen };
};
/** The records a backup file holds, as the fingerprint function takes them. */
const readBackup = (path: string) => readFileSync(path, 'utf8').split('\n').filter(Boolean)
  .map((l) => JSON.parse(l) as { id: string; minted_at: string; minted_by: string | null; minted_by_info: string | null; minted_rev_no: number | null; minted_hash: string | null })
  .map((r) => ({ ...r, minted_at: new Date(r.minted_at) }));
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
    expect(lines.at(-1)).toMatch(/ dry_run organization=\S+ organization_deleted=false memories=2 minted_nodes=5 minted_specs=4 org_personal_not_touched=0 org_apps_person_owned_not_touched=0 fingerprint=([0-9a-f]{64}) \(to remove them: --apply --expect 5 --fingerprint \1 --backup <new file>\)$/);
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
    expect(lines[0]).toMatch(/ applied organization=\S+ unminted_nodes=5 backup_records=5$/);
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
    expect(again.lines[0]).toMatch(/unminted_nodes=0 backup_records=0$/);
    // An apply that removes nothing still leaves its (empty) file: the path is the record that it ran.
    expect(readFileSync(again.backup, 'utf8')).toBe('');
    const dry = await run(['--org', 'own.example']);
    expect(dry.lines).toHaveLength(1);
    expect(dry.lines[0]).toContain('memories=0 minted_nodes=0 minted_specs=0');
  });

  it('a count that differs from what it finds writes nothing and says both numbers', async () => {
    const { fingerprint } = await dryRun();
    for (const expected of ['4', '6', '0']) {
      const backup = newBackup();
      const { code, lines } = await run(applyArgs({ expect: expected, fingerprint }, backup));
      expect(existsSync(backup)).toBe(false);
      expect(code).toBe(1);
      expect(lines).toEqual([`db.unmint_organization.expectation_failed expected=${expected} found=5 fingerprint_matches=true (nothing written; run the dry run again)`]);
    }
    expect(await mintedCount(own.id)).toBe(4);
    expect(await mintedCount(ownDeleted.id)).toBe(1);
  });

  it('the right count with another fingerprint writes nothing', async () => {
    const backup = newBackup();
    const { code, lines } = await run(applyArgs({ expect: '5', fingerprint: FP }, backup));
    expect(existsSync(backup)).toBe(false);
    expect(code).toBe(1);
    expect(lines).toEqual(['db.unmint_organization.expectation_failed expected=5 found=5 fingerprint_matches=false (nothing written; run the dry run again)']);
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('a mint made after the dry run is seen: one more record, and the apply refuses', async () => {
    const seen = await dryRun();
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:040' }, data: { mintedAt: new Date(), mintedByInfo: 'later' } });
    expect((await run(applyArgs(seen))).code).toBe(1);
    expect(await mintedCount(own.id)).toBe(5);
  });

  it('a replacement that keeps the count is seen: one record gone and another node minted, and the apply refuses', async () => {
    const seen = await dryRun();
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'notes' }, data: unminted });
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:040' }, data: { mintedAt: new Date(), mintedByInfo: 'later' } });
    expect((await dryRun()).expect).toBe('5');
    const { code, lines } = await run(applyArgs(seen));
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
    const { code, lines } = await run(applyArgs(seen));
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
      const { code, lines } = await run(applyArgs(seen));
      expect([data, code]).toEqual([data, 1]);
      expect(lines[0]).toContain('found=5 fingerprint_matches=false');
      await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:010' }, data: before });
    }
    expect((await apply()).code).toBe(0);
  });

  describe('the backup the apply writes', () => {
    it('holds exactly the records that were removed: the dry run\'s fingerprint, every value, one line per node, mode 0600', async () => {
      const before = await db.node.findMany({
        where: { memoryId: { in: [own.id, ownDeleted.id] }, mintedAt: { not: null } }, orderBy: { id: 'asc' },
        select: { id: true, ...mintColumns },
      });
      const { code, backup, seen } = await apply();
      expect(code).toBe(0);
      const records = readBackup(backup);
      expect(mintRecordFingerprint(records)).toBe(seen.fingerprint);
      expect(records).toEqual(before.map((n) => ({
        id: n.id, minted_at: n.mintedAt, minted_by: n.mintedBy, minted_by_info: n.mintedByInfo, minted_rev_no: n.mintedRevNo, minted_hash: n.mintedHash,
      })));
      expect(statSync(backup).mode & 0o777).toBe(0o600);
      // No record of another organization, and none of a node that kept its record.
      const otherNode = await db.node.findFirstOrThrow({ where: { memoryId: other.id, mintedAt: { not: null } } });
      expect(records.map((r) => r.id)).not.toContain(otherNode.id);
    });

    it('a mint made between the dry run and the apply is never removed without being in a backup: the apply refuses and leaves no file', async () => {
      const seen = await dryRun();
      await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:040' }, data: { mintedAt: new Date(), mintedByInfo: 'later' } });
      const backup = newBackup();
      expect((await run(applyArgs(seen, backup))).code).toBe(1);
      expect(existsSync(backup)).toBe(false);
      // The next dry run and apply take it, and it is in THAT run's file.
      const second = await apply();
      expect(second.code).toBe(0);
      const later = await db.node.findFirstOrThrow({ where: { memoryId: own.id, loc: 'pas:040' } });
      expect(readBackup(second.backup).find((r) => r.id === later.id)).toMatchObject({ minted_by_info: 'later' });
    });

    it('an existing file is never overwritten: the apply refuses and removes nothing', async () => {
      const seen = await dryRun();
      const backup = newBackup();
      writeFileSync(backup, 'an earlier backup\n');
      const { code, lines } = await run(applyArgs(seen, backup));
      expect(code).toBe(1);
      expect(lines).toEqual(['db.unmint_organization.backup_failed code=EEXIST (nothing written; --backup must name a file that does not exist, in a directory that does)']);
      expect(readFileSync(backup, 'utf8')).toBe('an earlier backup\n');
      expect(await mintedCount(own.id)).toBe(4);
    });

    it('a path that cannot be written removes nothing', async () => {
      const seen = await dryRun();
      const { code, lines } = await run(applyArgs(seen, join(backupDir, 'no-such-directory', 'records.jsonl')));
      expect(code).toBe(1);
      expect(lines[0]).toContain('db.unmint_organization.backup_failed code=ENOENT');
      expect(await mintedCount(own.id)).toBe(4);
    });

    it('a run that fails after writing the file removes the file again, and the same path works for the next attempt', async () => {
      const seen = await dryRun();
      const backup = newBackup();
      const failed = await run(applyArgs(seen, backup), undefined, { onLocked: async () => {
        expect(existsSync(backup)).toBe(true);
        throw new Error('fails after the backup, before the update');
      } });
      expect(failed.code).toBe(1);
      expect(existsSync(backup)).toBe(false);
      expect(await mintedCount(own.id)).toBe(4);
      expect((await run(applyArgs(seen, backup))).code).toBe(0);
      expect(readBackup(backup)).toHaveLength(5);
    });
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
    const secondConnection = () => new PrismaClient({ datasourceUrl: url() });
    /** Hold `sql`'s row locks on a second connection until the returned function is called. */
    async function hold(sql: string) {
      const client = secondConnection();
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
      const client = secondConnection();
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
        const { code, lines } = await run(applyArgs(seen), undefined, { lockTimeoutMs: 300 });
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
      expect((await run(applyArgs(seen))).code).toBe(0);
    });

    it('a minted node moved into one of its memories after the locks are taken keeps its record (the update names the locked ids)', async () => {
      const arrival = await db.node.findFirstOrThrow({ where: { memoryId: other.id, mintedAt: { not: null } } });
      const { code, lines, backup } = await apply('own.example', { onLocked: async () => {
        // Committed on a second connection before the script's update runs.
        const client = secondConnection();
        try {
          await client.$executeRawUnsafe(`UPDATE nodes SET memory_id = '${own.id}', loc = 'arrived-late' WHERE id = '${arrival.id}'`);
        } finally {
          await client.$disconnect();
        }
      } });
      expect(code).toBe(0);
      expect(lines[0]).toMatch(/unminted_nodes=5 backup_records=5$/);
      expect(await db.node.findUniqueOrThrow({ where: { id: arrival.id }, select: { memoryId: true, ...mintColumns } }))
        .toMatchObject({ memoryId: own.id, mintedAt: MINTED_AT, mintedRevNo: 3 });
      expect(readBackup(backup).map((r) => r.id)).not.toContain(arrival.id);
      // It is the next dry run's to show.
      expect((await dryRun()).expect).toBe('1');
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
    for (const argv of [['--org', 'nobody.example'], ['--org', 'nobody.example', '--apply', '--expect', '0', '--fingerprint', FP, '--backup', newBackup()], ['--org', 'OWN.example']]) {
      const { code, lines } = await run(argv);
      expect(code).toBe(1);
      expect(lines).toEqual(['db.unmint_organization.organization_not_found']);
    }
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('usage: --org is required, --apply, --expect, --fingerprint and --backup travel together, and nothing else is accepted', async () => {
    const B = '/nonexistent/never-written.jsonl';
    const full = ['--org', 'own.example', '--apply', '--expect', '5', '--fingerprint', FP, '--backup', B];
    const without = (flag: string) => { const i = full.indexOf(flag); return [...full.slice(0, i), ...full.slice(i + (flag === '--apply' ? 1 : 2))]; };
    const bad = [
      [], ['--apply'], ['--org'], ['--org', ''], ['--org', '--apply'], ['--org', 'own.example', '--apply'],
      // Any one of the four alone, and any one of the four missing.
      ['--org', 'own.example', '--expect', '5'], ['--org', 'own.example', '--fingerprint', FP], ['--org', 'own.example', '--backup', B],
      without('--apply'), without('--expect'), without('--fingerprint'), without('--backup'),
      [...without('--backup'), '--backup'], [...without('--backup'), '--backup', ''], [...without('--backup'), '--backup', '--apply'],
      [...without('--expect'), '--expect'],
      ...['-1', '5.0', '05', '1e1', ''].map((n) => [...without('--expect'), '--expect', n]),
      ...['abc', FP.slice(1), `${FP}a`, FP.toUpperCase(), `g${FP.slice(1)}`].map((f) => [...without('--fingerprint'), '--fingerprint', f]),
      ['--org', 'own.example', '--org', 'other.example'], ['--org', 'own.example', '--all'], ['own.example'],
      [...full, '--apply'], [...full, '--expect', '5'], [...full, '--fingerprint', FP], [...full, '--backup', B],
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
