// Disposable E2E capability-tool stand-in. No database or Hadron API access.
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const providers = new Set(['gmail', 'google-cal', 'google-drive', 'ms-exchange']);

export function createProviderMock() {
  const codes = new Map();
  const connections = new Map();
  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  return http.createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 16384) return json(res, 413, { error: 'too large' });
      }
      const input = body ? JSON.parse(body) : {};
      const path = new URL(req.url, 'http://mock').pathname.split('/').filter(Boolean);
      if (req.method === 'POST' && path.join('/') === '__test/issue') {
        if (!providers.has(input.provider)) return json(res, 400, { error: 'unknown provider' });
        const code = `mock-code-${randomUUID()}`;
        codes.set(code, { provider: input.provider, fail: input.fail === true });
        return json(res, 200, { code });
      }
      const [provider, resource, id, action] = path;
      if (!providers.has(provider)) return json(res, 404, { error: 'unknown provider' });
      if (req.method === 'POST' && resource === 'connections' && path.length === 2) {
        const issued = codes.get(input.code);
        if (!issued || issued.provider !== provider || issued.fail) return json(res, 400, { error: 'invalid code' });
        codes.delete(input.code);
        const identity = { id: `mock-${randomUUID()}`, provider, mailboxEmail: `${provider}@e2e.test`, displayName: 'E2E mock', status: 'active' };
        connections.set(identity.id, provider);
        return json(res, 200, identity);
      }
      if (resource === 'connections' && connections.get(id) === provider) {
        if (req.method === 'POST' && action === 'subscriptions' && path.length === 4) return json(res, 200, { id: `mock-sub-${randomUUID()}` });
        if (req.method === 'DELETE' && path.length === 3) { connections.delete(id); res.writeHead(204); return res.end(); }
      }
      return json(res, 404, { error: 'not found' });
    } catch {
      return json(res, 400, { error: 'invalid request' });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createProviderMock().listen(8080, '0.0.0.0');
}
