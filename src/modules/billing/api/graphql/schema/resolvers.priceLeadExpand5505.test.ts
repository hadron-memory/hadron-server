/**
 * #5505 EXPAND step (hrn:node:hadronmemory.com:specs:cor:dmo:170:06, Holger A 2026-11-28; Xan's gate and its amendment):
 * the database will enforce the 60-second price-row lead, so before the CONTRACT migration moves the trigger's INSERT
 * bound from now to now + 60 s, `setAiModelPrice` must already write rows that bound accepts, with a named margin for a
 * clock difference between this process and the database, and must map the contract trigger's refusal to its own typed
 * refusal. This step changes nothing in the database.
 *
 * The contract arm does not exist yet, so the pins that need it install it on this worker's own database for the test
 * (`installContractArm`: the shared SQL source with its INSERT bound moved to now + 60 s and its refusal text replaced by
 * the contract wording) and restore the shared source afterwards.
 *
 * Red on main: pins 1, 2, 3, 5, 7 and 8 (main's default is now + 60 s on the app clock, which the contract arm refuses as
 * soon as the app clock is behind the database's; main does not recognise the contract arm's refusal, so a caller sees an
 * internal error; main has no exported refusal prefix; main accepts an effectiveAt 62 s ahead). Pins 4 and 6 are guards that pass on main by design: the previous image's default is still accepted
 * during the overlap, and the shared SQL source is untouched by this step.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApolloServer } from '@apollo/server';
import { db } from '../../../../../shared/integrations/db/client.js';
import { cleanDb } from '../../../../../shared/test/helpers.js';
import { generateId } from '../../../../../shared/lib/id.js';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';
import { resolvers, type Context } from '../../../../../composition/api/graphql/schema/resolvers.js';
import * as priceCache from '../../../lib/metering/priceCache.js';

const { clearPriceCache, PRICE_CACHE_TTL_MS } = priceCache;
// Read off the module object so that main (which has neither) fails these pins on their values rather than at import.
const MIN_LEAD_MS = (priceCache as Record<string, unknown>).PRICE_ROW_MIN_LEAD_MS as number | undefined;
const MARGIN_MS = (priceCache as Record<string, unknown>).PRICE_ROW_LEAD_MARGIN_MS as number | undefined;
const REFUSAL_PREFIX = (priceCache as Record<string, unknown>).PRICE_ROW_LEAD_REFUSAL_PREFIX as string | undefined;

const SOURCE = readFileSync(new URL('../../../../../../prisma/ai-model-price-invariants.sql', import.meta.url), 'utf8');
const EXPAND_BOUND = "IF NEW.effective_at < (clock_timestamp() AT TIME ZONE 'UTC')\n";
const EXPAND_REFUSAL = "'Price rows are never dated in the past: a new price takes effect from now on'";
/**
 * The contract arm's refusal wording (#5505 contract step), built from the one exported prefix the contract migration
 * must use (pin 7 holds it to that), so this test cannot drift from what the image recognises.
 */
const CONTRACT_REFUSAL = `'${REFUSAL_PREFIX ?? 'Price rows take effect at least'} ${PRICE_CACHE_TTL_MS / 1000} seconds from now: a new price is never dated sooner'`;

/**
 * Pin 7's rule, as a function so the pin can also prove it bites: a price-row INSERT bound that adds a lead to the
 * database clock must be refused with `<prefix> <N> seconds from now`, or the serving image would not recognise it.
 *
 * #5742: judged per bound, within that bound's own branch. Comments are blanked first (a phrase in a comment raises
 * nothing), then for every bound the THEN part of the IF whose condition holds it (up to its own ELSIF, ELSE or END IF)
 * must RAISE EXCEPTION with the recognised wording. A recognised refusal in another branch, or in the ELSE of the same
 * IF, does not count: it is not what a row this bound refuses would meet.
 */
const LEAD_BOUND = /effective_at\s*<\s*\(clock_timestamp\(\)[^\n]*\)\s*\+\s*interval/g;

