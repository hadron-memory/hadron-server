/**
 * #1171 — `resolveChannelRefId`, what is pinned:
 *   - the id form resolves unchanged, and does so WITHOUT a lookup (an unknown
 *     id comes back for the caller's own gated query to miss on);
 *   - the chat root's node URN resolves, in every spelling `resolveNodeRef`
 *     accepts — and the memory-RENAME alias arm comes with it, which is the
 *     reason this delegates rather than splitting the URN itself;
 *   - everything else is `null`, identically: a wrong-type prefix, a bare loc,
 *     a URN naming a node that is not a chat root, a nonexistent memory, and a
 *     soft-deleted Channel. The Channel surface hides existence
 *     (`cor:api:140:02`), so a ref that names nothing must not be
 *     distinguishable from one that names something you cannot see.
 *   - the SAME address in two memories resolves to two different Channels —
 *     the measurement that made #1171 more than tidiness (two live Channels
 *     named `team` at `chats:team`, separable only by their memory).
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../shared/test/helpers.js';
import { generateId } from '../../../../shared/lib/id.js';
import { ensureChannelWithRoot } from '../channels.js';
import { resolveChannelRefId } from './channelRef.js';
import { nodeUrnRoundTrips, safeNodeUrnV2 } from '../../../../shared/lib/urnEmit.js';

let org: { id: string; urn: string };
let memA: { id: string; urn: string };
let memB: { id: string; urn: string };
let channelA: { id: string };
let channelB: { id: string };

beforeEach(async () => {
  await cleanDb(db);
  const t = `${Date.now()}-${Math.floor(Math.random() * 100_000)}`;
  org = await db.organization.create({ data: { id: generateId(), name: 'cr', urn: `cr-${t}` } });
  const agent = await db.agent.create({ data: { id: generateId(), organizationId: org.id, name: 'a', urn: `${org.urn}:agent`, visibility: 'ORGANIZATION' } });
  const appA = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'A', urn: `${org.urn}:a` } });
  const appB = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'B', urn: `${org.urn}:b` } });
  memA = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:a-shared`, name: 'a', class: 'app', appId: appA.id, sharedMemoryOfAgentId: agent.id } });
  memB = await db.memory.create({ data: { id: generateId(), organizationId: org.id, urn: `${org.urn}:b-shared`, name: 'b', class: 'app', appId: appB.id, sharedMemoryOfAgentId: agent.id } });
  channelA = (await ensureChannelWithRoot(db, { memoryId: memA.id, loc: 'chats:team', name: 'team', createdBy: null })).channel;
  channelB = (await ensureChannelWithRoot(db, { memoryId: memB.id, loc: 'chats:team', name: 'team', createdBy: null })).channel;
});

describe('resolveChannelRefId', () => {
  it('resolves the id form unchanged, and without a lookup', async () => {
    expect(await resolveChannelRefId(db, channelA.id)).toBe(channelA.id);
    expect(await resolveChannelRefId(db, ` ${channelA.id} `)).toBe(channelA.id);
    // An ID-SHAPED ref that names nothing is handed back rather than refused:
    // the caller's own query carries the read gate and the deletedAt filter,
    // so existence is decided there, exactly as before this widening.
    const unknown = generateId();
    expect(await resolveChannelRefId(db, unknown)).toBe(unknown);
  });

  it('resolves the chat root node URN, in each spelling the node resolver accepts', async () => {
    for (const ref of [
      `hrn:node:${org.urn}:a-shared:chats:team`,
      `urn:node:${org.urn}:a-shared:chats:team`,
      `${org.urn}:a-shared:chats:team`,
      `hrn:node:${org.urn}::a-shared::chats:team`,
    ]) {
      expect(await resolveChannelRefId(db, ref)).toBe(channelA.id);
    }
  });

  it('the same address in two memories names two different Channels', async () => {
    expect(await resolveChannelRefId(db, `hrn:node:${org.urn}:a-shared:chats:team`)).toBe(channelA.id);
    expect(await resolveChannelRefId(db, `hrn:node:${org.urn}:b-shared:chats:team`)).toBe(channelB.id);
    expect(channelA.id).not.toBe(channelB.id);
  });

  it('filters ambiguous node history to live Channel roots', async () => {
    const oldUrn = `${memA.urn}:old-chat`;
    const rootA = (await db.channel.findUniqueOrThrow({ where: { id: channelA.id } })).chatRootNodeId;
    const rootB = (await db.channel.findUniqueOrThrow({ where: { id: channelB.id } })).chatRootNodeId;
    const plain = await db.node.create({
      data: { id: generateId(), memoryId: memB.id, loc: 'notes:plain', name: 'plain' },
    });
    await db.urnAlias.createMany({ data: [rootA, plain.id].map((entityId) => ({
      urn: oldUrn, entityType: 'NODE' as const, entityId,
      reason: 'RENAME' as const, replacedByUrn: `${memA.urn}:new-chat`,
    })) });
    // The unrelated node claimant cannot make a Channel address ambiguous.
    expect(await resolveChannelRefId(db, `hrn:node:${oldUrn}`)).toBe(channelA.id);
    await db.urnAlias.create({ data: {
      urn: oldUrn, entityType: 'NODE', entityId: rootB,
      reason: 'RENAME', replacedByUrn: `${memB.urn}:chats:team`,
    } });
    // Two Channel claimants cannot be selected without a product rule. The
    // Channel surface gives its uniform missing result, never a node error.
    expect(await resolveChannelRefId(db, `hrn:node:${oldUrn}`)).toBeNull();
  });

  it('follows a memory RENAME, because the node resolver does', async () => {
    // A published address outlives the slug it was published under (#1079).
    // This is what delegating to resolveNodeRef buys that a hand-split of the
    // URN would have silently lost.
    const oldUrn = `${org.urn}:a-shared`;
    await db.memory.update({ where: { id: memA.id }, data: { urn: `${org.urn}:a-renamed` } });
    await db.urnAlias.create({
      data: { urn: oldUrn, entityType: 'MEMORY', entityId: memA.id, reason: 'RENAME', replacedByUrn: `${org.urn}:a-renamed` },
    });
    expect(await resolveChannelRefId(db, `hrn:node:${org.urn}:a-renamed:chats:team`)).toBe(channelA.id);
    expect(await resolveChannelRefId(db, `hrn:node:${oldUrn}:chats:team`)).toBe(channelA.id);
  });

  it('answers null for every other shape, identically', async () => {
    const root = await db.node.create({
      data: { id: generateId(), memoryId: memA.id, loc: 'notes:plain', name: 'plain', nodeType: 'record' },
    });
    for (const ref of [
      '',
      '   ',
      'nope',
      'chats:team', // a bare loc: no memory, and no active-memory dispatch at an API boundary
      `hrn:mem:${org.urn}:a-shared:chats:team`, // wrong-type prefix — never coerced
      `hrn:node:${org.urn}:a-shared:chats:absent`, // a live memory, no such node
      `hrn:node:${org.urn}:no-such-memory:chats:team`,
      `hrn:node:${org.urn}:a-shared:notes:plain`, // a real node that is not a chat root
    ]) {
      expect(await resolveChannelRefId(db, ref)).toBeNull();
    }
    // A node's ID, though, is ID-SHAPED, so it passes through unlooked-up by
    // design (above) and the caller's own query is what finds no Channel with
    // that id. Pinned here so the passthrough is a stated property rather than
    // an assumption: no Channel is reachable through a foreign entity's id.
    expect(await resolveChannelRefId(db, root.id)).toBe(root.id);
    expect(await db.channel.findFirst({ where: { id: root.id } })).toBeNull();
  });

  it('lets a DATABASE failure through instead of rendering it as "no such Channel"', async () => {
    // Copilot on PR #1172: `resolveNodeRef` reads Prisma, so swallowing every
    // throw would turn an outage into a missing Channel on every
    // address-addressed read — and would make the two ref forms fail
    // differently under one fault, since the id form propagates its caller's
    // error. Only the resolver's typed INPUT misses mean "names nothing".
    const outage = new Error('connection terminated unexpectedly');
    const reject = async () => {
      throw outage;
    };
    const brokenDb = {
      memory: { findFirst: reject, findMany: reject },
      node: { findFirst: reject, findUnique: reject },
      urnAlias: { findMany: reject },
      channel: { findFirst: reject },
    } as unknown as Parameters<typeof resolveChannelRefId>[0];
    await expect(resolveChannelRefId(brokenDb, `hrn:node:${org.urn}:a-shared:chats:team`)).rejects.toThrow('connection terminated');
    // A ref that is malformed rather than unresolvable still answers null —
    // it never reaches the database to be affected by the outage.
    expect(await resolveChannelRefId(brokenDb, 'chats:team')).toBeNull();
    // And the id form is untouched: it reads nothing here by design.
    expect(await resolveChannelRefId(brokenDb, channelA.id)).toBe(channelA.id);
  });

  it('the emit-side predicate and this resolver AGREE on every stored memory shape', async () => {
    // The differential test the mirrored split rule needs (Codex + Copilot on
    // PR #1172): `nodeUrnRoundTrips` decides whether a Channel is GIVEN an
    // address, and this resolver decides whether that address works. Two
    // implementations of one question, so they are pinned to each other rather
    // than each asserted against a hand-written expectation — if
    // `resolveNodeRef`'s splitting rule moves, this fails, not production.
    const agent = await db.agent.findFirstOrThrow({ where: { organizationId: org.id } });
    const app = await db.app.create({ data: { id: generateId(), organizationId: org.id, name: 'D', urn: `${org.urn}:d` } });
    const shapes: Array<{ what: string; urn: string }> = [
      { what: 'flat v2', urn: `${org.urn}:flat-shared` },
      { what: 'stored canonical ::', urn: `${org.urn}::canon-shared` },
      { what: 'pre-v2 compound', urn: `${org.urn}:d:${agent.name}:shared` },
      { what: '@-sigil owner root', urn: `@${org.urn}:sig-shared` },
    ];
    for (const shape of shapes) {
      const mem = await db.memory.create({
        data: { id: generateId(), organizationId: org.id, urn: shape.urn, name: shape.what, class: 'app', appId: app.id },
      });
      const { channel } = await ensureChannelWithRoot(db, { memoryId: mem.id, loc: 'chats:team', name: 'team', createdBy: null });
      const advertised = nodeUrnRoundTrips(mem.urn, 'chats:team');
      const resolves = (await resolveChannelRefId(db, safeNodeUrnV2(mem.urn, 'chats:team'))) === channel.id;
      expect({ shape: shape.what, advertised, resolves }).toEqual({ shape: shape.what, advertised: resolves, resolves });
      // And the id keeps working whatever the memory's urn looks like.
      expect(await resolveChannelRefId(db, channel.id)).toBe(channel.id);
    }
    // Not a vacuous agreement: the table must contain both answers.
    expect(shapes.map((s) => nodeUrnRoundTrips(s.urn, 'chats:team'))).toEqual([true, true, false, false]);
  });

  it('a soft-deleted Channel resolves by neither form', async () => {
    await db.channel.update({ where: { id: channelA.id }, data: { deletedAt: new Date() } });
    await db.node.updateMany({ where: { id: (await db.channel.findUniqueOrThrow({ where: { id: channelA.id } })).chatRootNodeId }, data: { deletedAt: new Date() } });
    // By URN it stops resolving one step earlier (the root is gone); by id it
    // resolves here and is filtered by the caller's `deletedAt: null`. Both
    // end as the same "no match" — which is the property that matters.
    expect(await resolveChannelRefId(db, `hrn:node:${org.urn}:a-shared:chats:team`)).toBeNull();
    expect(await resolveChannelRefId(db, channelA.id)).toBe(channelA.id);
  });
});
