/**
 * #6153: the test setup fills `core`'s slot `ownedNodeFamilies` as the composition does
 * (`src/composition/test/registerHooks.ts`).
 *
 * This file loads nothing of the composition, so what it reads is what the setup provided: a test file that never
 * imports the server's resolver map moves, merges and deletes its nodes through these families. With no family here
 * such a test would write a compiled boot prompt or delete a question and still pass.
 *
 * The setup loads the families before the first test of a file and not when it is imported (two test files replace
 * `platform/lib/bootPrompt.js` with `vi.mock`, which a module the setup imports would escape). So a read while a
 * file is still being collected has no answer yet, and it is refused, never answered with no family.
 */
import { describe, expect, it } from 'vitest';
import { coreNeeds } from '../../modules/core/needs.js';
import { assertGenericNodeWriteAllowed, assertGenericSeqWriteAllowed, assertNoKeptRecords } from '../../modules/core/lib/ownedNodeFamilies.js';

/** What a read of the slot does while this file is collected, before the setup has loaded the families. */
const atCollection = ((): unknown => {
  try { return coreNeeds.use('ownedNodeFamilies')(); } catch (e) { return e; }
})();

describe("the test setup fills core's slot for the node families", () => {
  it("under the composition's name, with platform's own list", async () => {
    const { platformNodeFamilies } = await import('../../modules/platform/lib/ownedNodeFamilies.js');
    expect(coreNeeds.providers().ownedNodeFamilies).toEqual(['platform']);
    expect(coreNeeds.use('ownedNodeFamilies')()).toBe(platformNodeFamilies);
    expect(platformNodeFamilies.map((family) => family.name)).toEqual(['prompt.boot', 'question', 'message', 'chat.root']);
  });

  it('so a door in a test that never loads the composition refuses a compiled boot prompt, a question and a message\'s seq', () => {
    expect(() => assertGenericNodeWriteAllowed({ role: 'prompt.boot.compiled' }, {}, 'update')).toThrow(/BOOT_PROMPT_COMPILED_WRITE/);
    expect(() => assertNoKeptRecords([{ role: 'question', loc: 'questions:AB' }], 'delete')).toThrow(/Deleting this node is refused/);
    expect(() => assertGenericSeqWriteAllowed({ nodeType: 'chat-message', seq: 1 }, undefined, 2, 'update')).toThrow(/SEQ_PROTECTED/);
  });

  it('a read while the file is collected is refused, never answered with no family', () => {
    expect(atCollection).toBeInstanceOf(Error);
    expect((atCollection as Error).message).toContain('before the test setup loaded the families');
  });
});
