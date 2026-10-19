// Auth gateway for the DHPOS/Chrome desktop.
//
// Everything the container exposes goes through this process: it serves the
// login + account pages, serves noVNC to signed-in browsers only, and bridges
// the noVNC WebSocket to the VNC server, which itself listens on loopback only.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import { WebSocketServer } from 'ws';
import * as epson from './epson.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8080);
const AUTH_DIR = process.env.AUTH_DIR || '/data/auth';
const STORE_FILE = path.join(AUTH_DIR, 'passkeys.json');
const NOVNC_DIR = process.env.NOVNC_DIR || '/opt/novnc';
const VNC_HOST = process.env.VNC_HOST || '127.0.0.1';
const VNC_PORT = Number(process.env.VNC_PORT || 5900);
const PASSWORD = process.env.AUTH_PASSWORD || '';
const MIN_PASSWORD_LENGTH = 12;
// WebAuthn binds passkeys to this hostname. Railway sets RAILWAY_PUBLIC_DOMAIN;
// PUBLIC_HOST overrides it for custom domains.
const RP_ID = (process.env.PUBLIC_HOST || process.env.RAILWAY_PUBLIC_DOMAIN || 'localhost')
  .replace(/^https?:\/\//, '')
  .replace(/[:/].*$/, '')
  .toLowerCase();
const RP_NAME = process.env.RP_NAME || 'DHPOS Web';
const USER_NAME = process.env.AUTH_USERNAME || 'owner';
const SESSION_TTL_MS = Number(process.env.SESSION_HOURS || 12) * 3600 * 1000;
const COOKIE = 'dhpos_session';
const DESKTOP_URL = '/vnc.html?autoconnect=1&reconnect=1&resize=scale&path=websockify';
// Must match the redirect URI registered for the app in the Epson Connect developer portal.
const EPSON_REDIRECT_URI =
  process.env.EPSON_REDIRECT_URI ||
  (RP_ID === 'localhost' ? `http://localhost:${PORT}/printer/callback` : `https://${RP_ID}/printer/callback`);
const EPSON_STATE = 'epson-connect';

// ---------------------------------------------------------------- store

function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return { userId: crypto.randomBytes(16).toString('base64url'), passkeys: [] };
  }
}

function saveStore() {
  fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${STORE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STORE_FILE);
}

const store = loadStore();

