import { GraphQLError } from 'graphql';

/** #5734: a host key with the required scopes must register before delivering. */
export const hostNotRegistered = () => new GraphQLError('Host is not registered. Register the host before delivering.', {
  extensions: { code: 'HOST_NOT_REGISTERED' },
});
