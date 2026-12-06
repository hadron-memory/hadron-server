/** #6159: physical AppGrant rows retain their historical names, while the
 * public enum and wire maps expose only ticker.subscribe-workers. */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { parse, Kind, type EnumTypeDefinitionNode } from 'graphql';
import { db } from '../../../../shared/integrations/db/client.js';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';
import { APP_GRANT_NAMES, GRANT_ENUM_TO_NAME, GRANT_NAME_TO_ENUM } from './bounds.js';

const root = new URL('../../../../../prisma/', import.meta.url);
const CHECK_LIST = /ADD CONSTRAINT chk_app_grants_shape CHECK\s*\(\s*name IN \(([^)]*)\)\s*\)/;
const listOf = (sql: string): string[] => {
  const m = CHECK_LIST.exec(sql);
  if (!m) throw new Error('no chk_app_grants_shape name list found');
  return [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]).sort();
};
const sorted = (xs: readonly string[]) => [...xs].sort();

describe('#3341 the closed grant-name list agrees everywhere it is written', () => {
  it('ticker-invariants.sql (a fresh database) lists exactly APP_GRANT_NAMES', () => {
    expect(listOf(readFileSync(new URL('ticker-invariants.sql', root), 'utf8'))).toEqual(sorted(APP_GRANT_NAMES));
  });
  it('the NEWEST migration that rewrites the CHECK (a migrated database) lists exactly APP_GRANT_NAMES', () => {
    const dirs = readdirSync(new URL('migrations/', root)).filter(d => /^\d{14}_/.test(d)).sort();
    const newest = dirs.filter(d => readFileSync(new URL(`migrations/${d}/migration.sql`, root), 'utf8').includes('chk_app_grants_shape')).pop();
    expect(newest).toBeDefined();
    expect(listOf(readFileSync(new URL(`migrations/${newest}/migration.sql`, root), 'utf8'))).toEqual(sorted(APP_GRANT_NAMES));
  });
  it('the live database constraint lists exactly APP_GRANT_NAMES', async () => {
    const rows = await db.$queryRaw<Array<{ def: string }>>`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'chk_app_grants_shape'`;
    expect(rows).toHaveLength(1);
    expect([...rows[0].def.matchAll(/'([^']+)'::text/g)].map(x => x[1]).sort()).toEqual(sorted(APP_GRANT_NAMES));
  });
  it('#6159: GraphQL and both wire maps expose only the remaining ticker name', () => {
    const doc = parse(typeDefs);
    const def = doc.definitions.find((d): d is EnumTypeDefinitionNode => d.kind === Kind.ENUM_TYPE_DEFINITION && d.name.value === 'AppGrantName');
    expect((def?.values ?? []).map(v => v.name.value)).toEqual(['TICKER_SUBSCRIBE_WORKERS']);
    expect(GRANT_NAME_TO_ENUM).toEqual({ 'ticker.subscribe-workers': 'TICKER_SUBSCRIBE_WORKERS' });
    expect(GRANT_ENUM_TO_NAME).toEqual({ TICKER_SUBSCRIBE_WORKERS: 'ticker.subscribe-workers' });
  });

});
