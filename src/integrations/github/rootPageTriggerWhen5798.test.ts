/**
 * #5798 item 6: a slug loc is one atom (no `:`), so the four #5640 root-page triggers carry the slug shape in their
 * WHEN clause and never fire for a compound loc (`docs:a`, the bulk of node writes): no per-row `memories` read for a
 * write that can never be the front page. The restore-update trigger fires only when the row comes back to life or
 * changes loc. The catalog pin reads the installed definitions; the behaviour pins (every flag transition still fires,
 * Vera's FIT condition d) live in pushMemoryToGit.rootPageRemovedAt5640.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { db } from '../db/client.js';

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
    });
  }

  it('the restore-update trigger fires only when the row comes back or its loc changes', async () => {
    const def = (await defOf('git_mirror_root_page_restore_update')).toLowerCase();
    expect(def).toContain('old.deleted_at is not null');
    expect(def).toContain('old.loc is distinct from new.loc');
  });
});
