import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { Store } from './src/store.js';
import { Monitor } from './src/monitor.js';
import { normalizeConfig } from './src/config.js';
import {
  apiTokenOk,
  authConfigError,
  basicAuthOk,
  sameOriginOk,
  securityHeaders,
} from './src/security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 4321;
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DASHBOARD_USER = process.env.DASHBOARD_USER || '';
const DASHBOARD_PASS = process.env.DASHBOARD_PASS || '';
const WEATHER_API_TOKEN = process.env.WEATHER_API_TOKEN || '';
const AUTH_ENABLED = Boolean(DASHBOARD_USER && DASHBOARD_PASS);

const authError = authConfigError(DASHBOARD_USER, DASHBOARD_PASS);
if (authError) {
  console.error(`Configuration error: ${authError}`);
  process.exit(1);
}

const store = new Store(DATA_DIR);
await store.init();
const monitor = new Monitor(store);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    ...securityHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1_000_000) throw new Error('Request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('Invalid JSON body');
  }
}

function snapshot() {
  return {
    ok: true,
    config: publicConfig(),
    state: { ...store.state, ...monitor.status, nextCheck: monitor.status.nextCheck },
    logs: store.logs.slice(0, 60),
    meta: {
      serverTime: new Date().toISOString(),
      version: '1.0.0',
      source: 'Open-Meteo (no API key)',
      cooldownDefault: 24,
      authEnabled: AUTH_ENABLED,
      locationApiEnabled: Boolean(WEATHER_API_TOKEN),
    },
  };
}

/** Never sends the ntfy token back to the browser. */
function publicConfig() {
  const config = structuredClone(store.config);
  const tokenSet = Boolean(config.ntfy.token);
  config.ntfy.token = '';
  config.ntfy.tokenSet = tokenSet;
  return config;
}

const geocodeCache = new Map();
const GEOCODE_TTL_MS = 6 * 3_600_000;

function cacheGeocode(key, results) {
  if (geocodeCache.size > 100) {
    geocodeCache.delete(geocodeCache.keys().next().value);
  }
  geocodeCache.set(key, { at: Date.now(), results });
}

async function geocodeOpenMeteo(query) {
  const params = new URLSearchParams({ name: query, count: '8', language: 'en', format: 'json' });
  const res = await fetch(`https://geocoding-api.open-meteo.com/v1/search?${params}`, {
    signal: AbortSignal.timeout(8_000),
    headers: { 'User-Agent': 'weather-ntfy/1.0' },
  });
  if (!res.ok) throw new Error(`Geocoding responded ${res.status}`);
  const data = await res.json();
  return (data.results ?? []).map((r) => ({
    name: [r.name, r.admin1, r.country].filter(Boolean).join(', '),
    shortName: r.name,
    admin1: r.admin1 ?? '',
    country: r.country ?? '',
    latitude: r.latitude,
    longitude: r.longitude,
    timezone: r.timezone ?? 'auto',
    population: r.population ?? 0,
  }));
}

