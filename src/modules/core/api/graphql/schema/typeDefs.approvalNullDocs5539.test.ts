import { describe, expect, it } from 'vitest';
import { buildSchema, isObjectType } from 'graphql';
import { typeDefs } from '../../../../../composition/api/graphql/schema/typeDefs.js';

/**
 * #5539 — every approval field that an encrypted memory withholds says so, with the trigger the code uses:
 * `NodeApproval` on the node's memory, `NodeRevision` on the revision's capture memory
 * (`decryptReadableRevisions`), `RevisionApproval` on either (`revisionApprovalOf`).
 */
const schema = buildSchema(typeDefs as unknown as string, { assumeValid: true });
const CITES = '(hrn:node:hadronmemory.com:specs:cor:dmo:120:00, hrn:node:hadronmemory.com:specs:cor:dmo:120:10)';

function doc(type: string, field: string): string {
  const t = schema.getType(type);
  if (!isObjectType(t)) throw new Error(`${type} is not an object type`);
  return (t.getFields()[field]!.description ?? '').replace(/\s+/g, ' ');
}

describe('#5539 approval fields document the encrypted-memory null', () => {
  it('NodeApproval.approvedByInfo: null when the node is in an encrypted memory', () => {
    expect(doc('NodeApproval', 'approvedByInfo')).toContain(
      `null when the node is in an encrypted memory, where the approval record is not returned ${CITES}.`,
    );
  });

  it.each(['approvedBy', 'approvedByUser', 'approvedByInfo', 'approvedAt', 'approvalHash'])(
    'NodeRevision.%s: null when the revision was captured in an encrypted memory',
    (field) => {
      expect(doc('NodeRevision', field)).toContain(
        `null when the revision was captured in an encrypted memory, where the approval record is not returned ${CITES}.`,
      );
      expect(doc('NodeRevision', field)).not.toContain('node is in an encrypted memory');
    },
  );

  it.each(['approvedBy', 'approvedByInfo', 'approvedAt'])(
    'RevisionApproval.%s: also withheld when the node is now in an encrypted memory',
    (field) => {
      expect(doc('RevisionApproval', field)).toContain(
        'Null unless state is APPROVED; state is NOT_APPLICABLE, and the approval record is not returned, ' +
          `when the revision was captured in, or the node is now in, an encrypted memory ${CITES}.`,
      );
    },
  );
});
