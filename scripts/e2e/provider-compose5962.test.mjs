// #5962: the disposable stack must have usable synthetic providers without
// credentials, while letting an operator override every value through E2E_*.
// This Node-only CI lane has neither Docker nor installed packages. Parse the
// simple app.environment mapping and check Compose's ${VAR:-default} form;
// it does not claim to replace a real `docker compose config` or stack walk.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const composePath = new URL('./compose.yaml', import.meta.url);
const expected = [
  ['MICROSOFT_CLIENT_ID', 'E2E_MICROSOFT_CLIENT_ID', 'e2e-microsoft'],
  ['GMAIL_CLIENT_ID', 'E2E_GMAIL_CLIENT_ID', 'e2e-gmail'],
  ['GOOGLE_CAL_CLIENT_ID', 'E2E_GOOGLE_CAL_CLIENT_ID', 'e2e-google-cal'],
  ['GOOGLE_DRIVE_CLIENT_ID', 'E2E_GOOGLE_DRIVE_CLIENT_ID', 'e2e-google-drive'],
  ['MS_EXCHANGE_TOOL_URL', 'E2E_MS_EXCHANGE_TOOL_URL', 'http://provider-mock:8080/ms-exchange'],
  ['GMAIL_TOOL_URL', 'E2E_GMAIL_TOOL_URL', 'http://provider-mock:8080/gmail'],
  ['GOOGLE_CAL_TOOL_URL', 'E2E_GOOGLE_CAL_TOOL_URL', 'http://provider-mock:8080/google-cal'],
  ['GOOGLE_DRIVE_TOOL_URL', 'E2E_GOOGLE_DRIVE_TOOL_URL', 'http://provider-mock:8080/google-drive'],
];

// Read only the app service's environment, not a same-named decoy in another
// service or a comment. Reject duplicates rather than guessing which wins.
function appEnvironment(source) {
  const lines = source.split(/\r?\n/);
  let inApp = false, inEnvironment = false, foundApp = false, foundEnvironment = false;
  const values = new Map();
  for (const line of lines) {
    if (/^  [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(line)) {
      inApp = /^  app:\s*(?:#.*)?$/.test(line);
      if (inApp) { assert.equal(foundApp, false, 'duplicate app service'); foundApp = true; }
      inEnvironment = false;
    } else if (inApp && /^    [A-Za-z0-9_-]+:\s*(?:#.*)?$/.test(line)) {
      inEnvironment = /^    environment:\s*(?:#.*)?$/.test(line);
      if (inEnvironment) { assert.equal(foundEnvironment, false, 'duplicate app environment'); foundEnvironment = true; }
    } else if (inEnvironment) {
      const entry = /^      ([A-Z][A-Z0-9_]*):\s*(.*?)\s*$/.exec(line);
      if (!entry) continue;
      assert.equal(values.has(entry[1]), false, `duplicate app environment key ${entry[1]}`);
      values.set(entry[1], entry[2]);
    }
  }
  assert.ok(foundApp && foundEnvironment, 'app.environment is missing or not a mapping');
  return values;
}

// Only the explicitly checked Compose operator is accepted: `:-` selects the
// fallback when unset OR empty; a nonempty E2E_* value selects the override.
function interpolate(expression, env) {
  const m = /^\$\{([A-Z][A-Z0-9_]*):-(.*)\}$/.exec(expression ?? '');
  assert.ok(m, `expected a Compose \${VAR:-default} expression, got ${expression}`);
  return { variable: m[1], value: env[m[1]] || m[2] };
}

for (const [key, variable, fallback] of expected) {
  test(`${key}: synthetic default and E2E override`, () => {
    const env = appEnvironment(readFileSync(composePath, 'utf8'));
    const expression = env.get(key);
    const unset = interpolate(expression, {});
    assert.equal(unset.variable, variable, `${key} override name`);
    assert.equal(unset.value, fallback, `${key} default`);
    assert.equal(interpolate(expression, { [variable]: '' }).value, fallback, `${key} empty override`);
    const override = `synthetic-override-${key}`;
    assert.equal(interpolate(expression, { [variable]: override }).value, override, `${key} nonempty override`);
  });
}
