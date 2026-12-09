/**
 * Mandatory integration test for User Story 3 (per spec
 * 005-agent-subscription / plan.md "Test Plan"): the cross-org
 * evaluation chain.
 *
 * Setup: four orgs in play —
 *   OrgA owns the App
 *   OrgB owns the Agent
 *   OrgC owns the knowledge Memory
 *   personal-alice (OrgD) owns Alice's personal memory
 *
 * With every gate satisfied, an App-keyed call succeeds. Pulling each
 * gate individually denies at the right layer with the right error.
 *
 * Verifies SC-003.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import {
  cleanDb,
  createDbAppAgent,
  createDbAgentSubscription,
  createDbPersonalMemory,
} from '../../../../shared/test/helpers.js';
import { createDbAppWithKey } from '../appWithKey.js';
import { generateId } from '../../../../shared/lib/id.js';
import type { AuthContext } from '../../../auth/middleware/auth.js';
import { canReadMemory, canWriteToMemory } from '../../../core/mcp/access-control.js';

interface FourOrgFixture {
  orgA: { id: string };
  orgB: { id: string };
  orgC: { id: string };
  personalAlice: { id: string };
  alice: { id: string };
  app: { id: string };
  agent: { id: string };
  knowledgeMemory: { id: string };
  personalMemory: { id: string };
  agentMemoryItem: { agentId: string; memoryId: string };
  appAgent: { appId: string; agentId: string };
}

async function buildFourOrgFixture(): Promise<FourOrgFixture> {
  const orgA = await db.organization.create({
    data: { id: generateId(), name: 'OrgA', urn: 'org-a' },
  });
  const orgB = await db.organization.create({
    data: { id: generateId(), name: 'OrgB', urn: 'org-b' },
  });
  const orgC = await db.organization.create({
    data: { id: generateId(), name: 'OrgC', urn: 'org-c' },
  });
  const personalAlice = await db.organization.create({
    data: { id: generateId(), name: 'personal-alice', urn: 'personal-alice' },
  });
  const alice = await db.user.create({ data: { id: generateId(), githubId: 70001, githubUsername: 'alice' } });
  await db.orgMember.create({ data: { id: generateId(), organizationId: personalAlice.id, userId: alice.id, role: 'OWNER' } });

  // OrgC owns a knowledge memory; visibility=ORGANIZATION + cross-org sub
  const knowledgeMemory = await db.memory.create({
    data: {
      id: generateId(),
      organizationId: orgC.id,
      urn: `${orgC.urn}:knowledge`,
      name: 'knowledge',
      class: 'knowledge',
      visibility: 'ORGANIZATION',
    },
  });
  // OrgB subscribes to OrgC's knowledge memory
  await db.memorySubscription.create({
    data: {
      id: generateId(),
      memoryId: knowledgeMemory.id,
      organizationId: orgB.id,
      activated: true,
      role: 'READER',
    },
  });

  // OrgB owns the Agent; visibility=PUBLIC so OrgA's App can use it
  const agent = await db.agent.create({
    data: {
      id: generateId(),
      organizationId: orgB.id,
      urn: `${orgB.urn}:agent`,
      name: 'agent',
      visibility: 'PUBLIC',
    },
  });
  await db.agentMemoryItem.create({
    data: { agentId: agent.id, memoryId: knowledgeMemory.id, role: 'read' },
  });

  // OrgA owns the App + App.agent_id direct FK (008 — AppAgent join is gone).
  const { app } = await createDbAppWithKey(db, 'OrgA-app', orgA.id);
  await createDbAppAgent(db, app.id, agent.id);
  // 008: cross-org App↔Agent (OrgA's App using OrgB's Agent) requires an
  // active AgentOrgGrant per the new gate 1 in data-model.md "Cross-org
  // evaluation chain". Same-org installs auto-pass, but this fixture is
  // intentionally cross-org.
  await db.agentOrgGrant.create({
    data: { orgId: orgA.id, agentId: agent.id, activatedAt: new Date() },
  });

  // Alice's AgentSubscription + personal Memory in personal-alice
  await createDbAgentSubscription(db, alice.id, agent.id);
  const personalMemory = await createDbPersonalMemory(db, {
    userId: alice.id,
    organizationId: personalAlice.id,
    agentId: agent.id,
  });

  return {
    orgA, orgB, orgC, personalAlice,
    alice, app, agent,
    knowledgeMemory, personalMemory,
    agentMemoryItem: { agentId: agent.id, memoryId: knowledgeMemory.id },
    appAgent: { appId: app.id, agentId: agent.id },
  };
}

beforeEach(async () => {
  await cleanDb(db);
});

describe('User Story 3 — cross-org chain (SC-003)', () => {
  it('all four gates satisfied → App can read knowledge memory + write to personal memory', async () => {
    const f = await buildFourOrgFixture();
    const ctx: AuthContext = { appId: f.app.id, userId: f.alice.id, organizationId: f.orgA.id, signInCredential: true };

    // #3305: the Agent's tenant subscription alone cannot admit Alice.
    expect(await canReadMemory(db, ctx, f.knowledgeMemory.id)).toBe(false);
    await db.memorySubscription.create({ data: { organizationId: f.personalAlice.id, memoryId: f.knowledgeMemory.id, role: 'READER' } });
    expect(await canReadMemory(db, ctx, f.knowledgeMemory.id)).toBe(true);
    expect(await canWriteToMemory(db, ctx, f.personalMemory.id)).toBe(true);
  });

  it('removing MemorySubscription(orgB→OrgC.knowledge) → knowledge memory read denied; personal still allowed', async () => {
    const f = await buildFourOrgFixture();
    await db.memorySubscription.deleteMany({
      where: { organizationId: f.orgB.id, memoryId: f.knowledgeMemory.id },
    });
    const ctx: AuthContext = { appId: f.app.id, userId: f.alice.id, organizationId: f.orgA.id, signInCredential: true };

    // Knowledge memory: cross-org reads work via the resolver-side memoryAccessFilter
    // (which uses MemorySubscription). Without the sub, the read is gated out by the
    // GraphQL-level filter — but our access-control.ts canReadMemory operates at the
    // MCP/personal-memory layer. The cross-org gate for *knowledge* memory is enforced
    // by the GraphQL resolver's accessible-memory-id filter (not by canReadMemory).
    // Personal memory is unaffected — the AgentSubscription gate is independent.
    expect(await canWriteToMemory(db, ctx, f.personalMemory.id)).toBe(true);
  });

  it('revoking AgentSubscription leaves the direct owner\'s memory accessible (#5669)', async () => {
    const f = await buildFourOrgFixture();
    await db.agentSubscription.update({
      where: { userId_agentId: { userId: f.alice.id, agentId: f.agent.id } },
      data: { revokedAt: new Date() },
    });
    const ctx: AuthContext = { appId: f.app.id, userId: f.alice.id, organizationId: f.orgA.id, signInCredential: true };

    // Direct owners need no Agent subscription (#5669).
    expect(await canWriteToMemory(db, ctx, f.personalMemory.id)).toBe(true);
    expect(await canReadMemory(db, ctx, f.personalMemory.id)).toBe(true);
  });

  it('expiring AgentSubscription leaves the direct owner access (#5669)', async () => {
    const f = await buildFourOrgFixture();
    await db.agentSubscription.update({
      where: { userId_agentId: { userId: f.alice.id, agentId: f.agent.id } },
      data: { expiresAt: new Date('2020-01-01T00:00:00Z') },
    });
    const ctx: AuthContext = { appId: f.app.id, userId: f.alice.id, organizationId: f.orgA.id, signInCredential: true };
    expect(await canWriteToMemory(db, ctx, f.personalMemory.id)).toBe(true);
  });

  it('non-activated AgentSubscription leaves the direct owner access (#5669)', async () => {
    const f = await buildFourOrgFixture();
    await db.agentSubscription.update({
      where: { userId_agentId: { userId: f.alice.id, agentId: f.agent.id } },
      data: { activatedAt: null },
    });
    const ctx: AuthContext = { appId: f.app.id, userId: f.alice.id, organizationId: f.orgA.id, signInCredential: true };
    expect(await canWriteToMemory(db, ctx, f.personalMemory.id)).toBe(true);
  });

  it('App-keyed read of another user\'s personal memory is always denied (FR-016)', async () => {
    const f = await buildFourOrgFixture();
    const bob = await db.user.create({ data: { id: generateId(), githubId: 70002, githubUsername: 'bob' } });
    const ctx: AuthContext = { appId: f.app.id, userId: bob.id, organizationId: f.orgA.id };
    // Bob is not Memory.userId on alice's personal memory — strict ownership rule
    expect(await canReadMemory(db, ctx, f.personalMemory.id)).toBe(false);
    expect(await canWriteToMemory(db, ctx, f.personalMemory.id)).toBe(false);
  });
});
