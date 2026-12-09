/**
 * #6153 (`auth` slice D): the people an account deletion is recorded for, the recorder of every database operation the
 * deletion sends, and the comparison of that sequence with a recording. Used by `controller/operations/deleteUserStatementOrder6153.test.ts` (the test setup's fillers) and by
 * `composition/test/ownerDeletionNeeds6153.test.ts` (the composition's own), so both are held to the one recording
 * made before the deletion was cut.
 *
 * The recording is of the operations sent through the client the deletion is given (its transaction and its
 * fresh-snapshot reads): model, action and arguments; raw SQL with its text. What differs between two runs (the
 * clock, generated ids, the random handle, ciphertext) is replaced by a word.
 */
import { expect } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { db } from '../../../shared/integrations/db/client.js';

/** Fixed ids, so the order of every sorted id list is the same in every run. */
const id = (n: number): string => `6153${String(n).padStart(28, '0')}`;
export const ANA = id(1), BO = id(2), ADMIN = id(3);
export const SOLO_ORG = id(10), SHARED_ORG = id(11);
export const APP = id(20), AGENT = id(21), FOREIGN_APP = id(22);
export const APP_MEMORY = id(30), PERSONAL = id(31), TENANT = id(32), BO_KNOWLEDGE = id(33), BO_IN_ANAS_APP = id(34), ANA_SYSTEM = id(35);

/** The fixed ids and the name each is written as in a recording. */
const KNOWN_IDS = new Map<string, string>([
  [ANA, 'ANA'], [BO, 'BO'], [ADMIN, 'ADMIN'], [SOLO_ORG, 'SOLO_ORG'], [SHARED_ORG, 'SHARED_ORG'],
  [APP, 'APP'], [AGENT, 'AGENT'], [FOREIGN_APP, 'FOREIGN_APP'], [APP_MEMORY, 'APP_MEMORY'], [PERSONAL, 'PERSONAL'],
  [TENANT, 'TENANT'], [BO_KNOWLEDGE, 'BO_KNOWLEDGE'], [BO_IN_ANAS_APP, 'BO_IN_ANAS_APP'], [ANA_SYSTEM, 'ANA_SYSTEM'],
]);

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'controller', 'operations', '__fixtures__');
const RECORD = process.env.HADRON_RECORD_DELETION_ORDER === '1';

/** What differs between two runs of one deletion (clock, generated ids, random handle, ciphertext) is replaced by a word. */
function plain(value: unknown, key = ''): unknown {
  if (value instanceof Date) return '<date>';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'string') {
    if (KNOWN_IDS.has(value)) return `<${KNOWN_IDS.get(value)}>`;
    if (/ciphertext|enc$/i.test(key)) return '<ciphertext>';
    let s = value;
    for (const [raw, name] of KNOWN_IDS) s = s.split(raw).join(`<${name}>`);
    return s
      .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.]+Z\b/g, '<date>')
      .replace(/deleted-[0-9a-f]{12}\b/g, 'deleted-<hex>')
      .replace(/\b[0-9a-f]{32}\b/g, '<id>')
      .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '<id>');
  }
  if (Array.isArray(value)) {
    const items = value.map((v) => plain(v, key));
    // The list of an `in` or `notIn` filter is a set: the deletion builds some of them from rows the database returned
    // in no stated order, which differs from run to run. Written sorted, so only the order of OPERATIONS is recorded.
    return (key === 'in' || key === 'notIn') && items.every((v) => typeof v === 'string') ? [...(items as string[])].sort() : items;
  }
  if (value && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    // A raw statement (`Prisma.sql`, or the tagged-template call's own arguments): its text with `?` for each value, then the values.
    if (Array.isArray(o.strings) && Array.isArray(o.values)) return { sql: (o.strings as string[]).join('?').replace(/\s+/g, ' ').trim(), values: plain(o.values) };
    return Object.fromEntries(Object.keys(o).sort().map((k) => [k, plain(o[k], k)]));
  }
  return value;
}

function rawOf(args: unknown): unknown {
  if (Array.isArray(args) && Array.isArray(args[0]) && 'raw' in (args[0] as object)) {
    return { sql: (args[0] as string[]).join('?').replace(/\s+/g, ' ').trim(), values: plain(args.slice(1)) };
  }
  return plain(args);
}

/** A client that writes down every operation sent through it, and through any transaction opened on it. */
export function recording(): { client: PrismaClient; lines: string[] } {
  const lines: string[] = [];
  const client = db.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        lines.push(`${model ? `${model}.` : ''}${operation} ${JSON.stringify(model ? plain(args) : rawOf(args))}`);
        return query(args);
      },
    },
  }) as unknown as PrismaClient;
  return { client, lines };
}

