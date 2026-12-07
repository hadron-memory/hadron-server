/**
 * #6210: the hand-run step that removes one organization's mint records. A dry run counts and writes nothing; an
 * apply needs the count a dry run printed and writes nothing when it differs; only the five mint columns change, and
 * only in the memories the named organization owns.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../src/shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../src/shared/test/helpers.js';
import { generateId } from '../../src/shared/lib/id.js';
import { main } from './unmint-organization.js';

const url = () => process.env.DATABASE_URL!;
async function run(argv: string[], env: NodeJS.ProcessEnv = { DATABASE_URL: url() }) {
  const lines: string[] = [];
  const code = await main(argv, { env, log: (l) => lines.push(l) });
  return { code, lines };
}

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
    expect(lines.at(-1)).toMatch(/ dry_run organization=\S+ organization_deleted=false memories=2 minted_nodes=5 minted_specs=4 in_org_apps_not_owned=0 \(to remove them: --apply --expect 5\)$/);
    expect(lines.join('\n')).not.toContain(other.id);
    expect(await mintedCount(own.id)).toBe(4);
    expect(await mintedCount(ownDeleted.id)).toBe(1);
  });

  it('--apply removes all five columns from the organization\'s nodes, live, deleted and in a deleted memory, and nothing else', async () => {
    const before = await db.node.findMany({ where: { memoryId: own.id }, orderBy: { loc: 'asc' } });
    const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', '5']);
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
    expect((await run(['--org', 'own.example', '--apply', '--expect', '5'])).code).toBe(0);
    const again = await run(['--org', 'own.example', '--apply', '--expect', '0']);
    expect(again.code).toBe(0);
    expect(again.lines[0]).toMatch(/unminted_nodes=0$/);
    const dry = await run(['--org', 'own.example']);
    expect(dry.lines).toHaveLength(1);
    expect(dry.lines[0]).toContain('memories=0 minted_nodes=0 minted_specs=0');
  });

  it('--expect that differs from what it finds writes nothing and says both numbers', async () => {
    for (const expected of ['4', '6', '0']) {
      const { code, lines } = await run(['--org', 'own.example', '--apply', '--expect', expected]);
      expect(code).toBe(1);
      expect(lines).toEqual([`db.unmint_organization.expectation_failed expected=${expected} found=5 (nothing written; run the dry run again)`]);
    }
    expect(await mintedCount(own.id)).toBe(4);
    expect(await mintedCount(ownDeleted.id)).toBe(1);
  });

  it('a mint made after the dry run is seen: the apply with the old count refuses', async () => {
    await run(['--org', 'own.example']);
    await db.node.updateMany({ where: { memoryId: own.id, loc: 'pas:040' }, data: { mintedAt: new Date(), mintedByInfo: 'later' } });
    expect((await run(['--org', 'own.example', '--apply', '--expect', '5'])).code).toBe(1);
    expect(await mintedCount(own.id)).toBe(5);
  });

  it('a memory a person owns inside one of the organization\'s Apps is counted apart and not touched', async () => {
    const org = await db.organization.findUniqueOrThrow({ where: { urn: 'own.example' } });
    const user = await db.user.create({ data: { githubId: 621001, githubUsername: 'unmint-user', handle: 'unmint-user', roles: [] } });
    const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'a', urn: 'own.example:a' } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'app', urn: 'own.example:app' } });
    const personal = await db.memory.create({ data: {
      id: generateId(), ownerUserId: user.id, userId: user.id, appId: app.id, userMemoryOfAgentId: agent.id,
      urn: 'unmint-user:app:personal', name: 'personal', class: 'personal',
    } });
    await node(personal.id, 'pas:010', { tags: ['spec'], ...mintRecord });
    const dry = await run(['--org', 'own.example']);
    expect(dry.lines.at(-1)).toContain('minted_nodes=5 minted_specs=4 in_org_apps_not_owned=1');
    expect((await run(['--org', 'own.example', '--apply', '--expect', '5'])).code).toBe(0);
    expect(await mintedCount(personal.id)).toBe(1);
  });

  it('an unknown organization is refused before anything is read or written', async () => {
    for (const argv of [['--org', 'nobody.example'], ['--org', 'nobody.example', '--apply', '--expect', '0'], ['--org', 'OWN.example']]) {
      const { code, lines } = await run(argv);
      expect(code).toBe(1);
      expect(lines).toEqual(['db.unmint_organization.organization_not_found']);
    }
    expect(await mintedCount(own.id)).toBe(4);
  });

  it('usage: --org is required, --apply and --expect travel together, and nothing else is accepted', async () => {
    const bad = [
      [], ['--apply'], ['--org'], ['--org', ''], ['--org', '--apply'], ['--org', 'own.example', '--apply'],
      ['--org', 'own.example', '--expect', '5'], ['--org', 'own.example', '--apply', '--expect'],
      ['--org', 'own.example', '--apply', '--expect', '-1'], ['--org', 'own.example', '--apply', '--expect', '5.0'],
      ['--org', 'own.example', '--apply', '--expect', '05'], ['--org', 'own.example', '--apply', '--expect', '1e1'],
      ['--org', 'own.example', '--org', 'other.example'], ['--org', 'own.example', '--all'], ['own.example'],
      ['--org', 'own.example', '--apply', '--apply', '--expect', '5'],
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
    expect(lines[0]).toMatch(/^db\.unmint_organization\.failed error=\w+( code=\w+)?$/);
    expect(lines[0]).not.toMatch(/hunter2|127\.0\.0\.1|nobody/);
  });
});
