import { describe, expect, it } from 'vitest';
import type { AuthContext } from '../../middleware/auth.js';
import { projectAuthContext } from './principalProjection.js';

describe('projectAuthContext', () => {
  it('carries credential, session and run markers without retaining a DB, loader or unknown future field', () => {
    const source = {
      userId: 'owner', appId: 'app', apiKeyId: 'key', clientId: 'run:one',
      sessionId: 'session', sessionBindingRefused: true,
      requestSession: { sessionId: 'request', refused: true }, oauthScopes: ['mcp'],
      portalHumanUserId: 'owner', db: { pool: true }, loader: {}, unknownPrivilege: true,
    } as AuthContext & { db: object; loader: object; unknownPrivilege: boolean };
    const projected = projectAuthContext(source);
    expect(projected).toMatchObject({
      userId: 'owner', appId: 'app', apiKeyId: 'key', clientId: 'run:one',
      sessionId: 'session', sessionBindingRefused: true,
      requestSession: { sessionId: 'request', refused: true }, oauthScopes: ['mcp'], portalHumanUserId: 'owner',
    });
    expect(projected).not.toHaveProperty('db');
    expect(projected).not.toHaveProperty('loader');
    expect(projected).not.toHaveProperty('unknownPrivilege');
  });
});