function configError() {
  if (PASSWORD && PASSWORD.length < MIN_PASSWORD_LENGTH) {
    return `AUTH_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (!PASSWORD && store.passkeys.length === 0) {
    return 'No way to sign in: set AUTH_PASSWORD (it can be removed again once a passkey is registered).';
  }
  return null;
}

// `node server.js --check` lets the entrypoint fail the deploy on bad config
// instead of having the supervisor restart the gateway in a loop.
if (process.argv.includes('--check')) {
  const err = configError();
  if (err) {
    console.error(`[gateway] ${err}`);
    process.exit(1);
  }
  process.exit(0);
}

// ---------------------------------------------------------------- sessions

const sessions = new Map(); // token -> { expires, sockets }
const challenges = new Map(); // id -> { challenge, expires }

function createSession() {
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, { expires: Date.now() + SESSION_TTL_MS, sockets: new Set() });
  return token;
}

function destroySession(token) {
  const session = sessions.get(token);
  if (!session) return;
  for (const ws of session.sockets) ws.close(1008, 'signed out');
  sessions.delete(token);
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function getSession(req) {
  const token = parseCookies(req)[COOKIE];
  const session = token && sessions.get(token);
  if (!session) return null;
  if (session.expires < Date.now()) {
    destroySession(token);
    return null;
  }
  return { token, ...session };
}

function isHttps(req) {
  return req.headers['x-forwarded-proto'] === 'https';
}

function sessionCookie(req, token, maxAgeSeconds) {
  const attrs = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (isHttps(req)) attrs.push('Secure');
  return attrs.join('; ');
}

function newChallenge(challenge) {
  const id = crypto.randomBytes(16).toString('base64url');
  challenges.set(id, { challenge, expires: Date.now() + 5 * 60 * 1000 });
  return id;
}

// Challenges are single use.
function takeChallenge(id) {
  const entry = typeof id === 'string' ? challenges.get(id) : null;
  if (!entry) return null;
  challenges.delete(id);
  return entry.expires >= Date.now() ? entry.challenge : null;
}

setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) if (session.expires < now) destroySession(token);
  for (const [id, entry] of challenges) if (entry.expires < now) challenges.delete(id);
  for (const [ip, entry] of failures) if (entry.resetAt < now) failures.delete(ip);
}, 60 * 1000).unref();

// ---------------------------------------------------------------- password throttling

const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES_PER_IP = 5;
// Backstop in case the client address is spoofed or widely distributed.
const MAX_FAILURES_GLOBAL = 50;
const GLOBAL_KEY = '*';
const failures = new Map(); // ip -> { count, resetAt }

function clientIp(req) {
  return req.headers['x-real-ip'] || req.socket.remoteAddress || 'unknown';
}

function failureCount(key) {
  const entry = failures.get(key);
  return entry && entry.resetAt >= Date.now() ? entry.count : 0;
}

function recordFailure(key) {
  const now = Date.now();
  const entry = failures.get(key);
  if (entry && entry.resetAt >= now) entry.count += 1;
  else failures.set(key, { count: 1, resetAt: now + FAILURE_WINDOW_MS });
}

function passwordMatches(candidate) {
  const a = crypto.createHash('sha256').update(String(candidate)).digest();
  const b = crypto.createHash('sha256').update(PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------- http helpers

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.oga': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
};

const OWN_PAGE_CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

function baseHeaders(req) {
  const headers = {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  };
  if (isHttps(req)) headers['Strict-Transport-Security'] = 'max-age=31536000';
  return headers;
}

function send(req, res, status, body, headers = {}) {
  res.writeHead(status, { ...baseHeaders(req), 'Cache-Control': 'no-store', ...headers });
  res.end(req.method === 'HEAD' ? undefined : body);
}

function sendJson(req, res, status, data, headers = {}) {
  send(req, res, status, JSON.stringify(data), { 'Content-Type': 'application/json', ...headers });
}

function redirect(req, res, location) {
  send(req, res, 302, '', { Location: location });
}

function serveFile(req, res, root, relPath, headers = {}) {
  const file = path.join(root, path.normalize(`/${relPath}`));
  if (file !== root && !file.startsWith(root + path.sep)) return send(req, res, 404, 'Not found');
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return send(req, res, 404, 'Not found');
    res.writeHead(200, {
      ...baseHeaders(req),
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      ...headers,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

// State-changing requests and the WebSocket must come from our own pages.
function sameOrigin(req) {
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// The origin a WebAuthn response must have been produced on. Passkeys only
// work over HTTPS, with plain http://localhost as the one exception.
function webauthnOrigin(req) {
  let origin;
  try {
    origin = new URL(req.headers.origin);
  } catch {
    return null;
  }
  if (origin.hostname !== RP_ID) return null;
  if (origin.protocol !== 'https:' && RP_ID !== 'localhost') return null;
  return origin.origin;
}

const WRONG_HOST = `Passkeys are bound to "${RP_ID}". Open the site on that hostname, or set PUBLIC_HOST to the hostname you use.`;

// ---------------------------------------------------------------- api

const PUBLIC_DIR = path.join(HERE, 'public');
const WEBAUTHN_BUNDLE_DIR = path.join(HERE, 'node_modules/@simplewebauthn/browser/dist/bundle');

function listPasskeys() {
  return store.passkeys.map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt }));
}

function printerStatus() {
  const tokens = epson.loadTokens();
  let queued = 0;
  try {
    queued = fs.readdirSync(path.join(epson.PRINTER_DIR, 'spool')).length;
  } catch {}
  return {
    configured: epson.configured,
    connected: Boolean(tokens?.refreshToken),
    connectedAt: tokens?.connectedAt || null,
    expiredAt: tokens?.refreshToken ? null : tokens?.expiredAt || null,
    queued,
    redirectUri: EPSON_REDIRECT_URI,
  };
}

// Second half of connecting the printer: Epson sends the owner back here
// with an authorization code once they have picked a printer.
async function printerCallback(req, res) {
  const params = new URL(req.url, 'http://internal').searchParams;
  // The OAuth state is kept as a single-use challenge.
  if (takeChallenge(params.get('state')) !== EPSON_STATE) {
    return send(req, res, 400, 'Printer connection expired. Start again from /account.');
  }
  if (!params.get('code')) {
    console.warn(`[gateway] printer connection declined: ${params.get('error') || 'no code'}`);
    return redirect(req, res, '/account?printer=declined');
  }
  try {
    await epson.exchangeCode(params.get('code'), EPSON_REDIRECT_URI);
  } catch (err) {
    console.error(`[gateway] printer connection failed: ${err.message}`);
    return redirect(req, res, '/account?printer=failed');
  }
  console.log('[gateway] Epson Connect printer connected');
  redirect(req, res, '/account?printer=connected');
}

function startSession(req, res) {
  const token = createSession();
  // Until a passkey exists, land on the account page so one gets registered.
  const next = store.passkeys.length ? DESKTOP_URL : '/account';
  sendJson(req, res, 200, { ok: true, next }, {
    'Set-Cookie': sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)),
  });
}

const publicApi = {
  async '/auth/password'(req, res, body) {
    if (!PASSWORD) return sendJson(req, res, 403, { error: 'Password sign-in is disabled.' });
    const ip = clientIp(req);
    if (failureCount(ip) >= MAX_FAILURES_PER_IP || failureCount(GLOBAL_KEY) >= MAX_FAILURES_GLOBAL) {
      return sendJson(req, res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    }
    if (typeof body.password !== 'string' || !passwordMatches(body.password)) {
      recordFailure(ip);
      recordFailure(GLOBAL_KEY);
      console.warn(`[gateway] failed password sign-in from ${ip}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      return sendJson(req, res, 401, { error: 'Wrong password.' });
    }
    failures.delete(ip);
    console.log(`[gateway] password sign-in from ${ip}`);
    startSession(req, res);
  },

  async '/auth/passkey/login/options'(req, res) {
    if (!webauthnOrigin(req)) return sendJson(req, res, 400, { error: WRONG_HOST });
    const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'required' });
    sendJson(req, res, 200, { id: newChallenge(options.challenge), options });
  },

  async '/auth/passkey/login/verify'(req, res, body) {
    const origin = webauthnOrigin(req);
    const challenge = takeChallenge(body.id);
    const passkey = store.passkeys.find((p) => p.id === body.response?.id);
    if (!origin || !challenge || !passkey) return sendJson(req, res, 401, { error: 'Passkey not accepted.' });
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: RP_ID,
        requireUserVerification: true,
        credential: {
          id: passkey.id,
          publicKey: Buffer.from(passkey.publicKey, 'base64url'),
          counter: passkey.counter,
          transports: passkey.transports,
        },
      });
    } catch (err) {
      console.warn(`[gateway] passkey verification failed: ${err.message}`);
    }
    if (!result?.verified) return sendJson(req, res, 401, { error: 'Passkey not accepted.' });
    passkey.counter = result.authenticationInfo.newCounter;
    passkey.lastUsedAt = new Date().toISOString();
    saveStore();
    console.log(`[gateway] passkey sign-in ("${passkey.name}") from ${clientIp(req)}`);
    startSession(req, res);
  },
};

