import { GraphQLError } from 'graphql';

/** #5734: a host key with the required scopes must register before delivering. */
export const hostNotRegistered = () => new GraphQLError('Host has no live registration. Register the host and retry.', {
  extensions: { code: 'HOST_NOT_REGISTERED' },
});
