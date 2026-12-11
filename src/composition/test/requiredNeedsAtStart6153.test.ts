/**
 * #6153 (decision D2): a required slot of a module's register that nothing fills refuses the server's start,
 * naming the slot, and a server whose required slots are all filled starts.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { createServer } from '../server.js';
import { db } from '../../shared/integrations/db/client.js';
import { cleanDb } from '../../shared/test/helpers.js';
import { defineNeeds, NeedsUnfilledError } from '../../shared/lib/needs.js';

describe('a required slot at the start', () => {
  // #3066: the app refuses to start over rows an earlier test file left in this worker's database.
  beforeEach(async () => { await cleanDb(db); });

  it('refuses the start while it is empty, naming the slot, and lets the server start once it is filled', async () => {
    // The registers a server has declare no required slot, so the start is not refused before this one exists.
    const needs = defineNeeds<{ keyFor: (id: string) => string }>('t-start', { keyFor: { required: true } });
    let refusal: unknown;
    try { await createServer(); } catch (e) { refusal = e; }
    expect(refusal).toBeInstanceOf(NeedsUnfilledError);
    expect((refusal as NeedsUnfilledError).slots).toEqual(['t-start.keyFor']);
    expect((refusal as Error).message).toContain('t-start.keyFor');

    needs.provide('keyFor', 'upper', (id) => `k-${id}`);
    await expect(createServer()).resolves.toBeTypeOf('function');
  });
});
