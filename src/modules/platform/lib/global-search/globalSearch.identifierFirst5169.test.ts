/**
 * #5169 (scope ruling by Bruce, issuecomment-7254095961) — the portal's `/app/search` calls `globalSearch`, whose node
 * adapter fetches at most PER_ENTITY_CAP (200) candidates before it scores them. The identifier candidates (pk, the
 * direct node-URN/loc predicates, name) take their slots before the text candidates (description, content), so a
 * memory with more than 200 content mentions of a loc cannot crowd out the node at that loc. A candidate-order change
 * inside hrn:node:hadronmemory.com:specs:cor:api:050:03's bounded contract: no scoring, field or schema change.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { globalSearch } from './index.js';
import { ALL_FIELDS, type SearchEntityType, type SearchPrincipal } from './types.js';

let principal: SearchPrincipal;
let devMemory: string;
let notesMemory: string;
let hiddenMemory: string;
let target: string;
let named: string;

// The portal's call: every field, limit 50 (hadron-portal src/routes/app/search/+page.server.ts).
const portal = (query: string, p: SearchPrincipal = principal) =>
  globalSearch(db, { query, fields: [...ALL_FIELDS], entityTypes: ['node'] as SearchEntityType[], limit: 50 }, p);

beforeEach(async () => {
  await cleanDb(db);
  const org = await db.organization.create({ data: { id: generateId(), name: 'Rank Org', urn: 'gs5169.example' } });
  const other = await db.organization.create({ data: { id: generateId(), name: 'Other Org', urn: 'gs5169other.example' } });
  const viewer = await db.user.create({ data: { id: generateId(), handle: `gs5169-${generateId().slice(-6)}` } });
  devMemory = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'gs5169.example:dev', name: 'Dev', class: 'knowledge' } })).id;
  notesMemory = (await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: 'gs5169.example:notes', name: 'Notes', class: 'knowledge' } })).id;
  hiddenMemory = (await db.memory.create({ data: { id: generateId(), organizationId: other.id, urn: 'gs5169other.example:vault', name: 'Vault', class: 'knowledge' } })).id;
  // 250 content mentions, more than the 200-candidate cap, inserted BEFORE the target so table order favours them.
  await db.node.createMany({ data: Array.from({ length: 250 }, (_, i) => ({
    id: generateId(), memoryId: notesMemory, loc: `mention:${i}`, name: `Mention ${i}`, content: 'see dev:preflight first',
  })) });
  // The node whose loc is the query; its name, description and content do not mention it.
  target = (await db.node.create({ data: { id: generateId(), memoryId: devMemory, loc: 'dev:preflight', name: 'Routing index' } })).id;
  // A node NAMED by a plain-word query, also behind the mentions.
  named = (await db.node.create({ data: { id: generateId(), memoryId: devMemory, loc: 'misc:one', name: 'Preflight' } })).id;
  // The same loc in a memory the viewer cannot read: identifier slots stay inside the scope.
  await db.node.create({ data: { id: generateId(), memoryId: hiddenMemory, loc: 'dev:preflight', name: 'Vault preflight' } });
  principal = {
    viewerUserId: viewer.id,
    isPlatformAdmin: false,
    accessibleMemoryIds: [devMemory, notesMemory],
    orgIds: [org.id],
    viewerOrgIds: [org.id],
  };
});

describe('#5169: identifier candidates take the capped slots before content candidates', () => {
  it('a partial loc returns the loc-matching node first, despite more content mentions than the cap', async () => {
    const r = await portal('dev:preflight');
    expect(r.hits[0]?.id).toBe(target);
    expect(r.hits[0]?.matchedField).toBe('urn');
    // The content mentions still fill the rest of the bounded candidate set.
    expect(r.hits.slice(1).every((h) => h.memoryId === notesMemory)).toBe(true);
    expect(r.total).toBeLessThanOrEqual(200);
  });

  it('a plain word returns the loc and name matches first', async () => {
    const r = await portal('preflight');
    expect(new Set(r.hits.slice(0, 2).map((h) => h.id))).toEqual(new Set([target, named]));
    expect(r.total).toBeLessThanOrEqual(200);
  });

  it('the identifier slots keep the access scope: the unreadable memory\'s node at the same loc never appears', async () => {
    const r = await portal('dev:preflight');
    expect(r.hits.some((h) => h.memoryId === hiddenMemory)).toBe(false);
  });

  it('a soft-deleted node whose loc or name is the query never takes an identifier slot', async () => {
    const gone = (await db.node.create({ data: {
      id: generateId(), memoryId: devMemory, loc: 'dev:gone', name: 'dev:gone', deletedAt: new Date(),
    } })).id;
    const byLoc = await portal('dev:gone');
    expect(byLoc.hits.some((h) => h.id === gone)).toBe(false);
    const byName = await portal('gone');
    expect(byName.hits.some((h) => h.id === gone)).toBe(false);
    // The same node live is found by both, so the empty answers above are the deletedAt filter, not a dead fixture.
    await db.node.update({ where: { id: gone }, data: { deletedAt: null } });
    expect((await portal('dev:gone')).hits[0]?.id).toBe(gone);
    expect((await portal('gone')).hits.some((h) => h.id === gone)).toBe(true);
  });

  it('the total node budget stays the cap', async () => {
    const r = await globalSearch(db, { query: 'preflight', fields: [...ALL_FIELDS], entityTypes: ['node'], limit: 200 }, principal);
    expect(r.total).toBe(200);
    expect(new Set(r.hits.map((h) => h.id)).size).toBe(r.hits.length);
  });
});