export function holdAgainstRecording(name: string, lines: string[]): void {
  const file = join(FIXTURES, `deleteUserStatementOrder6153.${name}.txt`);
  const text = `${lines.join('\n')}\n`;
  if (RECORD) { mkdirSync(FIXTURES, { recursive: true }); writeFileSync(file, text); return; }
  expect(existsSync(file), `no recording for "${name}": see the head of this file`).toBe(true);
  const recorded = readFileSync(file, 'utf8');
  if (text === recorded) return;
  // Name the first operation that differs: the whole text is too long for a failure message to show where.
  const want = recorded.split('\n');
  const at = lines.findIndex((line, i) => line !== want[i]);
  const i = at === -1 ? lines.length : at;
  expect.fail(`"${name}": operation ${i + 1} differs from the recording (${lines.length} sent, ${want.length - 1} recorded).\n  recorded: ${(want[i] || '(none)').slice(0, 400)}\n  sent:     ${(lines[i] ?? '(none)').slice(0, 400)}`);
}

export async function person(userId: string, handle: string, roles: string[] = []): Promise<void> {
  await db.user.create({ data: { id: userId, handle, email: `${handle}@example.test`, roles } as never });
}

/**
 * Ana with everything the deletion branches on: an organization only she is in, an App, an Agent, memories of each
 * kind, credentials, links.
 *
 * ONE organization, on purpose. The deletion walks the person's memberships in the order the database returns them
 * (`deleteUser.ts`, "1. Org memberships": no order is asked for, on `main` as here), so with two memberships the
 * sequence of operations is not one sequence. A second membership has its own case, {@link anaInASharedOrganization}.
 */
export async function anaWithEverything(): Promise<void> {
  await person(ANA, 'ana6153'); await person(BO, 'bo6153');
  // The organization only Ana is in: it dies with her.
  await db.organization.create({ data: { id: SOLO_ORG, name: 'solo6153', urn: 'solo6153.test' } });
  await db.orgMember.create({ data: { organizationId: SOLO_ORG, userId: ANA, role: 'OWNER' } as never });
  await db.secret.create({ data: { ownerType: 'org', ownerId: SOLO_ORG, name: 'org-secret', kind: 'api-key', valueEncrypted: 'x' } as never });
  await db.secret.create({ data: { ownerType: 'user', ownerId: ANA, name: 'user-secret', kind: 'api-key', valueEncrypted: 'x' } as never });
  // Ana's own App and Agent, the App's memory, and Bo's private memory inside Ana's App (detached, never erased).
  await db.app.create({ data: { id: APP, name: 'ana app', urn: 'ana6153:app', ownerUserId: ANA } as never });
  await db.agent.create({ data: { id: AGENT, name: 'ana agent', urn: 'ana6153:agent', ownerUserId: ANA, systemMemoryId: ANA_SYSTEM } as never });
  await db.appAgent.create({ data: { appId: APP, agentId: AGENT } as never });
  await db.appMember.create({ data: { appId: APP, userId: ANA, role: 'owner' } as never });
  await db.appMember.create({ data: { appId: APP, userId: BO, role: 'member' } as never });
  await db.memory.create({ data: { id: ANA_SYSTEM, name: 'ana system', urn: 'ana6153:agent-system', class: 'system', ownerUserId: ANA, tags: [] } as never });
  await db.memory.create({ data: { id: APP_MEMORY, name: 'ana flow', urn: 'ana6153:flow', class: 'app', appId: APP, ownerUserId: ANA, tags: [] } as never });
  await db.memory.create({ data: { id: BO_IN_ANAS_APP, name: 'bo private', urn: 'bo6153:ana-private', class: 'private', appId: APP, userMemoryOfAgentId: AGENT, userId: BO, ownerUserId: BO, tags: [] } as never });
  // Ana's free-standing personal memory and a memory she owns as a tenant; Bo's memory that she is a member of and has a share on.
  await db.memory.create({ data: { id: PERSONAL, name: 'ana notes', urn: 'ana6153:notes', class: 'personal', userId: ANA, ownerUserId: ANA, tags: [] } as never });
  await db.memory.create({ data: { id: TENANT, name: 'ana knowledge', urn: 'ana6153:knowledge', class: 'knowledge', ownerUserId: ANA, tags: [] } as never });
  await db.memory.create({ data: { id: BO_KNOWLEDGE, name: 'bo knowledge', urn: 'bo6153:knowledge', class: 'knowledge', ownerUserId: BO, tags: [] } as never });
  await db.memoryMember.create({ data: { memoryId: BO_KNOWLEDGE, userId: ANA, role: 'reader' } as never });
  await db.memoryShare.create({ data: { memoryId: BO_KNOWLEDGE, granteeId: ANA, grantorId: BO, role: 'reader' } as never });
  // Credentials and links.
  await db.userApiKey.create({ data: { userId: ANA, id: id(41), keyHash: 'hash-6153', keyPreview: 'hdr_user_6153', oauthScopes: [] } as never });
  await db.exchangeConnection.create({ data: { id: id(42), organizationId: SOLO_ORG, userId: ANA, mailboxEmail: 'ana6153@example.test', provider: 'gmail', toolConnectionId: 'tool-6153' } as never });
  await db.quotaCounter.create({ data: { id: id(40), scopeKind: 'user', scopeId: ANA, action: 'run.start', window: 'day', limit: 5, resetAt: new Date(Date.now() + 86_400_000) } as never });
}

