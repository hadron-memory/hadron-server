/**
 * #6081: `retryDerivedSlugRace`'s `suppliedClashRefusal`. A supplied slug's URN clash throws the door's refusal; every other
 * error, a door that passes no refusal (createAgent), and a DERIVED slug (which keeps retrying, #5300) are unchanged.
 * The doors themselves are pinned through HTTP in src/api/graphql/schema/suppliedUrnRaceHttp6081.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { isUrnUniqueViolationOf, retryDerivedSlugRace } from './derivedSlug.js';

const urnClash = Object.assign(new Error('unique'), { code: 'P2002', meta: { modelName: 'Memory', target: ['urn'] } });
const otherUnique = Object.assign(new Error('unique'), { code: 'P2002', meta: { modelName: 'Memory', target: ['id'] } });
const otherModelUrn = Object.assign(new Error('unique'), { code: 'P2002', meta: { modelName: 'Agent', target: ['urn'] } });
const notUnique = Object.assign(new Error('boom'), { code: 'P2003' });
const isMemoryUrn = (e: unknown) => isUrnUniqueViolationOf(e, ['Memory']);
const refusal = new Error('the door refusal');

/** Runs `run` under a supplied slug (derived: false) and reports what was thrown and how many times `run` ran. */
async function supplied(err: Error, withRefusal: boolean) {
  let runs = 0;
  const thrown = await retryDerivedSlugRace(false, isMemoryUrn, async () => { runs++; throw err; }, withRefusal ? () => refusal : undefined)
    .then(() => null, (e: unknown) => e);
  return { thrown, runs };
}

describe('#6081: a supplied slug that loses the URN race', () => {
  it('throws the door refusal, once, with no retry', async () => {
    expect(await supplied(urnClash, true)).toEqual({ thrown: refusal, runs: 1 });
  });

  it('(d) a different unique violation, another model\'s URN clash, or a non-unique error is thrown as it came', async () => {
    for (const err of [otherUnique, otherModelUrn, notUnique]) expect(await supplied(err, true)).toEqual({ thrown: err, runs: 1 });
  });

  it('a door that passes no refusal (createAgent) still gets the raw clash, as before', async () => {
    expect(await supplied(urnClash, false)).toEqual({ thrown: urnClash, runs: 1 });
  });
});

describe('#6081 (e): a derived slug keeps retrying, refusal or not', () => {
  it('a clash on the first attempt runs the create again and returns its result', async () => {
    let runs = 0;
    const out = await retryDerivedSlugRace(true, isMemoryUrn, async () => { runs++; if (runs === 1) throw urnClash; return 'created'; }, () => refusal);
    expect({ out, runs }).toEqual({ out: 'created', runs: 2 });
  });
});
