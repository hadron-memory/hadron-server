/**
 * Regression: production showed empty organization lists (then `myOrganizations`,
 * now the uniform `organizations` #473) after the
 * 008-agent-installation portal flip went out. Root cause:
 *
 * - The portal's new APP_FIELDS fragment selects
 *   `apps { agent { memoryItems { ... } } }`.
 * - Schema declares `Agent.memoryItems: [AgentMemoryItem!]!`.
 * - `ORG_INCLUDE.apps.agent` was eagerly loaded as `agent: true` —
 *   no `memoryItems` include — so when the linked Agent had been
 *   soft-deleted (Apps keep their FK after agent soft-delete), the
 *   field resolved to undefined, GraphQL raised "Cannot return null
 *   for non-nullable field Agent.memoryItems", graphql-request threw,
 *   and the portal's silent `.catch(() => ({ myOrganizations: [] }))`
 *   rendered the page empty with no console error.
 *
 * Fix: deeply include AGENT_INCLUDE on App.agent in ORG_INCLUDE.
 * Since #6153 the organizations door preloads only the members, and `Organization.apps` loads the Apps with
 * `APP_INCLUDE`, which carries the same deep include; these tests walk that path.
 * The later nested-entity gate (#1522) masks a soft-deleted Agent to null,
 * matching Query.agent, without breaking the organizations response.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import { parseUrnV2 } from '../../../../../shared/lib/urn.js';

let org: { id: string; urn: string };
let user: { id: string };

function ctx(userId: string, overrides: Partial<Context> = {}): Context {
  return { db, userId, roles: ['OWNER'], ...overrides };
}

beforeEach(async () => {
  await cleanDb(db);
  const orgRow = await db.organization.create({
    data: { id: generateId(), name: 'Acme', urn: 'acme' },
  });
  org = { id: orgRow.id, urn: orgRow.urn };

  user = await db.user.create({
    data: { id: generateId(), handle: 'holger', githubId: 9000, name: 'Holger' },
  });

  await db.orgMember.create({
    data: { id: generateId(), organizationId: org.id, userId: user.id, role: 'OWNER' },
  });
});

describe('myOrganizations — Apps with soft-deleted Agent (regression)', () => {
  it('returns the org + apps while masking a soft-deleted linked Agent', async () => {
    // Step 1: create an Agent + memory + memory-item association.
    const memory = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `${org.urn}:notes`,
        name: 'notes',
        visibility: 'ORGANIZATION',
        class: 'knowledge',
      },
    });
    const agent = await db.agent.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `${org.urn}:my-agent`,
        name: 'My Agent',
      },
    });
    await db.agentMemoryItem.create({
      data: {
        id: generateId(),
        agentId: agent.id,
        memoryId: memory.id,
        role: 'read-write',
      },
    });

    // Step 2: create an App that links to the agent.
    await db.app.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        appAgents: { create: { agentId: agent.id } },
        name: 'My App',
        urn: `${org.urn}:my-app`,
        appType: 'WORKSTATION',
        role: 'OWNER',
      },
    });

    // Step 3: soft-delete the Agent. App.agent_id stays set (FR-024:
    // App keeps its agent reference for audit/UX purposes).
    await db.agent.update({
      where: { id: agent.id },
      data: { deletedAt: new Date() },
    });

    // Step 4: call the resolver and walk the path the portal traverses.
    const orgs = (await resolvers.Query.organizations({}, {}, ctx(user.id))).items;
    expect(orgs).toHaveLength(1);
    // #6153: `auth`'s door preloads only the members; the Apps come from the field's own resolver, as for a client.
    expect(orgs[0]).not.toHaveProperty('apps');
    const apps = await resolvers.Organization.apps(orgs[0], {}, ctx(user.id)) as unknown[];
    expect(apps).toHaveLength(1);

    // 023-app-shape: App.agent is no longer a Prisma scalar relation — it
    // resolves via the AppAgent join through the App.agent resolver. Call
    // the resolver to bridge from the eager Prisma payload to the GraphQL
    // shape. A deleted Agent now resolves to null at the nullable App.agent
    // field, so it cannot violate Agent.memoryItems' non-null contract.
    const linkedAgent = (await resolvers.App.agent(
      apps[0] as { id: string; appAgents?: unknown },
      {},
      ctx(user.id),
    )) as { id: string; memoryItems: unknown[] } | null;
    expect(linkedAgent).toBeNull();
  });

  it('also returns memoryItems for an App whose Agent is alive — the same code path', async () => {
    const memory = await db.memory.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `${org.urn}:notes2`,
        name: 'notes2',
        visibility: 'ORGANIZATION',
        class: 'knowledge',
      },
    });
    const agent = await db.agent.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        urn: `${org.urn}:live-agent`,
        name: 'Live Agent',
      },
    });
    await db.agentMemoryItem.create({
      data: {
        id: generateId(),
        agentId: agent.id,
        memoryId: memory.id,
        role: 'read-write',
      },
    });
    await db.app.create({
      data: {
        id: generateId(),
        organizationId: org.id,
        appAgents: { create: { agentId: agent.id } },
        name: 'Live App',
        urn: `${org.urn}:live-app`,
        appType: 'WORKSTATION',
        role: 'OWNER',
      },
    });

    const orgs = (await resolvers.Query.organizations({}, {}, ctx(user.id))).items;
    // #6153: `auth`'s door preloads only the members; the Apps come from the field's own resolver, as for a client.
    expect(orgs[0]).not.toHaveProperty('apps');
    const apps = await resolvers.Organization.apps(orgs[0], {}, ctx(user.id)) as unknown[];
    // 023-app-shape: invoke the App.agent resolver — see explanation in
    // the soft-deleted-agent test above.
    const linkedAgent = (await resolvers.App.agent(
      apps[0] as { id: string; appAgents?: unknown },
      {},
      ctx(user.id),
    )) as { id: string; memoryItems: unknown[] };
    expect(linkedAgent.id).toBe(agent.id);
    expect(linkedAgent.memoryItems).toHaveLength(1);
  });
});

// 298 follow-up regression: a corrupted/legacy stored URN must not throw inside
// the non-nullable `urn` field resolver — that error nulls out the whole
// parent list and 500s every memory-listing page (`/app/orgs`). The resolver
// must fall back to the raw stored value. Reproduces the
// `hadronmemory.com:memory:hadronmemory.com::experiments` shape a pre-fix
// updateMemory persisted.
describe('urn field resolvers — corrupted URN falls back to raw, never throws', () => {
  // Empty-root form: emitEntityUrnV2 (#697 Stage 2) throws on a rootless bare
  // urn, exercising the resolver's raw-value fallback. The leading `::` also
  // keeps Memory.urn on its already-canonical pass-through branch (so the raw
  // value it falls back to is this string verbatim). The v1 fixture
  // `hadronmemory.com:memory:hadronmemory.com::experiments` now composes cleanly
  // under the flat-v2 emitter, so it no longer triggers the catch.
  const corrupted = '::hadronmemory.com::experiments';

  it('Memory.urn returns the raw value instead of throwing on a malformed URN', () => {
    expect(() => resolvers.Memory.urn({ urn: corrupted })).not.toThrow();
    expect(resolvers.Memory.urn({ urn: corrupted })).toBe(corrupted);
  });

  it('Memory.urn still canonicalizes a valid legacy single-colon URN', () => {
    expect(resolvers.Memory.urn({ urn: 'acme.com:dev' })).toBe('hrn:mem:acme.com:dev');
  });

  it('Agent / App / Organization urn resolvers also fall back instead of throwing', () => {
    expect(resolvers.Agent.urn({ urn: corrupted })).toBe(corrupted);
    expect(resolvers.App.urn({ urn: corrupted })).toBe(corrupted);
    expect(resolvers.Organization.urn({ urn: corrupted })).toBe(corrupted);
  });
});

// #352 regression: the per-user (`:user:`) and anonymous (`:anon:`) runtime
// memory markers used to bypass the canonical role-marker set, so `Memory.urn`
// served non-canonical values (`user` threw → raw single-colon fallback;
// `anon` had its marker:id boundary severed to `…::anon::id`). Storage is now
// aligned to `app-user`, and `anon` is a first-class marker. Assert
// `Memory.urn` is canonical AND round-trips through strict `parseUrn` for every
// stored shape — the coverage PR #318 omitted.
describe('Memory.urn — canonical + parseUrn round-trip for every stored shape (#352)', () => {
  const STORED: ReadonlyArray<readonly [string, string]> = [
    ['hadronmemory.com:specs', 'hrn:mem:hadronmemory.com:specs'],
    ['micromentor.org:coding-agent:system', 'hrn:mem:micromentor.org:coding-agent:system'],
    // Per-user, post storage-alignment (was the non-canonical `:user:`).
    ['micromentor.org:coding-agent:app-user:abc123', 'hrn:mem:micromentor.org:coding-agent:app-user:abc123'],
    ['micromentor.org:coding-agent:priv:abc123', 'hrn:mem:micromentor.org:coding-agent:priv:abc123'],
    // Anonymous session — boundary preserved now that `anon` is a marker.
    ['micromentor.org:coding-agent:anon:abc123', 'hrn:mem:micromentor.org:coding-agent:anon:abc123'],
  ];

  for (const [stored, expected] of STORED) {
    it(`serves canonical + round-trips: ${stored}`, () => {
      const served = resolvers.Memory.urn({ urn: stored });
      expect(served).toBe(expected);
      expect(() => parseUrnV2(served)).not.toThrow();
    });
  }
});
