/**
 * #5500 item 7: `hadron_list_nodes` on a memory a pure App key reads ONLY under a branch whose root is two or more
 * levels deep (`docs:api`). Depth used to be counted from the memory's top, so the branch root sat at depth 2 and the default
 * depth 1 answered "No child nodes found" while the nodes existed (they showed only at depth 5). A whole-memory listing counts a
 * top-level node as depth 1; for a branch-only memory the branch root is that first level.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../test/helpers.js';
import { generateId } from '../lib/id.js';
import type { AuthContext } from '../middleware/auth.js';
import { upsertPlatformActions } from '../lib/grants/actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from '../lib/grants/grantFixtures3668.js';
import { createTestableMcpServer } from './server.js';

vi.mock('../integrations/github/writeNodeToGit.js', () => ({
  writeNodeToGit: vi.fn().mockResolvedValue(undefined),
}));

let alice: string;
let app: { id: string; urn: string };
let keyId: string;

const keyAuth = (): AuthContext => ({ appId: app.id, appKeyId: keyId, roles: [], clientId: `app:${app.id}` } as AuthContext);
const call = (tool: string, args: Record<string, unknown>) => createTestableMcpServer(keyAuth()).callToolText(tool, args);

async function branchMemory(branch: string | string[], locs: string[]) {
  const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
  await db.orgMember.create({ data: { organizationId: own.id, userId: alice, role: 'OWNER' } });
  const m = await db.memory.create({
    data: { id: generateId(), name: 'a', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
  });
  for (const loc of locs) await db.node.create({ data: { id: generateId(), memoryId: m.id, loc, name: `n-${loc}`, content: 'x' } as never });
  for (const b of Array.isArray(branch) ? branch : [branch]) {
    await insertGrantUnguarded({ appId: app.id, userId: alice } as World, {
      user_id: null, grantee_app_id: app.id, issuer_user_id: alice, action: 'memory.read', action_values: { memory: m.id, branch: b },
      activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: alice,
    } as never);
  }
  return { m, memUrn: `hrn:mem:${m.urn}` };
}

beforeEach(async () => {
  await cleanDb(db);
  await upsertPlatformActions(db);
  const org = (await createDbOrgAndGraph(db, { orgName: 'bl5500', graphName: 'base' })).org;
  alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
  app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'App', urn: `${org.urn}:app` } as never });
  keyId = (await db.appKey.create({ data: { appId: app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
  await db.$executeRawUnsafe(`INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), keyId, alice);
});

const LOCS = ['docs', 'docs:api', 'docs:api:v1', 'docs:api:v1:intro', 'docs:guide', 'docsx', 'other', 'other:secret'];

/** The tree's rows, anchored: each is `{ urn, name }` from a `├── <urn> — <name> [type]` line (a gap row has the name `(missing ...)`). */
function rowsOf(out: string): Array<{ urn: string; name: string }> {
  return out.split('\n').filter((l) => l.includes('├── ')).map((l) => {
    const [urn, ...rest] = l.slice(l.indexOf('├── ') + 4).split(' — ');
    return { urn: urn!, name: rest.join(' — ') };
  });
}
/** The listed locs, from the fixture's `n-<loc>` names; a synthesized gap is reported as `gap:<urn tail>`. */
const listed = (out: string, memUrn: string): string[] => rowsOf(out).map((r) => {
  const m = /^n-(\S+) \[/.exec(r.name);
  return m ? m[1]! : `gap:${r.urn.slice(r.urn.lastIndexOf(memUrn.replace('hrn:mem:', '')) + memUrn.length - 'hrn:mem:'.length + 1)}`;
});

describe('hadron_list_nodes: a branch root two levels deep', () => {
  it('the default depth lists exactly the branch root: nothing above, beside or below it', async () => {
    const { memUrn } = await branchMemory('docs:api', LOCS);
    const out = await call('hadron_list_nodes', { memoryUrn: memUrn });
    expect(out).not.toContain('No child nodes found');
    expect(listed(out, memUrn)).toEqual(['docs:api']);
  });

  it('depth counts from the branch root: 2 adds its children, 3 their children, never a sibling or ancestor', async () => {
    const { memUrn } = await branchMemory('docs:api', LOCS);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, depth: 2 }), memUrn)).toEqual(['docs:api', 'docs:api:v1']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, depth: 3 }), memUrn).sort()).toEqual(['docs:api', 'docs:api:v1', 'docs:api:v1:intro']);
  });

  it('a root with no node of its own lists as one synthesized gap, never an ancestor above it', async () => {
    const { memUrn } = await branchMemory('docs:api', ['docs:api:v1', 'docs:api:v2', 'docs', 'other']);
    const rows = rowsOf(await call('hadron_list_nodes', { memoryUrn: memUrn }));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.name).toContain('(missing');
    expect(rows[0]!.urn.endsWith('docs:api')).toBe(true);
  });

  it('a top-level branch root lists as before; an explicit parentRel keeps its own depth', async () => {
    const { memUrn } = await branchMemory('docs', LOCS);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn }), memUrn)).toEqual(['docs']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, parentRel: 'docs' }), memUrn)).toEqual(['docs:api', 'docs:guide']);
  });

  it('branch roots of different depths each list as a first level (depth counts from each root)', async () => {
    const { memUrn } = await branchMemory(['docs:api', 'guide:a:b'], ['docs', 'docs:api', 'docs:api:v1', 'guide', 'guide:a', 'guide:a:b', 'guide:a:b:c', 'other']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn }), memUrn).sort()).toEqual(['docs:api', 'guide:a:b']);
    expect(listed(await call('hadron_list_nodes', { memoryUrn: memUrn, depth: 2 }), memUrn).sort()).toEqual(['docs:api', 'docs:api:v1', 'guide:a:b', 'guide:a:b:c']);
  });

  it('an empty branch still says so', async () => {
    const { memUrn } = await branchMemory('docs:api', ['other']);
    expect(await call('hadron_list_nodes', { memoryUrn: memUrn })).toContain('No child nodes found');
  });
});