const privateApi = {
  async '/auth/logout'(req, res, body, session) {
    destroySession(session.token);
    sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  },

  async '/auth/passkey/register/options'(req, res) {
    if (!webauthnOrigin(req)) return sendJson(req, res, 400, { error: WRONG_HOST });
    const options = await generateRegistrationOptions({
      rpName: RP_NAME,
      rpID: RP_ID,
      userName: USER_NAME,
      userDisplayName: USER_NAME,
      userID: Buffer.from(store.userId, 'base64url'),
      attestationType: 'none',
      excludeCredentials: store.passkeys.map((p) => ({ id: p.id, transports: p.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    sendJson(req, res, 200, { id: newChallenge(options.challenge), options });
  },

  async '/auth/passkey/register/verify'(req, res, body) {
    const origin = webauthnOrigin(req);
    const challenge = takeChallenge(body.id);
    if (!origin || !challenge) return sendJson(req, res, 400, { error: 'Registration expired. Try again.' });
    let result;
    try {
      result = await verifyRegistrationResponse({
        response: body.response,
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRPID: RP_ID,
        requireUserVerification: true,
      });
    } catch (err) {
      return sendJson(req, res, 400, { error: `Registration failed: ${err.message}` });
    }
    if (!result.verified) return sendJson(req, res, 400, { error: 'Registration failed.' });
    const { credential } = result.registrationInfo;
    const name = String(body.name || '').trim().slice(0, 60) || `Passkey ${store.passkeys.length + 1}`;
    store.passkeys.push({
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64url'),
      counter: credential.counter,
      transports: credential.transports,
      name,
      createdAt: new Date().toISOString(),
    });
    saveStore();
    console.log(`[gateway] passkey registered ("${name}")`);
    sendJson(req, res, 200, { ok: true, passkeys: listPasskeys() });
  },

  async '/auth/passkey/delete'(req, res, body) {
    const index = store.passkeys.findIndex((p) => p.id === body.id);
    if (index < 0) return sendJson(req, res, 404, { error: 'No such passkey.' });
    if (!PASSWORD && store.passkeys.length === 1) {
      return sendJson(req, res, 409, { error: 'This is the only way to sign in. Add another passkey first.' });
    }
    const [removed] = store.passkeys.splice(index, 1);
    saveStore();
    console.log(`[gateway] passkey removed ("${removed.name}")`);
    sendJson(req, res, 200, { ok: true, passkeys: listPasskeys() });
  },
};

async function handle(req, res) {
  const { pathname } = new URL(req.url, 'http://internal');
  const session = getSession(req);

  if (req.method === 'POST') {
    const handler = publicApi[pathname] || (session && privateApi[pathname]);
    if (!handler) {
      const known = pathname in privateApi;
      return sendJson(req, res, known ? 401 : 404, { error: known ? 'Sign in first.' : 'Not found.' });
    }
    if (!sameOrigin(req)) return sendJson(req, res, 403, { error: 'Cross-origin request refused.' });
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return sendJson(req, res, 400, { error: err.message });
    }
    return handler(req, res, body, session);
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') return send(req, res, 405, 'Method not allowed');

  if (pathname === '/healthz') return send(req, res, 200, 'ok');

  // Pages and assets that must work before sign-in.
  const page = { 'Content-Security-Policy': OWN_PAGE_CSP };
  if (pathname === '/login') {
    if (session) return redirect(req, res, DESKTOP_URL);
    return serveFile(req, res, PUBLIC_DIR, 'login.html', page);
  }
  if (pathname === '/auth/config') {
    return sendJson(req, res, 200, { password: Boolean(PASSWORD), passkeys: store.passkeys.length > 0 });
  }
  if (pathname === '/auth/webauthn.js') return serveFile(req, res, WEBAUTHN_BUNDLE_DIR, 'index.umd.min.js');
  if (pathname.startsWith('/auth/static/')) {
    return serveFile(req, res, PUBLIC_DIR, pathname.slice('/auth/static/'.length));
  }

  if (!session) return redirect(req, res, '/login');

  if (pathname === '/') return redirect(req, res, DESKTOP_URL);
  if (pathname === '/account') return serveFile(req, res, PUBLIC_DIR, 'account.html', page);
  if (pathname === '/auth/passkeys') {
    return sendJson(req, res, 200, { passkeys: listPasskeys(), password: Boolean(PASSWORD), rpId: RP_ID });
  }
  if (pathname === '/printer/status') return sendJson(req, res, 200, printerStatus());
  if (pathname === '/printer/connect') {
    if (!epson.configured) return send(req, res, 503, 'Epson Connect is not configured.');
    return redirect(req, res, epson.authorizeUrl(EPSON_REDIRECT_URI, newChallenge(EPSON_STATE)));
  }
  if (pathname === '/printer/callback') return printerCallback(req, res);
  return serveFile(req, res, NOVNC_DIR, decodeURIComponent(pathname));
}

// ---------------------------------------------------------------- server

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    console.error('[gateway] request failed:', err);
    if (!res.headersSent) send(req, res, 500, 'Internal error');
    else res.destroy();
  });
});

const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://internal');
  const token = parseCookies(req)[COOKIE];
  if (pathname !== '/websockify' || !getSession(req) || !sameOrigin(req)) {
    socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => bridge(ws, sessions.get(token)));
});

// Byte-for-byte relay between the browser's WebSocket and the VNC server.
function bridge(ws, session) {
  session.sockets.add(ws);
  const vnc = net.connect(VNC_PORT, VNC_HOST);
  vnc.on('data', (chunk) => {
    vnc.pause();
    ws.send(chunk, () => vnc.resume());
  });
  ws.on('message', (data) => vnc.write(data));
  const close = () => {
    session.sockets.delete(ws);
    vnc.destroy();
    ws.close();
  };
  vnc.on('close', close);
  vnc.on('error', close);
  ws.on('close', close);
  ws.on('error', close);
}

const startupError = configError();
if (startupError) {
  console.error(`[gateway] ${startupError}`);
  process.exit(1);
}

server.listen(PORT, '::', () => {
  console.log(`[gateway] listening on :${PORT}, passkey hostname "${RP_ID}"`);
  console.log(
    `[gateway] sign-in methods: ${[PASSWORD && 'password', store.passkeys.length && 'passkey'].filter(Boolean).join(', ')}`,
  );
});

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
