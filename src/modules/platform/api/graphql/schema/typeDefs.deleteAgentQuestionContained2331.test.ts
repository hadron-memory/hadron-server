/**
 * #2331 — deleteAgent's description must name the QUESTION_CONTAINED refusal.
 * The resolver runs assertMemoryMayBeRemoved, `core`'s moment "before a memory
 * is removed" (#6153). Its first filler is `platform`'s question check
 * (memoryHoldsQuestions), which runs ahead of `specs`' minted-corpus filler and
 * never asks isMintedSpecPermanenceEnforced, so the refusal is live even when
 * minted-corpus enforcement is off. Pins the structural facts; wording stays free.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

const flat = (value: string) => value.replace(/\s+/g, ' ').toLowerCase();

function deleteAgentDescription(): string {
  const at = typeDefs.indexOf('deleteAgent(ref: ID!): Boolean!');
  expect(at).toBeGreaterThan(0);
  const from = typeDefs.lastIndexOf('Soft-delete an Agent', at);
  expect(from).toBeGreaterThanOrEqual(0);
  return flat(typeDefs.slice(from, at));
}

describe('#2331 — deleteAgent documents the QUESTION_CONTAINED refusal', () => {
  it('names the code and the condition', () => {
    const block = deleteAgentDescription();
    expect(block).toContain('question_contained');
    expect(block).toMatch(/system memory holds a question or a question log/);
  });

  it('distinguishes unconditional question protection from conditional minted-content retention', () => {
    const block = deleteAgentDescription();
    expect(block).toContain('question protection always applies');
    expect(block).toMatch(/if this server requires minted content to be retained, its separate deletion restrictions also apply/);
  });

  it('keeps the existing reference refusals', () => {
    const block = deleteAgentDescription();
    expect(block).toMatch(/live app install/);
    expect(block).toMatch(/extends it as its base/);
  });

  it('traces the live guard: the question filler runs before the minted-corpus one and never asks its switch', async () => {
    const { provideCoreNeeds } = await import('../../../../../composition/hooks.js');
    const { coreNeeds } = await import('../../../../core/needs.js');
    // Read from an emptied register that only the composition fills: the test setup filled it first, and a name
    // provided again keeps its place, so the live register would show the setup's order, not the composition's.
    const restore = coreNeeds.clearForTests();
    try {
      provideCoreNeeds();
      expect(coreNeeds.providers().beforeMemoryRemoved).toEqual(['platform', 'specs']);
    } finally {
      restore();
    }
    const src = readFileSync(new URL('../../../lib/questions/index.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('export const platformBeforeMemoryRemoved'));
    expect(fn.indexOf('memoryHoldsQuestions')).toBeGreaterThan(0);
    expect(src).not.toContain('isMintedSpecPermanenceEnforced');
  });
});
