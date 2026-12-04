/**
 * #5097 (hrn:node:hadronmemory.com:specs:cor:api:010:01, Decided: "Refuse"): the ONE GraphQL chokepoint for a
 * principal whose only platform role is BILLING. Every operation it sends (query, mutation or subscription) must
 * select only the fields in `BILLING_ONLY_FIELDS` at its root (the two ledger writes, `grantCredits` and `adjustCredits`;
 * the three owner-limit calls, #5114; and `__typename`); anything else is
 * refused whole, before any resolver runs, with the ordinary authorization answer (`Forbidden`, FORBIDDEN, HTTP 200 as
 * a resolver's refusal). A per-resolver check would miss every role-less door (`createUserApiKey`, `acceptInvitation`,
 * `me`, ...) and drift as doors are added; an allow-list here cannot.
 *
 * The root selection is walked with the impersonation plugin's fail-closed walker: fragments and inline fragments are
 * expanded, aliases do not hide the field's name, and an unresolvable selection set is refused.
 */
import { GraphQLError } from 'graphql';
import type { OperationDefinitionNode } from 'graphql';
import type { ApolloServerPlugin } from '@apollo/server';
import { AUTHORIZATION_DENIED_CODE } from '../../../auth/lib/auth/authorizationDenied.js';
import { BILLING_ONLY_FIELDS, isBillingOnlyPrincipal } from '../../../auth/lib/auth/billingRole.js';
import { fragmentMap, topLevelFieldNames } from '../../../auth/api/graphql/impersonationReadOnlyPlugin.js';

export const billingOnlyPlugin: ApolloServerPlugin<{ userId?: string; roles?: string[] }> = {
  async requestDidStart() {
    return {
      async didResolveOperation({ operation, document, contextValue }) {
        if (!isBillingOnlyPrincipal(contextValue)) return;
        const op = operation as OperationDefinitionNode | undefined;
        const fields = op ? topLevelFieldNames(op.selectionSet, fragmentMap(document)) : null;
        // null: the root selection cannot be enumerated, so it cannot be proven to hold only the ledger writes.
        if (fields === null || fields.some((f) => !BILLING_ONLY_FIELDS.has(f))) {
          throw new GraphQLError('Forbidden', { extensions: { code: AUTHORIZATION_DENIED_CODE, http: { status: 200 } } });
        }
      },
    };
  },
};