/** Ana as one member of an organization Bo owns: her membership ends, the organization lives, her connection there goes. */
export async function anaInASharedOrganization(): Promise<void> {
  await person(ANA, 'ana6153'); await person(BO, 'bo6153');
  await db.organization.create({ data: { id: SHARED_ORG, name: 'shared6153', urn: 'shared6153.test' } });
  await db.orgMember.create({ data: { organizationId: SHARED_ORG, userId: BO, role: 'OWNER' } as never });
  await db.orgMember.create({ data: { organizationId: SHARED_ORG, userId: ANA, role: 'ADMIN' } as never });
  await db.exchangeConnection.create({ data: { id: id(43), organizationId: SHARED_ORG, userId: ANA, mailboxEmail: 'ana6153@example.test', provider: 'gmail', toolConnectionId: 'tool-6153' } as never });
}

/**
 * Reverse the order in which a sequential scan returns the fixture's rows: a no-op update writes a new version of a
 * row at the end of its table. A database a whole test run has used returns rows in an order of its own, and the
 * recording must not depend on it. Use with {@link withScans}, or the planner may read by an index and never see it.
 */
export async function reverseRowOrder(): Promise<number> {
  let moved = 0;
  for (const [table, column] of [
    ['users', 'id'], ['organizations', 'id'], ['org_members', 'created_at'], ['apps', 'id'], ['agents', 'id'],
    ['app_members', 'created_at'], ['memories', 'id'], ['memory_members', 'created_at'], ['secrets', 'id'],
  ] as const) {
    const [{ n }] = await db.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${table}`);
    // From the last row but one down to the first: each moves behind the ones moved before it.
    for (let k = n - 2; k >= 0; k--) {
      moved += await db.$executeRawUnsafe(`UPDATE ${table} t SET ${column} = t.${column} WHERE t.ctid = (SELECT ctid FROM ${table} ORDER BY ctid OFFSET ${k} LIMIT 1)`);
    }
  }
  return moved;
}

/**
 * Run `fn` with the planner of THIS WORKER'S test database held to one kind of scan, so that a read with no stated
 * order returns its rows in heap order (`'sequential'`) or in an index's order (`'index'`). The setting is the
 * database's default for new connections, so the client is reconnected, and it is reset afterwards.
 */
export async function withScans<T>(kind: 'sequential' | 'index', fn: () => Promise<T>): Promise<T> {
  const [{ name }] = await db.$queryRaw<Array<{ name: string }>>`SELECT current_database()::text AS name`;
  if (!/^hadron_test\w*$/.test(name)) throw new Error('withScans changes a database default: a test database only');
  const off = kind === 'sequential' ? ['enable_indexscan', 'enable_indexonlyscan', 'enable_bitmapscan'] : ['enable_seqscan'];
  try {
    for (const setting of off) await db.$executeRawUnsafe(`ALTER DATABASE "${name}" SET ${setting} = off`);
    await db.$disconnect();
    const [{ value }] = await db.$queryRawUnsafe<Array<{ value: string }>>(`SELECT current_setting('${off[0]}') AS value`);
    if (value !== 'off') throw new Error(`the planner setting ${off[0]} did not take`);
    return await fn();
  } finally {
    for (const setting of off) await db.$executeRawUnsafe(`ALTER DATABASE "${name}" RESET ${setting}`);
    await db.$disconnect();
  }
}
