/**
 * #7034 (cor:urn:030:02: an old address is judged "under exactly the same predicates" as the current one; cor:acl:140:02 Proposed:
 * the branch admits the nodes inside it on a point read): MCP `hadron_get_node` serves a moved node whose CURRENT loc is inside a
 * `memory.read` branch grant by its OLD address, whatever the old address's own memory is (gone, unreadable, read whole, read by
 * branch). Outside the branch, or with the grant revoked or expired, the answer is byte-identical to a missing node's. A node
 * served this way carries nothing from outside the branch, exactly as by its current address.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { createTestableMcpServer } from '../mcp/server.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../../modules/platform/lib/grants/grantFixtures3668.js';
import { seedBranchRig, keyAuth, alicesMemory, activeGrant, rig } from '../../modules/platform/lib/grants/branchReadFixtures5982.js';

vi.setConfig({ testTimeout: 180_000 });

const get = (urn: string) => createTestableMcpServer(keyAuth()).callToolText('hadron_get_node', { urn });
const mk = (memoryId: string, loc: string, content = 'plain') =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name: `n-${loc}`, content } as never });
const link = (memoryId: string, sourceId: string, targetId: string, loc: string) =>
  db.edge.create({ data: { id: generateId(), memoryId, sourceId, targetId, name: 'relates_to', loc } as never });
const grantRow = (over: Record<string, unknown>, values: Record<string, unknown>) =>
  insertGrantUnguarded({ appId: rig.app.id, userId: rig.alice } as World, {
    user_id: null, grantee_app_id: rig.app.id, issuer_user_id: rig.alice, action: 'memory.read', action_values: values,
    activated_at: raw(`${DB_NOW} - interval '2 hours'`), verification_kind: 'PASSKEY', verified_by: rig.alice, ...over,
  } as never);

type OldMemory = 'gone' | 'deleted' | 'unreadable' | 'read whole' | 'read by branch';
const OLD: OldMemory[] = ['gone', 'deleted', 'unreadable', 'read whole', 'read by branch'];

/** The moved node `docs:api` of memory X, with a parent, a child, an edge out to and a link in from nodes outside the branch. */
async function world(old: OldMemory, setupGrant: (xId: string) => Promise<unknown>) {
  const x = await alicesMemory();
  const docs = await mk(x.id, 'docs');
  const moved = await mk(x.id, 'docs:api', 'moved marker7034');
  await mk(x.id, 'docs:api:child');
  const secret = await mk(x.id, 'other:secret', 'SECRET7034 outside');
  const other = await mk(x.id, 'other');
  await link(x.id, moved.id, secret.id, 'e1');
  await link(x.id, other.id, moved.id, 'e2');
  await link(x.id, docs.id, moved.id, 'e3');
  await setupGrant(x.id);
  // The old address: an alias of the moved node's old `<memory urn>:<loc>`.
  let oldMemoryUrn = `gone7034-${generateId().slice(-6)}:kb`;
  if (old !== 'gone') {
    const m = await alicesMemory();
    oldMemoryUrn = m.urn;
    if (old === 'deleted') await db.memory.update({ where: { id: m.id }, data: { deletedAt: new Date() } });
    if (old === 'read whole') await activeGrant({ memory: m.id });
    if (old === 'read by branch') await activeGrant({ memory: m.id, branch: 'elsewhere' });
  }
  await db.urnAlias.create({ data: { id: generateId(), urn: `${oldMemoryUrn}:was-here`, entityType: 'NODE' as const, entityId: moved.id, reason: 'RENAME' as const } });
  return {
    oldUrn: `hrn:node:${oldMemoryUrn}:was-here`,
    missingUrn: `hrn:node:${oldMemoryUrn}:never-existed`,
    currentUrn: `hrn:node:${x.urn}:docs:api`,
    movedId: moved.id,
    outsideNames: [secret.id, other.id, 'n-other:secret', 'SECRET7034'],
  };
}
const inBranch = (xId: string) => activeGrant({ memory: xId, branch: 'docs' });
const clean = (text: string, urn: string) => text.replaceAll(urn, 'REF');

beforeEach(() => seedBranchRig('mv7034'));

describe('#7034 hadron_get_node: a moved node inside a branch grant, by its old address', () => {
  it.each(OLD)('old address in a memory that is %s: served', async (old) => {
    const w = await world(old, inBranch);
    const text = await get(w.oldUrn);
    expect(text).toContain(`ID: ${w.movedId}`);
    expect(text).toContain('moved marker7034');
  });

  it.each(OLD)('old address in a memory that is %s: shows nothing from outside the branch, and what its current address shows', async (old) => {
    const w = await world(old, inBranch);
    const text = await get(w.oldUrn);
    for (const n of w.outsideNames) expect(text).not.toContain(n);
    expect(text).not.toContain('Related:');
    expect(text).not.toContain('Referenced by:');
    // The two addresses serve the same node, byte for byte: the answer names the node's current address either way.
    expect(text).toBe(await get(w.currentUrn));
  });

  it.each(OLD)('old address in a memory that is %s: outside the branch answers like a missing node', async (old) => {
    const w = await world(old, (xId) => activeGrant({ memory: xId, branch: 'other' }));
    const missing = await get(w.missingUrn);
    expect(missing).toMatch(/not found/i);
    expect(clean(await get(w.oldUrn), w.oldUrn)).toBe(clean(missing, w.missingUrn));
  });

  it.each(OLD)('old address in a memory that is %s: a revoked grant answers like a missing node', async (old) => {
    const w = await world(old, (xId) => grantRow({ revoked_at: raw(`${DB_NOW} - interval '1 hour'`), revoked_by: rig.alice }, { memory: xId, branch: 'docs' }));
    const missing = await get(w.missingUrn);
    expect(clean(await get(w.oldUrn), w.oldUrn)).toBe(clean(missing, w.missingUrn));
  });

  it.each(OLD)('old address in a memory that is %s: an expired grant answers like a missing node', async (old) => {
    const w = await world(old, (xId) => grantRow({ expires_at: raw(`${DB_NOW} - interval '1 hour'`) }, { memory: xId, branch: 'docs' }));
    const missing = await get(w.missingUrn);
    expect(clean(await get(w.oldUrn), w.oldUrn)).toBe(clean(missing, w.missingUrn));
  });

  it('a whole-memory grant still serves the full projection, edges included (control)', async () => {
    const w = await world('gone', (xId) => activeGrant({ memory: xId }));
    const text = await get(w.oldUrn);
    expect(text).toContain(`ID: ${w.movedId}`);
    expect(text).toContain('n-other:secret');
  });

  it('a sibling sharing only a string prefix with the branch answers like a missing node', async () => {
    const x = await alicesMemory();
    const moved = await mk(x.id, 'docs2');
    await activeGrant({ memory: x.id, branch: 'docs' });
    await db.urnAlias.create({ data: { id: generateId(), urn: `gone7034:kb:was-here`, entityType: 'NODE' as const, entityId: moved.id, reason: 'RENAME' as const } });
    expect(await get('hrn:node:gone7034:kb:was-here')).toBe(await get('hrn:node:gone7034:kb:never-existed').then((t) => t.replaceAll('never-existed', 'was-here')));
  });
});
