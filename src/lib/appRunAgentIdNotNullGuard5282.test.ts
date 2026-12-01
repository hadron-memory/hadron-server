// #5282 (split from #3919, D1): while `AppRun.agentId` stays optional in schema.prisma, a `migrate dev`
// for an unrelated change would offer `ALTER TABLE "app_runs" ALTER COLUMN "agent_id" DROP NOT NULL;`, and
// the smoke-test whitelist keeps drift CI silent about it. This guard fails if any migration carries it.
// Plain vitest, no database.
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const MIGRATIONS_DIR = path.resolve(__dirname, '../../prisma/migrations');

const stripSqlComments = (sql: string): string => sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');

// A statement is `ALTER TABLE [public.]app_runs ...` whose action list holds `ALTER [COLUMN] agent_id DROP NOT NULL`
// (quoted or not, any case or spacing, alone or comma-joined with other actions).
const TABLE = String.raw`ALTER\s+TABLE\s+(?:(?:ONLY\s+)?(?:IF\s+EXISTS\s+)?|IF\s+EXISTS\s+ONLY\s+)(?:"?public"?\s*\.\s*)?"?app_runs"?\s`;
const ACTION = String.raw`ALTER\s+(?:COLUMN\s+)?"?agent_id"?\s+DROP\s+NOT\s+NULL`;
const OFFENDING = new RegExp(`${TABLE}[^;]*?${ACTION}`, 'i');

export function findAgentIdDropNotNull(files: ReadonlyArray<{ file: string; sql: string }>): string[] {
  const findings: string[] = [];
  for (const { file, sql } of files) {
    for (const statement of stripSqlComments(sql).split(';')) {
      if (OFFENDING.test(`${statement} `)) {
        findings.push(
          `${file}: "${statement.replace(/\s+/g, ' ').trim()}" drops NOT NULL on app_runs.agent_id; `
          + 'the database keeps NOT NULL + FK until the contract half of #3919 lands (see #3919, #5282).',
        );
      }
    }
  }
  return findings;
}

describe('#5282 no migration drops NOT NULL on app_runs.agent_id', () => {
  it('passes on the migrations as they stand', () => {
    const files = readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => path.join(d.name, 'migration.sql'))
      .filter((rel) => { try { readFileSync(path.join(MIGRATIONS_DIR, rel)); return true; } catch { return false; } })
      .map((rel) => ({ file: `prisma/migrations/${rel}`, sql: readFileSync(path.join(MIGRATIONS_DIR, rel), 'utf8') }));
    expect(files.length).toBeGreaterThan(100); // the scan really read the directory
    expect(findAgentIdDropNotNull(files)).toEqual([]);
  });

  it('fails on the statement migrate dev would offer, naming file, statement and #3919', () => {
    const found = findAgentIdDropNotNull([
      { file: 'prisma/migrations/29990101000000_x/migration.sql', sql: 'ALTER TABLE "app_runs" ALTER COLUMN "agent_id" DROP NOT NULL;\n' },
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]).toContain('29990101000000_x/migration.sql');
    expect(found[0]).toContain('ALTER COLUMN "agent_id" DROP NOT NULL');
    expect(found[0]).toContain('#3919');
  });

  it.each([
    ['lower case, unquoted, public-qualified', 'alter table public.app_runs alter column agent_id drop not null;'],
    ['without COLUMN, odd spacing', 'ALTER TABLE  "app_runs"\n  ALTER "agent_id"   DROP  NOT NULL;'],
    ['comma-joined with another action', 'ALTER TABLE "app_runs" ADD COLUMN "x" int, ALTER COLUMN "agent_id" DROP NOT NULL;'],
    ['after other statements in the file', 'SELECT 1;\nALTER TABLE ONLY "app_runs" ALTER COLUMN "agent_id" DROP NOT NULL;'],
    ['IF EXISTS ONLY, unquoted', 'ALTER TABLE IF EXISTS ONLY public.app_runs ALTER COLUMN agent_id DROP NOT NULL;'],
    ['IF EXISTS ONLY, quoted', 'ALTER TABLE IF EXISTS ONLY "public"."app_runs" ALTER COLUMN "agent_id" DROP NOT NULL;'],
  ])('fails on a variant: %s', (_name, sql) => {
    expect(findAgentIdDropNotNull([{ file: 'm.sql', sql }])).toHaveLength(1);
  });

  it.each([
    ['a different column of app_runs', 'ALTER TABLE "app_runs" ALTER COLUMN "owner_user_id" DROP NOT NULL;'],
    ['agent_id on another table', 'ALTER TABLE "app_run_events" ALTER COLUMN "agent_id" DROP NOT NULL;'],
    ['SET NOT NULL on agent_id', 'ALTER TABLE "app_runs" ALTER COLUMN "agent_id" SET NOT NULL;'],
    ['the statement only in a comment', '-- ALTER TABLE "app_runs" ALTER COLUMN "agent_id" DROP NOT NULL;\n/* ALTER TABLE "app_runs" ALTER COLUMN "agent_id" DROP NOT NULL; */'],
    ['agent_id of app_runs named in a separate statement', 'ALTER TABLE "app_runs" ADD COLUMN "x" int;\nALTER TABLE "agents" ALTER COLUMN "agent_id" DROP NOT NULL;'],
  ])('does not fail on: %s', (_name, sql) => {
    expect(findAgentIdDropNotNull([{ file: 'm.sql', sql }])).toEqual([]);
  });
});
