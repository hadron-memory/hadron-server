/** #5525: the entity-returning install doors gain payload successors without changing their legacy return types. */
import { describe, expect, it } from 'vitest';
import { buildSchema, getNamedType, isNonNullType } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

describe('#5525 install report GraphQL contract', () => {
  it.each([
    ['createAppWithGrantReport', 'CreateAppWithGrantReportPayload', 'app', 'App'],
    ['addAgentToAppWithGrantReport', 'AddAgentToAppWithGrantReportPayload', 'app', 'App'],
    ['publishAgentImportWithGrantReport', 'PublishAgentImportWithGrantReportPayload', 'agentImport', 'AgentImport'],
    ['createAgentOrgGrantWithGrantReport', 'CreateAgentOrgGrantWithGrantReportPayload', 'agentOrgGrant', 'AgentOrgGrant'],
    ['cloneAgentWithGrantReport', 'CloneAgentWithGrantReportPayload', 'agent', 'Agent'],
  ])('%s returns its entity and install report', (field, payloadName, entity, entityType) => {
    const schema = buildSchema(typeDefs);
    const mutation = schema.getMutationType()!.getFields()[field];
    expect(mutation).toBeDefined();
    expect(isNonNullType(mutation!.type)).toBe(true);
    const payload: any = getNamedType(mutation!.type);
    expect(payload.name).toBe(payloadName);
    expect(String(payload.getFields()[entity].type)).toBe(`${entityType}!`);
    expect(String(payload.getFields().grantRequests.type)).toBe('InstallGrantRequestsReport!');
  });
  it('every written and skipped entry identifies its App', () => {
    const schema = buildSchema(typeDefs);
    for (const name of ['InstallGrantWritten', 'InstallGrantSkipped']) {
      const type: any = schema.getType(name);
      expect(String(type.getFields().appId?.type)).toBe('ID!');
    }
  });
  it.each([
    ['createApp', 'createAppWithGrantReport'],
    ['addAgentToApp', 'addAgentToAppWithGrantReport'],
    ['publishAgentImport', 'publishAgentImportWithGrantReport'],
    ['createAgentOrgGrant', 'createAgentOrgGrantWithGrantReport'],
    ['cloneAgent', 'cloneAgentWithGrantReport'],
  ])('%s and %s accept identical arguments', (legacy, successor) => {
    const fields = buildSchema(typeDefs).getMutationType()!.getFields();
    const args = (name: string) => fields[name]!.args.map((a) => [a.name, String(a.type), a.defaultValue]);
    expect(args(successor)).toEqual(args(legacy));
  });
});
