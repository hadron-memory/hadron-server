/**
 * #6153: what the database client asks of the modules above `shared` (`shared/integrations/db/needs.ts`), with the
 * fillers a server has (`src/composition/hooks.ts`).
 *
 * Holds what the register's contract states: `core` says which node fields make an authored edit and `platform` says
 * which database error is a refusal to show; the client decides by what the slot answers, on every statement; both
 * slots are required, so a composition that leaves one empty does not start and runs no statement; and a process
 * that did not load the composition is refused at its FIRST statement, whatever the statement is, where one that
 * loaded it runs the same statement.
 *
 * What the stamp then records, and what the refusal says, are held where they were before the cut
 * (`platform/api/graphql/schema/resolvers.nodeUpdatedByUser2176.test.ts`, `platform/lib/workerReferenceFence1162.test.ts`),
 * through the same client, with the fillers the test setup has (`registerHooks.ts`).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../shared/integrations/db/client.js';
import { dbClientNeeds } from '../../shared/integrations/db/needs.js';
import {
  assertRequiredNeedsFilled, NeedsNotComposedError, NeedsUnfilledError, uncomposeNeedsForTests, unfilledRequiredNeeds,
} from '../../shared/lib/needs.js';
import { emptyActor, runAsActor } from '../../shared/lib/requestActor.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { ATTRIBUTED_NODE_FIELDS, TRACKED_NODE_FIELDS } from '../../modules/core/lib/nodeRevisionSnapshot.js';
import { workerReferenceError } from '../../modules/platform/lib/workerReferenceError.js';
import { provideDbClientNeeds } from '../hooks.js';

const ROOT = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/$/, '');

let undo: Array<() => void> = [];
let memoryId: string;
let userId: string;

beforeEach(async () => {
  await cleanDb(db);
  userId = (await db.user.create({ data: { handle: 'editor-db6153', email: 'editor-db6153@example.test', roles: [] } })).id;
  const org = await db.organization.create({ data: { name: 'db6153', urn: 'db6153.test' } });
  memoryId = (await db.memory.create({ data: { organizationId: org.id, urn: 'db6153.test:m', name: 'm', class: 'knowledge', visibility: 'ORGANIZATION' } })).id;
  provideDbClientNeeds();
});

afterEach(() => {
  for (const put of undo.reverse()) put();
  undo = [];
  provideDbClientNeeds();
});

const asEditor = <T>(fn: () => Promise<T>) => runAsActor({ ...emptyActor(), userId }, fn);
const editorOf = async (id: string) => (await db.node.findUniqueOrThrow({ where: { id } })).updatedByUserId;

describe('the fillers a server has', () => {
  it('core fills the authored fields and platform the refusal, and nothing else does', () => {
    expect(dbClientNeeds.providers()).toEqual({ authoredNodeFields: ['core'], refusalOfDatabaseError: ['platform'] });
    expect(unfilledRequiredNeeds().filter((slot) => slot.startsWith('shared/db.'))).toEqual([]);
  });

  it('the authored fields are the set core has always had: the tracked fields without the authorship stamps', () => {
    const answered = dbClientNeeds.use('authoredNodeFields')();
    expect(answered).toBe(ATTRIBUTED_NODE_FIELDS);
    expect([...answered].sort()).toEqual(TRACKED_NODE_FIELDS.filter((f) => f !== 'authorshipKind' && !f.startsWith('authored')).sort());
    expect(answered.has('content')).toBe(true);
    expect(answered.has('authoredAt')).toBe(false);
  });

  it('the refusal is the worker-reference fence, which lets every other error pass', () => {
    const refusalOf = dbClientNeeds.use('refusalOfDatabaseError');
    expect(refusalOf).toBe(workerReferenceError);
    expect(refusalOf(new Error('anything else'))).toBeNull();
  });
});

describe('the client decides by what the slot answers', () => {
  it('an update stamps its editor exactly when it sets a field the slot names', async () => {
    const node = await db.node.create({ data: { memoryId, loc: 'n', name: 'n' } });
    dbClientNeeds.provide('authoredNodeFields', 'core', () => new Set(['description']));
    await asEditor(() => db.node.update({ where: { id: node.id }, data: { name: 'renamed' } }));
    expect(await editorOf(node.id)).toBeNull(); // `name` is not in the probe's set, though core's own set has it
    await asEditor(() => db.node.update({ where: { id: node.id }, data: { description: 'd' } }));
    expect(await editorOf(node.id)).toBe(userId);
  });

  it('with the server\'s filler the same rename is an authored edit', async () => {
    const node = await db.node.create({ data: { memoryId, loc: 'n', name: 'n' } });
    await asEditor(() => db.node.update({ where: { id: node.id }, data: { name: 'renamed' } }));
    expect(await editorOf(node.id)).toBe(userId);
  });

  it('a statement that fails is shown as the refusal the slot answers, and as itself when the slot answers null', async () => {
    const seen: unknown[] = [];
    const refusal = new Error('the probe refuses');
    dbClientNeeds.provide('refusalOfDatabaseError', 'platform', (error) => { seen.push(error); return refusal; });
    await expect(db.$queryRawUnsafe('SELECT no_such_column_6153')).rejects.toBe(refusal);
    expect(seen).toHaveLength(1);
    expect(String((seen[0] as Error).message)).toContain('no_such_column_6153');

    dbClientNeeds.provide('refusalOfDatabaseError', 'platform', (error) => { seen.push(error); return null; });
    const passed = await db.$queryRawUnsafe('SELECT no_such_column_6153').catch((error: unknown) => error);
    expect(seen).toHaveLength(2);
    expect(passed).toBe(seen[1]);
  });

  it('a statement that succeeds never asks for a refusal', async () => {
    let asked = 0;
    dbClientNeeds.provide('refusalOfDatabaseError', 'platform', () => { asked += 1; return null; });
    expect(await db.user.count()).toBe(1);
    expect(asked).toBe(0);
  });
});

describe('both slots are required', () => {
  it.each(['authoredNodeFields', 'refusalOfDatabaseError'] as const)('with %s empty the server does not start and no statement runs', async (slot) => {
    undo.push(dbClientNeeds.clearForTests());
    if (slot === 'authoredNodeFields') dbClientNeeds.provide('refusalOfDatabaseError', 'platform', workerReferenceError);
    else dbClientNeeds.provide('authoredNodeFields', 'core', () => ATTRIBUTED_NODE_FIELDS);

    expect(unfilledRequiredNeeds()).toContain(`shared/db.${slot}`);
    expect(() => assertRequiredNeedsFilled()).toThrow(NeedsUnfilledError);
    // A read and a write are refused alike, before the database is asked.
    await expect(db.user.count()).rejects.toBeInstanceOf(NeedsUnfilledError);
    await expect(db.user.create({ data: { handle: 'never-db6153', email: 'never-db6153@example.test', roles: [] } })).rejects.toBeInstanceOf(NeedsUnfilledError);

    undo.pop()!();
    expect(await db.user.count()).toBe(1); // the write above did not reach the table
  });
});

describe('a process that did not load the composition', () => {
  it('is refused at its first statement, a read as much as a write, and names the slot', async () => {
    undo.push(uncomposeNeedsForTests());
    const refused = await db.user.count().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(NeedsNotComposedError);
    expect((refused as NeedsNotComposedError).slot).toBe('shared/db.authoredNodeFields');
    await expect(db.$queryRaw`SELECT 1`).rejects.toBeInstanceOf(NeedsNotComposedError);
    await expect(db.user.create({ data: { handle: 'never-db6153', email: 'never-db6153@example.test', roles: [] } })).rejects.toBeInstanceOf(NeedsNotComposedError);
    undo.pop()!();
    expect(await db.user.count()).toBe(1);
  });

  // The same in a real process: a file that uses the client without the composition, and the same file with it.
  const start = (withComposition: boolean) => {
    const dir = mkdtempSync(join(tmpdir(), 'db6153-'));
    try {
      const file = join(dir, 'entry.mts');
      const at = (path: string) => JSON.stringify(pathToFileURL(join(ROOT, path)).href);
      writeFileSync(file, [
        ...(withComposition ? [`import ${at('src/composition/hooks.ts')};`] : []),
        `import { db } from ${at('src/shared/integrations/db/client.ts')};`,
        'try { console.log(`rows ${(await db.$queryRaw`SELECT 1 AS one`).length}`); }',
        'catch (error) { console.log(`refused ${error.name} ${error.slot ?? ""}`); process.exitCode = 3; }',
        'await db.$disconnect();',
      ].join('\n'));
      return spawnSync(join(ROOT, 'node_modules/.bin/tsx'), [file], { cwd: ROOT, env: process.env, encoding: 'utf8', timeout: 100_000 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };

  it('a file that imports only the client is refused', () => {
    const r = start(false);
    expect(r.stdout.trim(), r.stderr).toBe('refused NeedsNotComposedError shared/db.authoredNodeFields');
    expect(r.status).toBe(3);
  }, 120_000);

  it('the same file runs its statement once it imports the composition first', () => {
    const r = start(true);
    expect(r.stdout.trim(), r.stderr).toBe('rows 1');
    expect(r.status).toBe(0);
  }, 120_000);
});
