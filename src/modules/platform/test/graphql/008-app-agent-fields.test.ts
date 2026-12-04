/**
 * GraphQL field-removal regression for 008-agent-installation T034.
 *
 * The pre-008 surface had:
 *   - App.agentSubscriptions: [AppAgentSub!]!  (synthetic AppAgent join)
 *   - type AppAgentSub
 *   - enum AppAgentRole
 *
 * 008 removes them. The legacy App.agents (plural) is kept as @deprecated
 * for portal soft-landing — verify it still parses but is flagged.
 *
 * Approach: build the schema from the SDL via `buildSchema`, then `parse +
 * validate` representative queries. Validation errors at this level are
 * exactly the "Cannot query field" / "Unknown type" responses real clients
 * see at the HTTP layer.
 */

import { describe, it, expect } from 'vitest';
import { buildSchema, parse, validate } from 'graphql';
import { typeDefs } from '../../../../composition/api/graphql/schema/typeDefs.js';

const schema = buildSchema(typeDefs);

function validationErrorMessages(query: string): string[] {
  const errors = validate(schema, parse(query));
  return errors.map((e) => e.message);
}

describe('008-agent-installation — GraphQL field-removal regression (T041)', () => {
  // Removed: "App.appAgents does not exist" — spec 023 reintroduced
  // App.appAgents as the N:M join. The removal this test documented has
  // been intentionally reversed.

  it('App.agentSubscriptions does not exist on the App type', () => {
    const errors = validationErrorMessages(`
      query { app(ref: "x") { id agentSubscriptions { agentId } } }
    `);
    expect(errors.some((m) => m.includes('Cannot query field "agentSubscriptions"'))).toBe(true);
  });

  it('AppAgentSub type does not exist', () => {
    const errors = validationErrorMessages(`
      query { app(ref: "x") { id ... on AppAgentSub { agentId } } }
    `);
    expect(
      errors.some(
        (m) =>
          m.includes('Unknown type "AppAgentSub"') ||
          m.includes('Cannot query field') ||
          m.includes('does not exist'),
      ),
    ).toBe(true);
  });

  it('AppAgentRole enum does not exist (the legacy mutation arg type is gone)', () => {
    const errors = validationErrorMessages(`
      mutation { addAgentToApp(appId: "a", agentId: "g", role: DEVELOP) { id } }
    `);
    // The mutation no longer accepts a `role` arg; either the unknown arg
    // or the unknown enum value would fire.
    expect(
      errors.some(
        (m) =>
          m.includes('role') || m.includes('AppAgentRole') || m.includes('Unknown'),
      ),
    ).toBe(true);
  });

  it('App.agent (singular) is the canonical replacement', () => {
    const errors = validationErrorMessages(`
      query { app(ref: "x") { id agent { id name } } }
    `);
    expect(errors).toEqual([]);
  });

  it('App.agents (plural) still parses and returns the full installed-Agent set', () => {
    // Pre-023: App.agents was @deprecated soft-deprecated single-element
    // synthesis. Post-023: it's the canonical convenience field returning
    // the full multi-Agent install set (per spec 023 US1 typedef). No
    // longer @deprecated; presence + parsability is what we assert here.
    const errors = validationErrorMessages(`
      query { app(ref: "x") { id agents { id } } }
    `);
    expect(errors).toEqual([]);
    const appType = schema.getType('App');
    const fields = (appType as unknown as {
      getFields: () => Record<string, { deprecationReason?: string | null }>;
    }).getFields();
    const agentsField = fields.agents;
    expect(agentsField).toBeDefined();
    // Pin the post-023 contract: the @deprecated annotation that pre-023
    // carried (deprecationReason matched /App\.agent/) is gone. Without
    // this assertion a stray @deprecated decoration would silently pass.
    expect(agentsField.deprecationReason).toBeFalsy();
  });

  it('App.members and App.memberCount are part of the new surface', () => {
    const errors = validationErrorMessages(`
      query { app(ref: "x") { id members { userId role } memberCount } }
    `);
    expect(errors).toEqual([]);
  });

  it('Agent.memoryProvisioning and Agent.installationPolicy are part of the new surface', () => {
    // No top-level agent(id) query exists; reach Agent through Organization.
    const errors = validationErrorMessages(`
      query {
        organization(ref: "o") {
          id
          agents {
            id
            memoryProvisioning { appMemory }
            installationPolicy { maxMembers memberRoles }
          }
        }
      }
    `);
    expect(errors).toEqual([]);
  });

  it('Memory.app and Memory.appId are part of the new surface', () => {
    const errors = validationErrorMessages(`
      query { memory(ref: "m") { id appId app { id urn } } }
    `);
    expect(errors).toEqual([]);
  });
});