/** `sql` with `--` and `/* *\/` comments replaced by spaces (same length), string literals kept. */
function blankSqlComments(sql: string): string {
  let out = '';
  for (let i = 0; i < sql.length;) {
    if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += sql.slice(i, j + 1);
      i = j + 1;
    } else if (sql.startsWith('--', i)) {
      const end = sql.indexOf('\n', i);
      const j = end === -1 ? sql.length : end;
      out += ' '.repeat(j - i);
      i = j;
    } else if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      const j = end === -1 ? sql.length : end + 2;
      out += sql.slice(i, j).replace(/[^\n]/g, ' ');
      i = j;
    } else {
      out += sql[i++];
    }
  }
  return out;
}

/** `code` (comments already blanked) with each string literal's content replaced by spaces, so keywords inside text never count. */
const blankStrings = (code: string) => code.replace(/'(?:[^']|'')*'/g, (s) => `'${' '.repeat(s.length - 2)}'`);

/**
 * The THEN part of the IF statement whose condition contains `at`: from that IF's THEN to its own ELSIF, ELSE or END IF
 * at the same depth (nested IF and CASE blocks skipped). null when `at` is not in an IF condition.
 */
function thenPartAround(code: string, at: number): string | null {
  const bare = blankStrings(code);
  const ifStarts = [...bare.slice(0, at).matchAll(/\bIF\b(?!\s+(?:NOT\s+)?EXISTS\b(?!\s*\())/gi)].filter((m) => !/\bEND\s+$/i.test(bare.slice(0, m.index)));
  const start = ifStarts.at(-1)?.index;
  if (start === undefined) return null;
  const token = /\bEND\s+(?:IF|CASE|LOOP)\b|\bEND\b|\bIF\b(?!\s+(?:NOT\s+)?EXISTS\b(?!\s*\())|\bCASE\b|\bBEGIN\b|\bLOOP\b|\bTHEN\b|\bELSIF\b|\bELSE\b/gi;
  token.lastIndex = start;
  let depth = 0;
  let body = -1;
  const cases: Array<{ kind: 'CASE' | 'BEGIN' | 'LOOP'; depth: number }> = [];
  for (let m = token.exec(bare); m; m = token.exec(bare)) {
    const word = m[0].toUpperCase().replace(/\s+/g, ' ');
    if (word === 'CASE') cases.push({ kind: 'CASE', depth });
    // LOOP tracking here is redundant for balanced SQL: END LOOP cannot pop a CASE or BEGIN.
    // BEGIN and nested CASE still need their own entries; outerBranchOnly masks the loop itself.
    else if (cases.length && (word === 'BEGIN' || word === 'LOOP')) cases.push({ kind: word, depth });
    else if (cases.length && (word === `END ${cases.at(-1)!.kind}` || (word === 'END' && cases.at(-1)!.kind !== 'LOOP'))) cases.pop();
    else if (cases.at(-1)?.kind === 'CASE' && cases.at(-1)?.depth === depth && (word === 'THEN' || word === 'ELSE')) continue; // CASE's own arms
    else if (word === 'IF') depth += 1;
    else if (word === 'END IF') {
      if (depth === 1 && body >= 0) return code.slice(body, m.index);
      depth -= 1;
    } else if (depth === 1 && word === 'THEN' && body < 0) {
      if (m.index < at) return null; // the bound is past this IF's condition: not in a condition at all
      body = m.index + m[0].length;
    } else if (depth === 1 && (word === 'ELSIF' || word === 'ELSE') && body >= 0) return code.slice(body, m.index);
  }
  return null;
}

/** Blank nested IF/CASE blocks: a conditional refusal does not prove the outer branch refuses. */
function outerBranchOnly(code: string): string {
  const bare = blankStrings(code);
  const tokens = /\bEND\s+(?:IF|CASE|LOOP)\b|\bEND\b|\bIF\b(?!\s+(?:NOT\s+)?EXISTS\b(?!\s*\())|\bCASE\b|\bBEGIN\b|\bLOOP\b/gi;
  const stack: Array<'IF' | 'CASE' | 'BEGIN' | 'LOOP'> = [];
  let start = -1;
  let out = '';
  let last = 0;
  for (const m of bare.matchAll(tokens)) {
    const word = m[0].toUpperCase().replace(/\s+/g, ' ');
    if (word === 'IF' || word === 'CASE' || word === 'BEGIN' || word === 'LOOP') {
      if (stack.length === 0) start = m.index;
      stack.push(word);
    } else if (stack.length && (word === `END ${stack.at(-1)}` || (word === 'END' && (stack.at(-1) === 'CASE' || stack.at(-1) === 'BEGIN')))) {
      stack.pop();
      if (stack.length === 0) {
        out += code.slice(last, start) + code.slice(start, m.index + m[0].length).replace(/[^\n]/g, ' ');
        last = m.index + m[0].length;
      }
    }
  }
  // An unclosed nested block cannot prove an unconditional refusal either.
  return out + (stack.length ? code.slice(last, start) : code.slice(last));
}

const addsLeadWithoutRecognisedRefusal = (sql: string, prefix: string) => {
  const code = blankSqlComments(sql);
  const raised = new RegExp(`\\bRAISE\\s+EXCEPTION\\s+'${prefix} \\d+ seconds from now`, 'i');
  return [...code.matchAll(LEAD_BOUND)].some((m) => !raised.test(outerBranchOnly(thenPartAround(code, m.index) ?? '')));
};
function prismaSqlFiles(): string[] {
  const root = new URL('../../../../../../prisma/', import.meta.url);
  const files = readdirSync(root).filter(f => f.endsWith('.sql')).map(f => new URL(f, root));
  const migrations = new URL('migrations/', root);
  for (const d of readdirSync(migrations)) {
    const f = new URL(`${d}/migration.sql`, migrations);
    if (existsSync(f)) files.push(f);
  }
  return files.map(f => f.pathname);
}

/** The shared source with the contract step's INSERT bound (now + 60 s) and refusal text, for these pins only. */
function contractArmSql(): string {
  expect(SOURCE.split(EXPAND_BOUND)).toHaveLength(2);
  expect(SOURCE.split(EXPAND_REFUSAL)).toHaveLength(2);
  return SOURCE
    .replace(EXPAND_BOUND, `IF NEW.effective_at < (clock_timestamp() AT TIME ZONE 'UTC') + interval '${PRICE_CACHE_TTL_MS / 1000} seconds'\n`)
    .replace(EXPAND_REFUSAL, CONTRACT_REFUSAL);
}

const server = new ApolloServer<Context>({ typeDefs, resolvers });
async function gql(query: string, ctx: Partial<Context>, variables?: Record<string, unknown>) {
  const res = await server.executeOperation({ query, variables }, { contextValue: { db, ...ctx } as Context });
  if (res.body.kind !== 'single') throw new Error('unexpected');
  return res.body.singleResult;
}
const SET_PRICE = `mutation($input: SetAiModelPriceInput!) { setAiModelPrice(input: $input) { id effectiveAt } }`;
const priceInput = { provider: 'anthropic', model: 'claude-lead-5505', inputMicroCentsPerMTok: '30000000', outputMicroCentsPerMTok: '150000000' };

let pg: Client;
let admin: string;
const adminCtx = (): Partial<Context> => ({ userId: admin, roles: ['ADMIN'] });

beforeAll(async () => { pg = new Client({ connectionString: process.env.DATABASE_URL }); await pg.connect(); });
afterAll(async () => { await pg.end(); });
beforeEach(async () => {
  await cleanDb(db);
  clearPriceCache();
  admin = (await db.user.create({ data: { id: generateId(), githubId: 55051, githubUsername: 'lead-5505-admin', roles: ['ADMIN'] } })).id;
});
afterEach(async () => {
  vi.useRealTimers();
  await pg.query(SOURCE); // restore the shared (expand) arm whatever a pin installed
});

const installContractArm = () => pg.query(contractArmSql());
/** This process's clock runs `ms` behind the database's (the database and the test share one real clock). */
function appClockBehindBy(ms: number): Date {
  const appNow = new Date(Date.now() - ms);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(appNow);
  return appNow;
}
const insertDirect = (effectiveAt: Date) => pg.query(
  `INSERT INTO ai_model_prices (id, provider, model, tier, input_micro_cents_per_mtok, output_micro_cents_per_mtok, effective_at)
   VALUES ($1, 'anthropic', 'claude-direct-5505', 1, 7, 9, $2::timestamptz AT TIME ZONE 'UTC')`,
  [generateId(), effectiveAt.toISOString()],
);

describe('#5505 expand: setAiModelPrice keeps a named margin over the database lead', () => {
  it('pin 5: the minimum lead is the cache lifetime plus a named, positive margin', () => {
    expect(MARGIN_MS).toBeGreaterThan(0);
    expect(MIN_LEAD_MS).toBe(PRICE_CACHE_TTL_MS + (MARGIN_MS ?? NaN));
  });

  it('pin 1: an omitted effectiveAt is now plus the cache lifetime plus the margin (app clock)', async () => {
    const appNow = appClockBehindBy(0);
    const res = await gql(SET_PRICE, adminCtx(), { input: priceInput });
    expect(res.errors).toBeUndefined();
    const at = new Date((res.data as { setAiModelPrice: { effectiveAt: string } }).setAiModelPrice.effectiveAt).getTime();
    expect(at - appNow.getTime()).toBe(PRICE_CACHE_TTL_MS + (MARGIN_MS ?? NaN));
  });

  it('pin 2: under the contract arm, with the app clock 3 s behind the database, the default and an effectiveAt at exactly the earliest both succeed', async () => {
    await installContractArm();
    const appNow = appClockBehindBy(3_000);
    const dflt = await gql(SET_PRICE, adminCtx(), { input: priceInput });
    expect(dflt.errors).toBeUndefined();
    const exact = new Date(appNow.getTime() + (MIN_LEAD_MS ?? PRICE_CACHE_TTL_MS)).toISOString();
    const atEarliest = await gql(SET_PRICE, adminCtx(), { input: { ...priceInput, tier: 2, effectiveAt: exact } });
    expect(atEarliest.errors).toBeUndefined();
    expect(await db.aiModelPrice.count()).toBe(2);
  });

  it('pin 3: under the contract arm, a clock difference beyond the margin is the typed BAD_USER_INPUT and writes nothing', async () => {
    await installContractArm();
    appClockBehindBy(10_000);
    const res = await gql(SET_PRICE, adminCtx(), { input: priceInput });
    expect(res.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(res.errors?.[0]?.message).toMatch(/too soon by the database's clock/);
    expect(await db.aiModelPrice.count()).toBe(0);
  });

  it('pin 4 (guard, overlap): the previous image\'s default (now + the cache lifetime, written a request later) is accepted by the trigger as shipped, and refused only by the contract arm', async () => {
    const oldDefault = () => new Date(Date.now() + PRICE_CACHE_TTL_MS);
    await expect(insertDirect(oldDefault())).resolves.toBeTruthy();
    await installContractArm();
    await expect(insertDirect(new Date(Date.now() + PRICE_CACHE_TTL_MS - 1_000))).rejects.toMatchObject({ code: '23514' });
    await expect(insertDirect(new Date(Date.now() + PRICE_CACHE_TTL_MS + 1_000))).resolves.toBeTruthy();
  });

  it('pin 8: an explicit effectiveAt inside the newly refused band (60-65 s ahead) is the typed BAD_USER_INPUT and writes nothing', async () => {
    const appNow = appClockBehindBy(0);
    const res = await gql(SET_PRICE, adminCtx(), { input: { ...priceInput, effectiveAt: new Date(appNow.getTime() + 62_000).toISOString() } });
    expect(res.errors?.[0]?.extensions?.code).toBe('BAD_USER_INPUT');
    expect(res.errors?.[0]?.message).toMatch(/at least 65 seconds from now/);
    expect(await db.aiModelPrice.count()).toBe(0);
  });

  it('pin 7 (guard, coupling to the contract step): every SQL under prisma/ that adds a lead to the price-row INSERT bound refuses with the exported prefix', () => {
    expect(REFUSAL_PREFIX).toBe('Price rows take effect at least');
    const files = prismaSqlFiles();
    expect(files.some(f => f.endsWith('ai-model-price-invariants.sql'))).toBe(true);
    expect(files.filter(f => addsLeadWithoutRecognisedRefusal(readFileSync(f, 'utf8'), REFUSAL_PREFIX!))).toEqual([]);
    // The rule bites: the contract arm as this test installs it passes, and the same arm reworded fails.
    expect(addsLeadWithoutRecognisedRefusal(contractArmSql(), REFUSAL_PREFIX!)).toBe(false);
    expect(addsLeadWithoutRecognisedRefusal(contractArmSql().replace(CONTRACT_REFUSAL, "'Price rows must be sixty seconds ahead'"), REFUSAL_PREFIX!)).toBe(true);
  });

  /**
   * #5742: pin 7's rule must judge the bound and the refusal within the bound's own branch. A recognised refusal elsewhere
   * in the file (a comment, another branch, the ELSE of the same IF) is not the refusal that branch raises, so the serving
   * image would still meet an unrecognised message. Each fixture is the contract arm with its refusal reworded, plus the
   * recognised wording somewhere the INSERT branch does not raise it.
   */
  describe('pin 7 scope (#5742): the recognised refusal must be raised in the bound\'s own branch', () => {
    const UNRECOGNISED = "'Price rows must be sixty seconds ahead'";
    const reworded = () => {
      const sql = contractArmSql().replace(CONTRACT_REFUSAL, UNRECOGNISED);
      expect(sql).toContain(`RAISE EXCEPTION ${UNRECOGNISED}`);
      return sql;
    };
    const flagged = (sql: string) => addsLeadWithoutRecognisedRefusal(sql, REFUSAL_PREFIX!);

    it('flags the branch when the recognised wording appears only in a -- comment inside it', () => {
      const sql = reworded().replace(`RAISE EXCEPTION ${UNRECOGNISED}`, `-- was: RAISE EXCEPTION ${CONTRACT_REFUSAL}\n      RAISE EXCEPTION ${UNRECOGNISED}`);
      expect(sql).toContain(CONTRACT_REFUSAL);
      expect(flagged(sql)).toBe(true);
    });

    it('flags the branch when the recognised wording appears only in a /* */ comment', () => {
      const sql = reworded().replace(`RAISE EXCEPTION ${UNRECOGNISED}`, `/* RAISE EXCEPTION ${CONTRACT_REFUSAL} */ RAISE EXCEPTION ${UNRECOGNISED}`);
      expect(flagged(sql)).toBe(true);
    });

    it('flags the branch when the recognised wording is only a string it does not raise', () => {
      const sql = reworded().replace(`RAISE EXCEPTION ${UNRECOGNISED}`, `PERFORM pg_notify('price_lead', ${CONTRACT_REFUSAL});\n      RAISE EXCEPTION ${UNRECOGNISED}`);
      expect(sql).toContain(`pg_notify('price_lead', ${CONTRACT_REFUSAL})`);
      expect(flagged(sql)).toBe(true);
    });

    it('flags the branch when the recognised refusal is raised only in another branch (DELETE)', () => {
      const deleteRefusal = "'Price rows are kept: a price row is never deleted'";
      const sql = reworded().replace(deleteRefusal, CONTRACT_REFUSAL);
      expect(sql).toContain(`RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(flagged(sql)).toBe(true);
    });

    it('flags the branch when the recognised refusal is raised only in the ELSE of the bound\'s own IF', () => {
      const sql = reworded().replace(
        `RAISE EXCEPTION ${UNRECOGNISED} USING ERRCODE = '23514';\n`,
        `RAISE EXCEPTION ${UNRECOGNISED} USING ERRCODE = '23514';\n    ELSE\n      RAISE EXCEPTION ${CONTRACT_REFUSAL} USING ERRCODE = '23514';\n`,
      );
      expect(sql).toContain(`ELSE\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(flagged(sql)).toBe(true);
    });

    it('keeps the bound branch across CASE arms before its own refusal (#5795 F1)', () => {
      const sql = contractArmSql().replace(
        `RAISE EXCEPTION ${CONTRACT_REFUSAL}`,
        `CASE WHEN false THEN PERFORM 1; ELSE PERFORM 2; END CASE;\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`,
      );
      expect(sql).toContain(`END CASE;\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(flagged(sql)).toBe(false);
    });

    it.each(['IF', 'CASE'] as const)('flags a recognised refusal only inside a nested %s (#5795 F2)', (kind) => {
      const nested = kind === 'IF'
        ? `IF false THEN RAISE EXCEPTION ${CONTRACT_REFUSAL}; END IF;`
        : `CASE WHEN false THEN RAISE EXCEPTION ${CONTRACT_REFUSAL}; ELSE PERFORM 1; END CASE;`;
      const sql = contractArmSql().replace(`RAISE EXCEPTION ${CONTRACT_REFUSAL} USING ERRCODE = '23514';`, nested);
      expect(sql).toContain(nested);
      expect(flagged(sql)).toBe(true);
    });

    it.each([
      ['BEGIN...END', 'BEGIN PERFORM 1; END;'],
      ['LOOP...END LOOP', 'LOOP EXIT; END LOOP;'],
    ])('flags a refusal nested in CASE after %s (#5834 blind F1)', (_name, inner) => {
      const nested = `CASE WHEN false THEN ${inner} RAISE EXCEPTION ${CONTRACT_REFUSAL}; ELSE PERFORM 1; END CASE;`;
      const sql = contractArmSql().replace(`RAISE EXCEPTION ${CONTRACT_REFUSAL} USING ERRCODE = '23514';`, nested);
      expect(sql).toContain(nested);
      expect(flagged(sql)).toBe(true);
    });

    it.each([
      ['BEGIN...END', 'BEGIN PERFORM 1; END;'],
      ['LOOP...END LOOP', 'LOOP EXIT; END LOOP;'],
    ])('accepts a branch-level refusal after CASE containing %s (#5834 local delta)', (_name, inner) => {
      const nested = `CASE WHEN false THEN ${inner} ELSE PERFORM 2; END CASE;`;
      const sql = contractArmSql().replace(`RAISE EXCEPTION ${CONTRACT_REFUSAL}`, `${nested}\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(sql).toContain(`${nested}\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(flagged(sql)).toBe(false);
    });

    it.each([
      ['CASE expression', `PERFORM CASE WHEN true THEN 1 ELSE 2 END;`],
      ['IF and LOOP', `IF false THEN LOOP EXIT; END LOOP; ELSE PERFORM 1; END IF;`],
    ])('accepts a branch-level refusal after %s (#5834 blind F1 control)', (_name, nested) => {
      const sql = contractArmSql().replace(`RAISE EXCEPTION ${CONTRACT_REFUSAL}`, `${nested}\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(sql).toContain(`${nested}\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(flagged(sql)).toBe(false);
    });

    it('accepts a branch-level refusal beside a nested IF that raises nothing (#5795 F2 control)', () => {
      const sql = contractArmSql().replace(
        `RAISE EXCEPTION ${CONTRACT_REFUSAL}`,
        `IF false THEN PERFORM 1; END IF;\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`,
      );
      expect(sql).toContain(`END IF;\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(flagged(sql)).toBe(false);
    });

    it('controls: the shipped trigger and the contract arm (bound and recognised refusal in one branch) still pass', () => {
      expect(flagged(SOURCE)).toBe(false);
      expect(flagged(contractArmSql())).toBe(false);
      // A comment in the branch does not hide a refusal that is really raised there.
      expect(flagged(contractArmSql().replace(`RAISE EXCEPTION ${CONTRACT_REFUSAL}`, `-- the contract refusal\n      RAISE EXCEPTION ${CONTRACT_REFUSAL}`))).toBe(false);
      // Keywords inside a string literal are text, not structure: an 'END IF' in the condition's setting name changes nothing.
      const quoted = contractArmSql().replace("'hadron.allow_past_price_row'", "'hadron.allow_past_price_row end if'");
      expect(quoted).toContain("'hadron.allow_past_price_row end if'");
      expect(flagged(quoted)).toBe(false);
    });

    // The judge deliberately does not prove that both arms of a nested IF refuse.
    // Even two raising arms remain conditional for this conservative check.
    describe('#5859: conservative nested-block guards', () => {
      const raise = `RAISE EXCEPTION ${CONTRACT_REFUSAL} USING ERRCODE = '23514';`;
      const withBody = (body: string) => {
        const source = contractArmSql();
        expect(source.split(raise)).toHaveLength(2);
        const sql = source.replace(raise, () => body);
        expect(sql).toContain(body);
        return sql;
      };

      it.each([
        ['zero-iteration loop', `WHILE false LOOP ${raise} END LOOP;`],
        ['IF EXISTS subquery', `IF EXISTS (SELECT 1 FROM pg_class) THEN ${raise} END IF;`],
        ['IF NOT EXISTS subquery', `IF NOT EXISTS (SELECT 1 FROM pg_class) THEN ${raise} END IF;`],
        ['caught refusal', `BEGIN ${raise} EXCEPTION WHEN OTHERS THEN NULL; END;`],
        ['unclosed nested block', `BEGIN ${raise}`],
        ['depth two', `IF false THEN CASE WHEN false THEN NULL; END CASE; ${raise} END IF;`],
        ['sequential blocks', `IF false THEN ${raise} END IF; CASE WHEN false THEN ${raise} END CASE;`],
      ])('flags a refusal only in %s', (_name, body) => {
        expect(flagged(withBody(body))).toBe(true);
      });

      it.each([
        ['loop', 'WHILE false LOOP NULL; END LOOP;'],
        ['caught block', 'BEGIN NULL; EXCEPTION WHEN OTHERS THEN NULL; END;'],
        ['depth two', 'IF false THEN CASE WHEN false THEN NULL; END CASE; END IF;'],
        ['sequential blocks', 'IF false THEN NULL; END IF; CASE WHEN false THEN NULL; END CASE;'],
        ['IF EXISTS DDL', 'DROP TABLE IF EXISTS example;'],
        ['IF NOT EXISTS DDL', 'CREATE TABLE IF NOT EXISTS example (id int);'],
        ['quoted CASE and LOOP', "PERFORM 'CASE LOOP END IF';"],
      ])('accepts a branch-level refusal after %s', (_name, prefix) => {
        expect(flagged(withBody(`${prefix}\n${raise}`))).toBe(false);
      });

      it('flags a refusal only in the outer ELSIF arm', () => {
        expect(flagged(withBody(`PERFORM 1; ELSIF false THEN ${raise}`))).toBe(true);
      });
      it('accepts a branch-level refusal before the outer ELSIF', () => {
        expect(flagged(withBody(`${raise} ELSIF false THEN PERFORM 1;`))).toBe(false);
      });
    });

    it('fails closed: a lead bound outside any IF condition is flagged, whatever the file raises', () => {
      const sql = `DO $$ BEGIN PERFORM NEW.effective_at < (clock_timestamp() AT TIME ZONE 'UTC') + interval '60 seconds'; RAISE EXCEPTION ${CONTRACT_REFUSAL}; END $$;`;
      expect(sql).toContain(`RAISE EXCEPTION ${CONTRACT_REFUSAL}`);
      expect(flagged(sql)).toBe(true);
    });
  });

  it('pin 6 (guard): the expand step leaves the database bound at "not in the past" (the contract is a later migration)', () => {
    expect(SOURCE).toContain(EXPAND_BOUND);
    expect(SOURCE).not.toMatch(/clock_timestamp\(\) AT TIME ZONE 'UTC'\)\s*\+/);
  });
});
