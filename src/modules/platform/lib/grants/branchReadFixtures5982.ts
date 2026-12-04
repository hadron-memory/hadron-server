/**
 * #5982 item 2 (BLIND F14, PR #5967): the one fixture the branch-read tests share. The GraphQL and MCP `branchRead5412` suites,
 * `branchFollowup5500`, `server.branchList5500` and the door guard each built the same rig by hand: an organization with an App
 * and a key holding `grant:read`, a user (alice) who owns a memory in an organization of her own, and ACTIVE `memory.read` grants
 * written around the ceremony. Test files are isolated modules, so the state below belongs to one file at a time.
 */
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb, createDbOrgAndGraph } from '../../../../shared/test/helpers.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { generateId } from '../../../../shared/lib/id.js';
import { upsertPlatformActions } from './actions.js';
import { DB_NOW, raw, insertGrantUnguarded, type World } from './grantFixtures3668.js';

/** The rig `seedBranchRig` builds; the fields are filled in before each test and read by the helpers below. */
export const rig = {} as { org: { id: string; urn: string }; alice: string; app: { id: string; urn: string }; keyId: string };

/** The `beforeEach` body: an empty database, the platform actions, and the rig. `orgName` keeps each suite's rows distinguishable. */
export async function seedBranchRig(orgName: string): Promise<void> {
  await cleanDb(db);
  await upsertPlatformActions(db);
  rig.org = (await createDbOrgAndGraph(db, { orgName, graphName: 'base' })).org;
  rig.alice = (await db.user.create({ data: { id: generateId(), handle: `alice-${generateId().slice(-6)}` } as never })).id;
  rig.app = await db.app.create({ data: { id: generateId(), organizationId: rig.org.id, name: 'App', urn: `${rig.org.urn}:app` } as never });
  rig.keyId = (await db.appKey.create({ data: { appId: rig.app.id, keyHash: generateId(), keyPreview: 'k1' } })).id;
  await db.$executeRawUnsafe(
    `INSERT INTO app_key_scopes (id, app_key_id, scope, granted_by_user_id) VALUES ($1, $2, 'grant:read', $3)`, generateId(), rig.keyId, rig.alice,
  );
}

/** The pure App key's auth context. */
export const keyAuth = (): AuthContext => ({ appId: rig.app.id, appKeyId: rig.keyId, roles: [], clientId: `app:${rig.app.id}` } as AuthContext);

/** A knowledge memory in an organization alice owns (the App's org holds no part of it). */
export async function alicesMemory() {
  const own = await db.organization.create({ data: { id: generateId(), name: `alice-${generateId().slice(-8)}`, urn: `alice-${generateId().slice(-8)}` } });
  await db.orgMember.create({ data: { organizationId: own.id, userId: rig.alice, role: 'OWNER' } });
  return db.memory.create({
    data: { id: generateId(), name: 'a', urn: `${own.urn}:kb`, class: 'knowledge', visibility: 'ORGANIZATION', organizationId: own.id } as never,
  });
}

/** An ACTIVE `memory.read` grant from alice to the App, with the given action values. The table is append-only. */
export async function activeGrant(values: Record<string, unknown>) {
  return insertGrantUnguarded({ appId: rig.app.id, userId: rig.alice } as World, {
    user_id: null, grantee_app_id: rig.app.id, issuer_user_id: rig.alice, action: 'memory.read', action_values: values,
    activated_at: raw(DB_NOW), verification_kind: 'PASSKEY', verified_by: rig.alice,
  } as never);
}

/** A node at `loc`; `name` defaults to the loc (a suite that reads names back passes `n-<loc>`). */
export const node = (memoryId: string, loc: string, content = 'zebrafish marker', name = loc) =>
  db.node.create({ data: { id: generateId(), memoryId, loc, name, content } as never });
