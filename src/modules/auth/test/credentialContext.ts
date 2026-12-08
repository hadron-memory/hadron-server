/**
 * Test helper: the context a request's CREDENTIAL resolves to, for a request that names no session.
 *
 * `resolveAuthContext` (the credential step, then the session binding) moved up to `platform` with the binding
 * (#6153, `platform/lib/requestSessionBinding.ts`), and a test of `auth` may not import `platform`. For a request
 * with no `X-Hadron-Session` header the binding step did one thing, which this keeps: it published the validated
 * user for the request's writes (#2176). So these answer exactly what `resolveAuthContext` and
 * `resolveAuthContextWithStatus` answered for such a request. A test that sends the header belongs in `platform`.
 */
import type { Request } from 'express';
import type { PrismaClient } from '../../../generated/prisma/index.js';
import { publishUser } from '../../../shared/lib/requestActor.js';
import { resolveCredentialContextWithStatus, type AuthContext, type CredentialStatus } from '../middleware/auth.js';

export async function credentialContextWithStatusOf(
  req: Request,
  db: PrismaClient,
): Promise<{ auth: AuthContext; credentialStatus: CredentialStatus }> {
  const result = await resolveCredentialContextWithStatus(req, db);
  publishUser(result.auth.userId ?? null);
  return result;
}

export async function credentialContextOf(req: Request, db: PrismaClient): Promise<AuthContext> {
  return (await credentialContextWithStatusOf(req, db)).auth;
}
