// #5743 (cor:dmo:170:06): the setAiModelPrice descriptions state what the code checks. The 65-second minimum is measured against
// the server's clock when it checks the request, not at the write; the 5-second margin is a bounded tolerance; and the database
// refuses only a past-dated row (the Decided 60-second database floor is #5505's, not built). Description text only.
import { describe, expect, it } from 'vitest';
import { buildSchema, type GraphQLInputObjectType } from 'graphql';
import { typeDefs } from './typeDefs.js';

const schema = buildSchema(typeDefs.replace(/^#graphql\n/, ''));
const flat = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ');
const inputText = flat((schema.getType('SetAiModelPriceInput') as GraphQLInputObjectType).getFields().effectiveAt.description);
const mutationText = flat(schema.getMutationType()!.getFields().setAiModelPrice.description);

describe('#5743 setAiModelPrice describes the lead it actually checks', () => {
  it('the mutation no longer promises 65 seconds after the write', () => {
    expect(mutationText).not.toContain('takes effect at least 65 seconds after it is written');
    expect(mutationText).toContain('at least 65 seconds after the server\'s clock when it checks the request');
    expect(mutationText).toContain('up to 5 seconds');
  });
  it('the input states the validation-time minimum, the bounded margin and the past-only database check', () => {
    expect(inputText).not.toContain('so every server applies the row from that instant');
    expect(inputText).toContain('at least 65 seconds after the server\'s clock when it checks the request');
    expect(inputText).toContain('up to 5 seconds of combined delay before the write and clock difference with the database');
    expect(inputText).toContain('can take effect less than 60 seconds after it is written');
    expect(inputText).toContain('The database itself refuses only a row dated in the past');
  });
});
