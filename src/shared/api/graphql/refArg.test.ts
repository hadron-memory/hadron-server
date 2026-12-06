/**
 * #6153 (slice T of the `auth` pilot): `refArgResolvers` takes the list of errors that count as "this ref names
 * nothing" from the module that builds its resolvers. These pins hold that the list, and nothing else, decides: an
 * error it names becomes the typed NOT_FOUND, and a not-found error it does not name is passed on as it came.
 */
import { GraphQLError } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { AgentNotFoundError, AmbiguousUserRefError, UserNotFoundError } from '../../lib/entityRef/errors.js';
import { refArgResolvers } from './refArg.js';

const db = {} as PrismaClient;
const throwing = (error: Error) => async (): Promise<{ id: string }> => { throw error; };
const caught = (p: Promise<unknown>) => p.then(() => { throw new Error('resolved'); }, (e: unknown) => e);

describe('refArgResolvers: the given list decides what is a miss', () => {
  const { resolveRefArg, resolveRequiredRefArg } = refArgResolvers((e) => e instanceof UserNotFoundError);
  const forms: Array<[string, (resolve: () => Promise<{ id: string }>) => Promise<string>]> = [
    ['resolveRefArg', (resolve) => resolveRefArg(db, resolve, { ref: 'ghost', label: 'user' })],
    ['resolveRequiredRefArg', (resolve) => resolveRequiredRefArg(db, resolve, { ref: 'ghost', label: 'user' })],
  ];

  for (const [name, call] of forms) {
    it(`${name}: an error the list names is the typed NOT_FOUND, naming the argument and never the value`, async () => {
      const error = await caught(call(throwing(new UserNotFoundError('ghost'))));
      expect(error).toBeInstanceOf(GraphQLError);
      expect((error as GraphQLError).message).toBe('No match for userRef.');
      expect((error as GraphQLError).extensions.code).toBe('NOT_FOUND');
    });

    it(`${name}: a not-found error the list does not name is passed on as it came`, async () => {
      const original = new AgentNotFoundError('ghost');
      expect(await caught(call(throwing(original)))).toBe(original);
    });

    it(`${name}: an ambiguous user ref the list does not name is BAD_USER_INPUT, and never quotes the value`, async () => {
      const error = await caught(call(throwing(new AmbiguousUserRefError('Ghost@x.example'))));
      expect((error as GraphQLError).extensions.code).toBe('BAD_USER_INPUT');
      expect((error as GraphQLError).message).not.toContain('Ghost@x.example');
    });

    it(`${name}: any other error is passed on as it came`, async () => {
      const original = new Error('connection terminated unexpectedly');
      expect(await caught(call(throwing(original)))).toBe(original);
    });
  }
});

describe('refArgResolvers: the list is asked first', () => {
  // No module's list names the ambiguity error. If one did, the list would decide, as it does for every other
  // error: the catch asks it before it looks for an ambiguity. This pins that order as it is on `main`.
  const { resolveRefArg, resolveRequiredRefArg } = refArgResolvers(
    (e) => e instanceof UserNotFoundError || e instanceof AmbiguousUserRefError,
  );
  const ambiguous = throwing(new AmbiguousUserRefError('Ghost@x.example'));

  it('resolveRefArg: an ambiguity the list names is the typed NOT_FOUND', async () => {
    const error = await caught(resolveRefArg(db, ambiguous, { ref: 'Ghost@x.example', label: 'user' }));
    expect((error as GraphQLError).extensions.code).toBe('NOT_FOUND');
    expect((error as GraphQLError).message).toBe('No match for userRef.');
  });

  it('resolveRequiredRefArg: an ambiguity the list names is the typed NOT_FOUND', async () => {
    const error = await caught(resolveRequiredRefArg(db, ambiguous, { ref: 'Ghost@x.example', label: 'user' }));
    expect((error as GraphQLError).extensions.code).toBe('NOT_FOUND');
    expect((error as GraphQLError).message).toBe('No match for userRef.');
  });
});
