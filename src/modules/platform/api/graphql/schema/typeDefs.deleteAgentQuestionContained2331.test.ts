/**
 * #2331 — deleteAgent's description must name the QUESTION_CONTAINED refusal.
 * The resolver runs the non-optional question containment check before removal.
 * Pins the structural facts; wording stays free.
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

  it('states unconditional question protection', () => {
    const block = deleteAgentDescription();
    expect(block).toContain('question protection always applies');
  });

  it('keeps the existing reference refusals', () => {
    const block = deleteAgentDescription();
    expect(block).toMatch(/live app install/);
    expect(block).toMatch(/extends it as its base/);
  });

  it('traces the unconditional question guard', () => {
    const src = readFileSync(new URL('../../../lib/questions/memoryContainment.ts', import.meta.url), 'utf8');
    const fn = src.slice(src.indexOf('export async function assertNoQuestionMemoryRemoval'));
    expect(fn).toContain('memoryHoldsQuestions(tx, memoryId)');
    expect(fn).toContain('throw questionContainedError');
  });
});
