/**
 * #5798 item 6: a slug loc is one atom (no `:`), so the four #5640 root-page triggers carry the slug shape in their
 * WHEN clause and never fire for a compound loc (`docs:a`, the bulk of node writes): no per-row `memories` read for a
 * write that can never be the front page. The restore-update trigger fires only when the row comes back to life or
 * changes loc. The catalog pin reads the installed definitions; the behaviour pins (every flag transition still fires,
 * Vera's FIT condition d) live in pushMemoryToGit.rootPageRemovedAt5640.test.ts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbNode, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';

const TRIGGERS = [
  'git_mirror_root_page_hard_delete',
  'git_mirror_root_page_soft_delete',
  'git_mirror_root_page_restore_insert',
  'git_mirror_root_page_restore_update',
] as const;

const defOf = async (name: string) =>
  (await db.$queryRaw<Array<{ d: string }>>`
    SELECT pg_get_triggerdef(t.oid) AS d FROM pg_trigger t
    WHERE t.tgname = ${name} AND t.tgrelid = 'nodes'::regclass AND NOT t.tgisinternal`)[0]?.d ?? '';

describe('#5798 item 6: the root-page triggers skip compound locs in their WHEN clause', () => {
  for (const name of TRIGGERS) {
    it(`${name} fires only for a single-atom loc`, async () => {
      const def = await defOf(name);
      expect(def, `${name} is not installed`).not.toBe('');
      const loc = name.endsWith('delete') ? 'old.loc' : 'new.loc';
      expect(def.toLowerCase()).toContain(`strpos(${loc}, ':'::text) = 0`);
      // The empty-loc guard (the R12 empty-loc root is never the front page) is a cost guard: the capture's own slug
      // check would refuse an empty loc anyway, so no flag outcome can pin it. Its presence in the WHEN is the pin.
      expect(def.toLowerCase()).toContain(`(${loc} <> ''::text)`);
    });
  }

  it('the restore-update trigger fires only when the row comes back or its loc changes', async () => {
    const def = (await defOf('git_mirror_root_page_restore_update')).toLowerCase();
    expect(def).toContain('old.deleted_at is not null');
    expect(def).toContain('old.loc is distinct from new.loc');
  });
});

/** Vera's FIT condition (d): the tightened WHEN still fires for a soft delete, a restore and a move onto the slug loc. */
describe('#5798 item 6: every flag transition still fires under the tightened WHEN', () => {
  let memoryId: string;
  const flagOf = async () =>
    (await db.memory.findUniqueOrThrow({ where: { id: memoryId }, select: { rootPageRemovedAt: true } })).rootPageRemovedAt;
  const node = (loc: string) => createDbNode(db, { id: generateId(), loc, memoryId, name: loc });

  beforeEach(async () => {
    await cleanDb(db);
    memoryId = (await createDbOrgAndGraph(db, { orgName: 'o5798w', graphName: 'm5798w' })).graph.id;
  });

  it('a soft delete of the root page stamps; restoring it clears', async () => {
    const root = await node('m5798w');
    await db.node.update({ where: { id: root.id }, data: { deletedAt: new Date() } });
    expect(await flagOf()).not.toBeNull();
    await db.node.update({ where: { id: root.id }, data: { deletedAt: null } });
    expect(await flagOf()).toBeNull();
  });

  it('a hard delete of the root page stamps; a move of another node onto the slug loc clears', async () => {
    const root = await node('m5798w');
    const other = await node('docs:b');
    await db.node.delete({ where: { id: root.id } });
    expect(await flagOf()).not.toBeNull();
    await db.node.update({ where: { id: other.id }, data: { loc: 'm5798w' } });
    expect(await flagOf()).toBeNull();
  });

  it('a new live node created at the slug loc clears', async () => {
    const root = await node('m5798w');
    await db.node.delete({ where: { id: root.id } });
    expect(await flagOf()).not.toBeNull();
    await node('m5798w');
    expect(await flagOf()).toBeNull();
  });

  it('compound-loc writes leave a set flag alone', async () => {
    const root = await node('m5798w');
    await db.node.delete({ where: { id: root.id } });
    const stamped = await flagOf();
    const child = await node('m5798w:child');
    await db.node.update({ where: { id: child.id }, data: { deletedAt: new Date() } });
    await db.node.update({ where: { id: child.id }, data: { deletedAt: null } });
    expect(await flagOf()).toEqual(stamped);
  });
});