/** OpenStreetMap fallback for localities Open-Meteo does not index. */
async function geocodeNominatim(query) {
  const params = new URLSearchParams({
    q: query,
    format: 'jsonv2',
    limit: '8',
    addressdetails: '1',
  });
  const res = await fetch(`https://nominatim.openstreetmap.org/search?${params}`, {
    signal: AbortSignal.timeout(8_000),
    headers: {
      'User-Agent': 'weather-ntfy/1.0 (+https://github.com/Dhivyadhanush/weather-ntfy)',
      Accept: 'application/json',
    },
  });
  if (!res.ok) throw new Error(`Nominatim responded ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];

  return data
    .map((r) => {
      const address = r.address ?? {};
      const locality = r.name || String(r.display_name ?? query).split(',')[0].trim();
      const city = address.city || address.town || address.village || address.suburb || '';
      const parts = [locality, city, address.state, address.country].filter(Boolean);
      return {
        name: [...new Set(parts)].join(', '),
        shortName: locality,
        admin1: address.state ?? '',
        country: address.country ?? '',
        latitude: Number(r.lat),
        longitude: Number(r.lon),
        timezone: 'auto',
        population: 0,
      };
    })
    .filter((r) => Number.isFinite(r.latitude) && Number.isFinite(r.longitude));
}

async function geocode(query) {
  const key = query.trim().toLowerCase();
  const cached = geocodeCache.get(key);
  if (cached && Date.now() - cached.at < GEOCODE_TTL_MS) return cached.results;

  let lastError;
  let openMeteoOk = false;
  let results = [];

  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      results = await geocodeOpenMeteo(query);
      openMeteoOk = true;
      if (results.length) break;
    } catch (err) {
      lastError = err;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }

  if (!results.length) {
    try {
      results = await geocodeNominatim(query);
    } catch (err) {
      if (!openMeteoOk) lastError = lastError ?? err;
    }
  }

  if (results.length) {
    cacheGeocode(key, results);
    return results;
  }

  if (!openMeteoOk && lastError) {
    const reason = lastError instanceof Error ? lastError.message : String(lastError);
    throw new Error(`Geocoding temporarily unavailable: ${reason}`);
  }

  return [];
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end('Forbidden');
    return;
  }
  try {
    const file = await readFile(filePath);
    res.writeHead(200, {
      ...securityHeaders,
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(file);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}

const server = http.createServer(async (req, res) => {
  // Defaults for every response, including early 401/403/404 paths that do
  // not go through sendJson or serveStatic (both set the same values).
  res.setHeader('X-Content-Type-Options', 'nosniff');
  for (const [name, value] of Object.entries(securityHeaders)) res.setHeader(name, value);

  const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);
  const { pathname } = url;

  const apiTokenAllowed =
    pathname === '/api/location' && apiTokenOk(req.headers, WEATHER_API_TOKEN);
  const authorized = AUTH_ENABLED
    ? basicAuthOk(req.headers.authorization, DASHBOARD_USER, DASHBOARD_PASS)
    : true;
  if (pathname !== '/api/health' && !authorized && !apiTokenAllowed) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="Weather ntfy", charset="UTF-8"',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('Authentication required');
    return;
  }

  // CSRF guard: block cross-site browser writes, and any cross-site access to
  // /api/location (which mutates even on GET). Header-less scripts still work.
  const mutatingMethod = ['PUT', 'POST', 'DELETE'].includes(req.method);
  if ((mutatingMethod || pathname === '/api/location') && !sameOriginOk(req.headers)) {
    return sendJson(res, 403, { ok: false, error: 'Cross-origin request blocked' });
  }

  try {
    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        running: monitor.running,
        lastCheck: store.state.lastCheck,
        lastError: store.state.lastError,
      });
    }

    if (pathname === '/api/bootstrap' && req.method === 'GET') {
      return sendJson(res, 200, snapshot());
    }

    if (pathname === '/api/config' && req.method === 'PUT') {
      const body = await readBody(req);
      if (body && typeof body === 'object' && body.ntfy && body.ntfy.token === '' && store.config.ntfy.token) {
        // An empty field means "keep the saved token"; the browser never receives it.
        delete body.ntfy.token;
      }
      store.config = normalizeConfig(body, store.config);
      await store.saveConfig();
      monitor.restart({ runSoon: store.config.schedule.enabled });
      return sendJson(res, 200, { ok: true, ...snapshot() });
    }

    if (pathname === '/api/geocode' && req.method === 'GET') {
      const q = (url.searchParams.get('q') ?? '').trim();
      if (q.length < 2) return sendJson(res, 400, { ok: false, error: 'Type at least 2 characters.' });
      const results = await geocode(q);
      return sendJson(res, 200, { ok: true, results });
    }

    if (pathname === '/api/location' && ['POST', 'PUT', 'GET'].includes(req.method)) {
      const body = req.method === 'GET' ? {} : await readBody(req);
      const queryRaw =
        typeof body.query === 'string' ? body.query : (url.searchParams.get('query') ?? '');
      const query = queryRaw.trim();
      let location;

      if (query) {
        let results;
        try {
          results = await geocode(query);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          console.error(`Geocoding failed for "${query}":`, reason);
          return sendJson(res, 503, {
            ok: false,
            error:
              'Geocoding is temporarily unavailable. Retry in a moment, or use latitude/longitude instead of query.',
          });
        }
        if (!results.length) {
          return sendJson(res, 404, { ok: false, error: `No location found for "${query}".` });
        }
        const hit = results[0];
        location = {
          name: hit.name,
          latitude: hit.latitude,
          longitude: hit.longitude,
          timezone: 'auto',
        };
      } else {
        const latRaw = body.latitude ?? url.searchParams.get('latitude') ?? url.searchParams.get('lat');
        const lonRaw =
          body.longitude ?? url.searchParams.get('longitude') ?? url.searchParams.get('lon');
        const latitude = Number(latRaw);
        const longitude = Number(lonRaw);
        const hasCoords = latRaw !== undefined && latRaw !== null && latRaw !== '';
        if (
          !hasCoords ||
          !Number.isFinite(latitude) ||
          !Number.isFinite(longitude) ||
          latitude < -90 ||
          latitude > 90 ||
          longitude < -180 ||
          longitude > 180
        ) {
          return sendJson(res, 400, {
            ok: false,
            error:
              'Provide ?query=City or ?latitude=...&longitude=... (or the same fields in a JSON body).',
          });
        }
        const nameRaw = body.name ?? url.searchParams.get('name') ?? '';
        const name =
          typeof nameRaw === 'string' && nameRaw.trim()
            ? nameRaw.trim().slice(0, 120)
            : `${latitude.toFixed(3)}, ${longitude.toFixed(3)}`;
        location = { name, latitude, longitude, timezone: 'auto' };
      }

      const updated = structuredClone(store.config);
      updated.location = location;
      store.config = normalizeConfig(updated, store.config);
      await store.saveConfig();

      await store.appendLog({
        kind: 'info',
        title: 'Location updated',
        message: `${store.config.location.name} (${store.config.location.latitude}, ${store.config.location.longitude}) set via API`,
        trigger: 'api',
      });

      monitor.stop();
      const check = await monitor.runCheck('api');
      if (store.config.schedule.enabled) monitor.restart({ runSoon: false });

      const weather =
        check.ok && store.state.lastWeather
          ? {
              description: store.state.lastWeather.current.description,
              temperature: store.state.lastWeather.current.temperature,
              emoji: store.state.lastWeather.current.emoji,
              rainChance: store.state.lastWeather.window.maxProbability,
            }
          : null;

      return sendJson(res, 200, {
        ok: true,
        location: store.config.location,
        weather,
        message: `Location set to ${store.config.location.name}.`,
      });
    }

    if (pathname === '/api/check' && req.method === 'POST') {
      const result = await monitor.runCheck('manual');
      return sendJson(res, result.ok ? 200 : 500, { ...result, state: snapshot().state });
    }

    if (pathname === '/api/test' && req.method === 'POST') {
      const result = await monitor.sendTest();
      return sendJson(res, 200, { ...result, snapshot: snapshot() });
    }

    if (pathname === '/api/logs' && req.method === 'DELETE') {
      await store.clearLogs();
      return sendJson(res, 200, { ok: true, logs: [] });
    }

    if (pathname.startsWith('/api/')) {
      return sendJson(res, 404, { ok: false, error: 'Unknown endpoint' });
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      return serveStatic(req, res, pathname);
    }

    return sendJson(res, 405, { ok: false, error: 'Method not allowed' });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[${new Date().toISOString()}] ${req.method} ${pathname} failed:`, err);
    return sendJson(res, 500, { ok: false, error: message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  Weather → ntfy  running at http://${HOST}:${PORT}\n`);
  console.log(`  data dir: ${DATA_DIR}`);
  console.log(`  polling every ${monitor.config.schedule.intervalMinutes} min · cooldown ${monitor.config.schedule.cooldownHours}h`);
  console.log(
    store.config.ntfy.dryRun
      ? '  dry run is ON — no notifications will be delivered until you turn it off\n'
      : `  ntfy: ${store.config.ntfy.server}/${store.config.ntfy.topic || '<set a topic>'}\n`,
  );
  monitor.restart();
});

function shutdown() {
  monitor.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
