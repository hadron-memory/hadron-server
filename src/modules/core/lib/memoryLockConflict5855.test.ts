/**
 * #5855: `isDeadlockVictim` (the predicate behind `mapDeadlockToWriteConflict` and restoreNode's conflict) recognises the
 * typed-query 40P01 through the one shared `isDeadlock` (#5798), keeps P2034 and the raw P2010 form, and still refuses
 * every other failure, including a "40P01" that is not the connector's SQLSTATE. rootPageDeadlock5855.test.ts is the
 * integration proof against the real engine.
 */
import { describe, expect, it } from 'vitest';
import { GraphQLError } from 'graphql';
import { Prisma } from '../../../generated/prisma/index.js';
import { isDeadlockVictim, mapDeadlockToWriteConflict } from './memoryLockConflict.js';

const raw = (code: string) => new Prisma.PrismaClientKnownRequestError(`Raw query failed. Code: \`${code}\``, { code: 'P2010', clientVersion: 'test', meta: { code } });
const p2034 = () => new Prisma.PrismaClientKnownRequestError(
  'Transaction failed due to a write conflict or a deadlock. Please retry your transaction', { code: 'P2034', clientVersion: 'test' });
const typed = (pgCode: string) => new Prisma.PrismaClientUnknownRequestError(
  `\nError occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${pgCode}", message: "x", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`,
  { clientVersion: 'test' },
);

describe('#5855 isDeadlockVictim', () => {
  it('is a victim for the typed-query 40P01, the raw P2010 40P01 and P2034', () => {
    for (const e of [typed('40P01'), raw('40P01'), p2034()]) expect(isDeadlockVictim(e)).toBe(true);
  });
  it('is not a victim for any other failure', () => {
    const elsewhere = new Prisma.PrismaClientUnknownRequestError(
      'ConnectorError(ConnectorError { kind: QueryError(PostgresError { code: "23505", message: "duplicate key value 40P01" }) })',
      { clientVersion: 'test' },
    );
    for (const e of [typed('40001'), typed('23505'), elsewhere, raw('40001'), raw('23505'), new Error('40P01'), undefined, 'deadlock']) {
      expect(isDeadlockVictim(e)).toBe(false);
    }
  });
  it('mapDeadlockToWriteConflict answers the typed-query form as MEMORY_WRITE_CONFLICT and passes anything else through', async () => {
    const mapped = await mapDeadlockToWriteConflict('m1', async () => { throw typed('40P01'); }).catch((e: unknown) => e);
    expect(mapped).toBeInstanceOf(GraphQLError);
    expect((mapped as GraphQLError).extensions).toMatchObject({ code: 'MEMORY_WRITE_CONFLICT', memoryId: 'm1' });
    const other = typed('23505');
    await expect(mapDeadlockToWriteConflict('m1', async () => { throw other; })).rejects.toBe(other);
  });
});
