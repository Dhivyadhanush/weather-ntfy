import crypto from 'node:crypto';

/**
 * Response hardening shared by the JSON and static-file paths.
 * X-Content-Type-Options is set once for every response in the server request
 * handler, so it is intentionally not repeated here.
 */
export const securityHeaders = Object.freeze({
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
});

/** Compares two strings in constant time. Lengths are compared first, as required by timingSafeEqual. */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

/**
 * Basic auth is all-or-nothing: setting only one credential would otherwise
 * silently disable the check. Returns a human-readable error, or null when valid.
 */
export function authConfigError(user, pass) {
  const hasUser = typeof user === 'string' && user !== '';
  const hasPass = typeof pass === 'string' && pass !== '';
  if (hasUser === hasPass) return null;
  return hasUser
    ? 'DASHBOARD_PASS is empty but DASHBOARD_USER is set. Set both credentials or neither.'
    : 'DASHBOARD_USER is empty but DASHBOARD_PASS is set. Set both credentials or neither.';
}

/** Validates a Basic Authorization header against the configured credentials. */
export function basicAuthOk(header, user, pass) {
  if (typeof user !== 'string' || !user) return false;
  if (typeof pass !== 'string' || !pass) return false;
  if (typeof header !== 'string') return false;

  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!match) return false;

  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;

  const userOk = safeEqual(decoded.slice(0, separator), user);
  const passOk = safeEqual(decoded.slice(separator + 1), pass);
  return userOk && passOk;
}

/**
 * Accepts the API token from X-Weather-Token, X-API-Key, or a Bearer token.
 * Disabled (always false) when no token is configured.
 */
export function apiTokenOk(headers, expected) {
  if (typeof expected !== 'string' || !expected) return false;
  if (!headers || typeof headers !== 'object') return false;

  const direct = headers['x-weather-token'];
  const apiKey = headers['x-api-key'];

  let bearer = '';
  if (typeof headers.authorization === 'string') {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(headers.authorization);
    if (match) bearer = match[1];
  }

  const directOk = typeof direct === 'string' && safeEqual(direct, expected);
  const apiKeyOk = typeof apiKey === 'string' && safeEqual(apiKey, expected);
  const bearerOk = bearer !== '' && safeEqual(bearer, expected);
  return directOk || apiKeyOk || bearerOk;
}

/**
 * CSRF guard based on Fetch Metadata and Origin. Scripts and older clients that
 * send neither header are allowed; browsers report cross-site writes.
 */
export function sameOriginOk(headers) {
  if (!headers || typeof headers !== 'object') return true;

  const site = headers['sec-fetch-site'];
  if (typeof site === 'string' && site !== '') {
    const normalized = site.trim().toLowerCase();
    if (normalized !== 'same-origin' && normalized !== 'none') return false;
  }

  const origin = headers.origin;
  if (typeof origin === 'string' && origin !== '') {
    const host = headers.host;
    if (typeof host !== 'string' || host === '') return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  return true;
}
