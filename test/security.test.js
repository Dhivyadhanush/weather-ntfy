import test from 'node:test';
import assert from 'node:assert/strict';
import {
  apiTokenOk,
  authConfigError,
  basicAuthOk,
  sameOriginOk,
  securityHeaders,
} from '../src/security.js';

const USER = 'alice';
const PASS = 's3cret-password';
const TOKEN = 'token-0123456789abcdef';

function basic(user, pass) {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

test('authConfigError requires both dashboard credentials together', () => {
  assert.match(authConfigError(USER, ''), /DASHBOARD_PASS/);
  assert.match(authConfigError('', PASS), /DASHBOARD_USER/);
  assert.equal(authConfigError(USER, PASS), null);
  assert.equal(authConfigError('', ''), null);
  assert.equal(authConfigError(undefined, undefined), null);
});

test('basicAuthOk accepts the configured credentials', () => {
  assert.equal(basicAuthOk(basic(USER, PASS), USER, PASS), true);
});

test('basicAuthOk rejects wrong, missing, or malformed credentials', () => {
  assert.equal(basicAuthOk(basic(USER, 'wrong'), USER, PASS), false);
  assert.equal(basicAuthOk(basic('bob', PASS), USER, PASS), false);
  assert.equal(basicAuthOk(undefined, USER, PASS), false);
  assert.equal(basicAuthOk('', USER, PASS), false);
  assert.equal(basicAuthOk(`Bearer ${TOKEN}`, USER, PASS), false);
  assert.equal(basicAuthOk('Basic', USER, PASS), false);
  assert.equal(basicAuthOk(`Basic ${Buffer.from('no-colon').toString('base64')}`, USER, PASS), false);
  assert.equal(basicAuthOk(basic(USER, PASS), '', ''), false);
});

test('apiTokenOk accepts every supported header form', () => {
  assert.equal(apiTokenOk({ 'x-weather-token': TOKEN }, TOKEN), true);
  assert.equal(apiTokenOk({ 'x-api-key': TOKEN }, TOKEN), true);
  assert.equal(apiTokenOk({ authorization: `Bearer ${TOKEN}` }, TOKEN), true);
  assert.equal(apiTokenOk({ authorization: `bearer ${TOKEN}` }, TOKEN), true);
});

test('apiTokenOk rejects missing or incorrect tokens and an unset token', () => {
  assert.equal(apiTokenOk({}, TOKEN), false);
  assert.equal(apiTokenOk({ 'x-weather-token': 'nope' }, TOKEN), false);
  assert.equal(apiTokenOk({ 'x-api-key': `${TOKEN}x` }, TOKEN), false);
  assert.equal(apiTokenOk({ authorization: `Bearer ${TOKEN}x` }, TOKEN), false);
  assert.equal(apiTokenOk({ authorization: basic(USER, PASS) }, TOKEN), false);
  assert.equal(apiTokenOk({ 'x-weather-token': TOKEN }, ''), false);
});

test('sameOriginOk allows requests with no Fetch Metadata or Origin headers', () => {
  assert.equal(sameOriginOk({}), true);
  assert.equal(sameOriginOk({ host: 'weather.example:4321' }), true);
});

test('sameOriginOk allows same-origin and user-initiated requests', () => {
  assert.equal(sameOriginOk({ 'sec-fetch-site': 'same-origin' }), true);
  assert.equal(sameOriginOk({ 'sec-fetch-site': 'none' }), true);
  assert.equal(
    sameOriginOk({ origin: 'https://weather.example:4321', host: 'weather.example:4321' }),
    true,
  );
});

test('sameOriginOk rejects cross-site requests', () => {
  assert.equal(sameOriginOk({ 'sec-fetch-site': 'cross-site' }), false);
  assert.equal(sameOriginOk({ 'sec-fetch-site': 'same-site' }), false);
  assert.equal(
    sameOriginOk({ origin: 'https://evil.example', host: 'weather.example:4321' }),
    false,
  );
  assert.equal(sameOriginOk({ origin: 'null', host: 'weather.example:4321' }), false);
  assert.equal(sameOriginOk({ origin: 'not a url' }), false);
  assert.equal(sameOriginOk({ origin: 'https://weather.example' }), false);
  assert.equal(
    sameOriginOk({
      'sec-fetch-site': 'cross-site',
      origin: 'https://weather.example:4321',
      host: 'weather.example:4321',
    }),
    false,
  );
});

test('securityHeaders block framing and restrict resource loading to self', () => {
  assert.equal(
    securityHeaders['Content-Security-Policy'],
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  );
  assert.equal(securityHeaders['X-Frame-Options'], 'DENY');
  assert.equal(securityHeaders['Referrer-Policy'], 'no-referrer');
  assert.ok(Object.isFrozen(securityHeaders));
});

test('security CSP permits inline styles but never inline or eval scripts', () => {
  const csp = securityHeaders['Content-Security-Policy'];
  const directives = csp.split(';').map((part) => part.trim());
  assert.ok(directives.includes("style-src 'self' 'unsafe-inline'"));
  assert.ok(directives.includes("script-src 'self'"));
  assert.ok(!directives.some((part) => /^script-src\b.*(unsafe-inline|unsafe-eval)/.test(part)));
  assert.ok(directives.includes("frame-ancestors 'none'"));
  assert.ok(directives.includes("base-uri 'none'"));
  assert.ok(directives.includes("form-action 'self'"));
});
