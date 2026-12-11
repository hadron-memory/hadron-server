/**
 * #6153: `core`'s answer slot `sharedDataFields` (`src/modules/core/needs.ts`): which flat fields of a memory's `data`
 * node the definition behind the memory declares shared by everyone, asked by `core/lib/memoryDataView.ts`.
 *
 * Before the slot, `core` read the host Agent's extraction specs itself (`platform`'s Agent licence check and spec
 * grammar). Now it asks, and `platform` fills the slot with that same function, moved unchanged
 * (`platform/lib/declaredMemoryWideFields.ts`). `resolvers.chatRulesEveryHome3850.test.ts` and
 * `resolvers.chatPerPersonData910.test.ts` hold what a full server reads. This file holds what the contract states:
 *
 * - the composition fills it with `platform`'s function itself, and the test setup under the same name;
 * - `core` asks it with the caller's client and the memory's row and answers exactly what it answers, at both places
 *   a reader meets it (a template render and a routing condition's read);
 * - with nothing filling it the stated default is the empty set, which shares NO MORE than a full server: a declared
 *   field is not read by another person, while the fields listed in `memoryWideKeys` and each person's own values are
 *   read as before;
 * - a process that never loaded the composition is refused.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { generateId } from '../../shared/lib/id.js';
import { uncomposeNeedsForTests } from '../../shared/lib/needs.js';
import { coreNeeds, type CoreNeeds } from '../../modules/core/needs.js';
import { declaredMemoryWideFields, type DataHostMemory } from '../../modules/core/lib/memoryDataView.js';
import { compileTemplate } from '../../modules/core/lib/includes/template.js';
import { buildPrismaMemoryLayer } from '../../modules/core/lib/edge-conditions/prisma-memory-layer.js';
import * as platformShared from '../../modules/platform/lib/declaredMemoryWideFields.js';
import { provideCoreNeeds } from '../hooks.js';

const tag = `shared6153-${generateId().slice(-8).toLowerCase()}`;
const alice = `${tag}-alice`;
const bob = `${tag}-bob`;
let memory: DataHostMemory;
let restore: (() => void) | null = null;

/** Replace the slot's filler, keeping every required slot as the setup filled it; none leaves the stated default. */
function fillShared(filler?: CoreNeeds['sharedDataFields']): void {
  const keep = {
    beforeMemoryRemoved: coreNeeds.use('beforeMemoryRemoved'),
    beforeMemoryReconfigured: coreNeeds.use('beforeMemoryReconfigured'),
    ownedNodeFamilies: coreNeeds.use('ownedNodeFamilies'),
  };
  restore = coreNeeds.clearForTests();
  coreNeeds.provide('beforeMemoryRemoved', 'platform', keep.beforeMemoryRemoved);
  coreNeeds.provide('beforeMemoryReconfigured', 'platform', keep.beforeMemoryReconfigured);
  coreNeeds.provide('ownedNodeFamilies', 'platform', keep.ownedNodeFamilies);
  if (filler) coreNeeds.provide('sharedDataFields', 'above', filler);
}

/** What alice and bob read of the memory's `data` node, through a template and through a condition. */
async function reads(person: string) {
  const render = await compileTemplate('{{region}}|{{listed}}|{{industry}}', null, memory.id, db, {}, person);
  const layer = await buildPrismaMemoryLayer(db, 'memory', memory.id, '', person);
  const read = async (field: string) => ((await layer.read(field)) as { value?: unknown }).value;
  return { render, region: await read('region'), listed: await read('listed'), industry: await read('industry') };
}

beforeAll(async () => {
  const org = await db.organization.create({ data: { name: tag, urn: `${tag}.example` } });
  const app = await db.app.create({ data: { id: generateId(), name: 'shared', urn: `${org.urn}:shared`, organizationId: org.id } });
  const id = generateId();
  await db.memory.create({ data: { id, organizationId: org.id, appId: app.id, name: 'm', urn: `${org.urn}:m`, class: 'app' } });
  await db.node.create({
    data: {
      id: generateId(), memoryId: id, loc: 'data', name: 'data', nodeType: 'data',
      data: { region: 'EU', listed: 'L', memoryWideKeys: ['listed'], users: { [alice]: { industry: 'farming' }, [bob]: { industry: 'mining' } } },
    },
  });
  memory = await db.memory.findUniqueOrThrow({
    where: { id }, select: { id: true, class: true, appId: true, sharedMemoryOfAgentId: true, userMemoryOfAgentId: true },
  });
});
afterEach(() => { restore?.(); restore = null; });
afterAll(async () => {
  await db.memory.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.app.deleteMany({ where: { urn: { startsWith: tag } } });
  await db.organization.deleteMany({ where: { name: tag } });
});

describe('who fills it', () => {
  it("the test setup fills it under the composition's name, and the composition with platform's function itself", async () => {
    expect(coreNeeds.providers().sharedDataFields).toEqual(['platform']);
    restore = coreNeeds.clearForTests();
    provideCoreNeeds();
    expect(coreNeeds.providers().sharedDataFields).toEqual(['platform']);
    expect(coreNeeds.use('sharedDataFields')).toBe(platformShared.declaredMemoryWideFields);
  });

  it("platform's function answers as before for a memory with no host Agent: nothing is declared", async () => {
    expect([...(await platformShared.declaredMemoryWideFields(db, memory))]).toEqual([]);
    expect([...(await declaredMemoryWideFields(db, memory))]).toEqual([]);
  });
});

describe('core asks it, at each place a reader meets it', () => {
  it('passes the caller\'s client and the memory\'s row, and answers exactly what the filler answers', async () => {
    const answer = new Set(['region']);
    const calls: unknown[][] = [];
    fillShared(async (client, row) => { calls.push([client, row]); return answer; });
    expect(await declaredMemoryWideFields(db, memory)).toBe(answer);
    expect(calls).toEqual([[db, memory]]);
  });

  it('a declared field is read by everyone, through a template and through a condition; each person reads only their own values', async () => {
    fillShared(async () => new Set(['region']));
    expect(await reads(alice)).toEqual({ render: 'EU|L|farming', region: 'EU', listed: 'L', industry: 'farming' });
    expect(await reads(bob)).toEqual({ render: 'EU|L|mining', region: 'EU', listed: 'L', industry: 'mining' });
  });
});

describe('with nothing filling it: the stated default', () => {
  it('is the empty set', async () => {
    fillShared();
    const answer = await coreNeeds.use('sharedDataFields')(db, memory);
    expect([answer instanceof Set, answer.size]).toEqual([true, 0]);
    expect((await declaredMemoryWideFields(db, memory)).size).toBe(0);
  });

  it('shares no more than a full server: no declared field, while memoryWideKeys and each person\'s own values read as before', async () => {
    fillShared();
    expect(await reads(alice)).toEqual({ render: '|L|farming', region: undefined, listed: 'L', industry: 'farming' });
    expect(await reads(bob)).toEqual({ render: '|L|mining', region: undefined, listed: 'L', industry: 'mining' });
  });
});

describe('a process that did not load the composition', () => {
  it('is refused at the read, under the slot\'s own name', async () => {
    restore = uncomposeNeedsForTests();
    await expect(declaredMemoryWideFields(db, memory)).rejects.toMatchObject({ name: 'NeedsNotComposedError', slot: 'core.sharedDataFields' });
  });
});
