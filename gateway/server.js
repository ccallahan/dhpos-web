// Auth gateway for the DHPOS/Chrome desktop.
//
// Everything the container exposes goes through this process: it serves the
// login, invite, account and admin pages, serves noVNC to signed-in browsers
// only, and bridges the noVNC WebSocket to the VNC server, which itself
// listens on loopback only.
//
// Several users share the one desktop. Each has their own passkeys and their
// own Epson Connect printer; admins invite users and see the auth log.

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
import { logEvent, readEvents, trimLog } from './auth-log.js';
import * as epson from './epson.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 8080);
const AUTH_DIR = process.env.AUTH_DIR || '/data/auth';
const STORE_FILE = path.join(AUTH_DIR, 'users.json');
// The single owner's passkeys, from before there were multiple users.
const LEGACY_STORE_FILE = path.join(AUTH_DIR, 'passkeys.json');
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
// Name of the first admin, created on first start (or from the legacy store).
const OWNER_NAME = process.env.AUTH_USERNAME || 'owner';
const INVITE_TTL_MS = 48 * 3600 * 1000;
const MAX_LOG_LINES = 10000;
const SESSION_TTL_MS = Number(process.env.SESSION_HOURS || 12) * 3600 * 1000;
const COOKIE = 'dhpos_session';
const DESKTOP_URL = '/vnc.html?autoconnect=1&reconnect=1&resize=scale&path=websockify';
// Must match the redirect URI registered for the app in the Epson Connect developer portal.
const EPSON_REDIRECT_URI =
  process.env.EPSON_REDIRECT_URI ||
  (RP_ID === 'localhost' ? `http://localhost:${PORT}/printer/callback` : `https://${RP_ID}/printer/callback`);

// ---------------------------------------------------------------- store

const randomId = (bytes = 16) => crypto.randomBytes(bytes).toString('base64url');

function newUser(name, role) {
  return {
    id: randomId(12),
    name,
    role,
    // The WebAuthn user handle; kept apart from `id` so it can carry over
    // from the legacy store.
    webauthnUserId: randomId(),
    createdAt: new Date().toISOString(),
    lastSignInAt: null,
    passkeys: [],
  };
}

// { users, invites }. `migrated` is set (and not saved) when this is the
// first start since multiple users were added, so startup can finish the move.
function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  const owner = newUser(OWNER_NAME, 'admin');
  let legacy = null;
  try {
    legacy = JSON.parse(fs.readFileSync(LEGACY_STORE_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  if (legacy) {
    owner.webauthnUserId = legacy.userId;
    owner.passkeys = legacy.passkeys;
  }
  return { users: [owner], invites: [], migrated: true };
}

function saveStore() {
  fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${STORE_FILE}.tmp`;
  const { migrated, ...data } = store;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, STORE_FILE);
}

const store = loadStore();

function findUser(id) {
  return (id && store.users.find((u) => u.id === id)) || null;
}

function findPasskeyOwner(credentialId) {
  for (const user of store.users) {
    const passkey = user.passkeys.find((p) => p.id === credentialId);
    if (passkey) return { user, passkey };
  }
  return {};
}

function admins() {
  return store.users.filter((u) => u.role === 'admin');
}

// AUTH_PASSWORD signs in as the first admin, so there is always a way back in.
function recoveryAdmin() {
  return admins()[0] || null;
}

function anyPasskeys() {
  return store.users.some((u) => u.passkeys.length > 0);
}

function configError() {
  if (PASSWORD && PASSWORD.length < MIN_PASSWORD_LENGTH) {
    return `AUTH_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (!PASSWORD && !admins().some((u) => u.passkeys.length > 0)) {
    return 'No admin can sign in: set AUTH_PASSWORD (it can be removed again once an admin has a passkey).';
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

const sessions = new Map(); // token -> { userId, expires, sockets }
const challenges = new Map(); // id -> { value, expires }

function createSession(user) {
  const token = randomId(32);
  sessions.set(token, { userId: user.id, expires: Date.now() + SESSION_TTL_MS, sockets: new Set() });
  return token;
}

function destroySession(token) {
  const session = sessions.get(token);
  if (!session) return;
  for (const ws of session.sockets) ws.close(1008, 'signed out');
  sessions.delete(token);
}

function destroyUserSessions(userId) {
  for (const [token, session] of sessions) if (session.userId === userId) destroySession(token);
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
  const user = findUser(session.userId);
  if (session.expires < Date.now() || !user) {
    destroySession(token);
    return null;
  }
  return { token, user, ...session };
}

function isHttps(req) {
  return req.headers['x-forwarded-proto'] === 'https';
}

function sessionCookie(req, token, maxAgeSeconds) {
  const attrs = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`];
  if (isHttps(req)) attrs.push('Secure');
  return attrs.join('; ');
}

// Keeps `value` ({ kind, ... }) for a later request that presents the id.
function newChallenge(value) {
  const id = randomId();
  challenges.set(id, { value, expires: Date.now() + 5 * 60 * 1000 });
  return id;
}

// Challenges are single use, and only count for the kind they were made for.
function takeChallenge(id, kind) {
  const entry = typeof id === 'string' ? challenges.get(id) : null;
  if (!entry) return null;
  challenges.delete(id);
  return entry.expires >= Date.now() && entry.value.kind === kind ? entry.value : null;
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

function throttled(ip) {
  return failureCount(ip) >= MAX_FAILURES_PER_IP || failureCount(GLOBAL_KEY) >= MAX_FAILURES_GLOBAL;
}

function recordFailures(ip) {
  recordFailure(ip);
  recordFailure(GLOBAL_KEY);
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

function listPasskeys(user) {
  return user.passkeys.map(({ id, name, createdAt, lastUsedAt }) => ({ id, name, createdAt, lastUsedAt }));
}

function printerState(userId) {
  const tokens = epson.loadTokens(userId);
  if (tokens?.refreshToken) return 'connected';
  return tokens?.expiredAt ? 'expired' : null;
}

function printerStatus(user) {
  const tokens = epson.loadTokens(user.id);
  const { defaultUserId } = epson.loadRouting();
  const defaultUser = findUser(defaultUserId);
  let queued = 0;
  try {
    queued = fs.readdirSync(path.join(epson.PRINTER_DIR, 'spool')).length;
  } catch {}
  return {
    configured: epson.configured,
    connected: Boolean(tokens?.refreshToken),
    connectedAt: tokens?.connectedAt || null,
    expiredAt: tokens?.refreshToken ? null : tokens?.expiredAt || null,
    isDefault: defaultUser?.id === user.id,
    defaultPrinter: defaultUser ? { name: defaultUser.name, connected: printerState(defaultUser.id) === 'connected' } : null,
    queued,
    redirectUri: EPSON_REDIRECT_URI,
  };
}

function listUsers() {
  const { defaultUserId } = epson.loadRouting();
  const now = Date.now();
  return store.users.map((user) => ({
    id: user.id,
    name: user.name,
    role: user.role,
    createdAt: user.createdAt,
    lastSignInAt: user.lastSignInAt || null,
    passkeys: user.passkeys.length,
    printer: printerState(user.id),
    defaultPrinter: user.id === defaultUserId,
    inviteExpiresAt: store.invites.find((i) => i.userId === user.id && i.expiresAt > now)?.expiresAt || null,
  }));
}

// Second half of connecting a printer: Epson sends the user back here with
// an authorization code once they have picked a printer.
async function printerCallback(req, res, session) {
  const params = new URL(req.url, 'http://internal').searchParams;
  // The OAuth state is kept as a single-use challenge, tied to the user who
  // started the connection.
  const state = takeChallenge(params.get('state'), 'epson');
  if (!state || state.userId !== session.user.id) {
    return send(req, res, 400, 'Printer connection expired. Start again from /account.');
  }
  if (!params.get('code')) {
    console.warn(`[gateway] printer connection declined: ${params.get('error') || 'no code'}`);
    return redirect(req, res, '/account?printer=declined');
  }
  try {
    await epson.exchangeCode(params.get('code'), EPSON_REDIRECT_URI, session.user);
  } catch (err) {
    console.error(`[gateway] printer connection failed: ${err.message}`);
    return redirect(req, res, '/account?printer=failed');
  }
  logEvent('printer.connected', { user: session.user, ip: clientIp(req) });
  redirect(req, res, '/account?printer=connected');
}

function startSession(req, res, user, next) {
  const token = createSession(user);
  user.lastSignInAt = new Date().toISOString();
  saveStore();
  sendJson(req, res, 200, { ok: true, next }, {
    'Set-Cookie': sessionCookie(req, token, Math.floor(SESSION_TTL_MS / 1000)),
  });
}

function registrationOptions(user) {
  return generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: RP_ID,
    userName: user.name,
    userDisplayName: user.name,
    userID: Buffer.from(user.webauthnUserId, 'base64url'),
    attestationType: 'none',
    excludeCredentials: user.passkeys.map((p) => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
  });
}

// Verifies a registration response and stores the passkey on `user`.
// Returns an error message, or null on success.
async function addPasskey(req, user, challenge, body) {
  const origin = webauthnOrigin(req);
  if (!origin) return 'Registration expired. Try again.';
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
    return `Registration failed: ${err.message}`;
  }
  if (!result.verified) return 'Registration failed.';
  const { credential } = result.registrationInfo;
  const name = String(body.name || '').trim().slice(0, 60) || `Passkey ${user.passkeys.length + 1}`;
  user.passkeys.push({
    id: credential.id,
    publicKey: Buffer.from(credential.publicKey).toString('base64url'),
    counter: credential.counter,
    transports: credential.transports,
    name,
    createdAt: new Date().toISOString(),
  });
  saveStore();
  logEvent('passkey.added', { user, ip: clientIp(req), detail: name });
  return null;
}

// ---------------------------------------------------------------- invites

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

// Replaces any pending invite for the user. Only the hash is stored; the
// token itself is shown to the admin once, as a link.
function createInvite(req, user, admin) {
  const token = randomId(32);
  const now = Date.now();
  store.invites = store.invites.filter((i) => i.userId !== user.id && i.expiresAt > now);
  store.invites.push({ hash: hashToken(token), userId: user.id, expiresAt: now + INVITE_TTL_MS, createdBy: admin.id });
  saveStore();
  logEvent('invite.created', { user, ip: clientIp(req), detail: `by ${admin.name}` });
  // The fragment never reaches server logs or Referer headers.
  const origin = RP_ID === 'localhost' ? `http://${req.headers.host}` : `https://${RP_ID}`;
  return `${origin}/invite#t=${token}`;
}

function findInvite(token) {
  if (typeof token !== 'string' || !token) return null;
  const hash = hashToken(token);
  const invite = store.invites.find((i) => i.hash === hash && i.expiresAt > Date.now());
  const user = invite && findUser(invite.userId);
  return user ? { invite, user } : null;
}

// Looks up the invite for a public invite request, counting bad tokens
// against the same limits as wrong passwords. Sends the error itself and
// returns null when there is no usable invite.
async function inviteFor(req, res, token) {
  const ip = clientIp(req);
  if (throttled(ip)) {
    sendJson(req, res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    return null;
  }
  const found = findInvite(token);
  if (!found) {
    recordFailures(ip);
    logEvent('invite.rejected', { ip, detail: 'unknown or expired invite link' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    sendJson(req, res, 404, { error: 'This invite link has expired or was already used. Ask an admin for a new one.' });
    return null;
  }
  return found;
}

// ---------------------------------------------------------------- endpoints

const publicApi = {
  async '/auth/password'(req, res, body) {
    if (!PASSWORD) return sendJson(req, res, 403, { error: 'Password sign-in is disabled.' });
    const ip = clientIp(req);
    if (throttled(ip)) {
      return sendJson(req, res, 429, { error: 'Too many attempts. Try again in 15 minutes.' });
    }
    if (typeof body.password !== 'string' || !passwordMatches(body.password)) {
      recordFailures(ip);
      logEvent('signin.failed', { ip, detail: 'wrong recovery password' });
      await new Promise((resolve) => setTimeout(resolve, 500));
      return sendJson(req, res, 401, { error: 'Wrong password.' });
    }
    failures.delete(ip);
    const admin = recoveryAdmin();
    logEvent('signin.password', { user: admin, ip });
    // Land on the account page, where a passkey can be added.
    startSession(req, res, admin, '/account');
  },

  async '/auth/passkey/login/options'(req, res) {
    if (!webauthnOrigin(req)) return sendJson(req, res, 400, { error: WRONG_HOST });
    const options = await generateAuthenticationOptions({ rpID: RP_ID, userVerification: 'required' });
    sendJson(req, res, 200, { id: newChallenge({ kind: 'login', challenge: options.challenge }), options });
  },

  async '/auth/passkey/login/verify'(req, res, body) {
    const ip = clientIp(req);
    const origin = webauthnOrigin(req);
    const challenge = takeChallenge(body.id, 'login')?.challenge;
    const { user, passkey } = findPasskeyOwner(body.response?.id);
    const userHandle = body.response?.response?.userHandle;
    let result;
    if (origin && challenge && passkey && (!userHandle || userHandle === user.webauthnUserId)) {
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
    }
    if (!result?.verified) {
      logEvent('signin.failed', { user: user || null, ip, detail: passkey ? 'passkey not verified' : 'unknown passkey' });
      return sendJson(req, res, 401, { error: 'Passkey not accepted.' });
    }
    passkey.counter = result.authenticationInfo.newCounter;
    passkey.lastUsedAt = new Date().toISOString();
    logEvent('signin.passkey', { user, ip, detail: passkey.name });
    startSession(req, res, user, DESKTOP_URL);
  },

  async '/auth/invite/check'(req, res, body) {
    const found = await inviteFor(req, res, body.token);
    if (found) sendJson(req, res, 200, { name: found.user.name, passkeys: found.user.passkeys.length });
  },

  async '/auth/invite/options'(req, res, body) {
    if (!webauthnOrigin(req)) return sendJson(req, res, 400, { error: WRONG_HOST });
    const found = await inviteFor(req, res, body.token);
    if (!found) return;
    const options = await registrationOptions(found.user);
    const id = newChallenge({ kind: 'invite', challenge: options.challenge, hash: found.invite.hash });
    sendJson(req, res, 200, { id, options });
  },

  async '/auth/invite/verify'(req, res, body) {
    const found = await inviteFor(req, res, body.token);
    if (!found) return;
    const challenge = takeChallenge(body.id, 'invite');
    if (!challenge || challenge.hash !== found.invite.hash) {
      return sendJson(req, res, 400, { error: 'Registration expired. Try again.' });
    }
    const error = await addPasskey(req, found.user, challenge.challenge, body);
    if (error) return sendJson(req, res, 400, { error });
    // Invites are single use.
    store.invites = store.invites.filter((i) => i !== found.invite);
    logEvent('invite.used', { user: found.user, ip: clientIp(req) });
    startSession(req, res, found.user, DESKTOP_URL);
  },
};

const privateApi = {
  async '/auth/logout'(req, res, body, session) {
    destroySession(session.token);
    logEvent('signout', { user: session.user, ip: clientIp(req) });
    sendJson(req, res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  },

  async '/auth/passkey/register/options'(req, res, body, session) {
    if (!webauthnOrigin(req)) return sendJson(req, res, 400, { error: WRONG_HOST });
    const options = await registrationOptions(session.user);
    const id = newChallenge({ kind: 'register', challenge: options.challenge, userId: session.user.id });
    sendJson(req, res, 200, { id, options });
  },

  async '/auth/passkey/register/verify'(req, res, body, session) {
    const challenge = takeChallenge(body.id, 'register');
    if (!challenge || challenge.userId !== session.user.id) {
      return sendJson(req, res, 400, { error: 'Registration expired. Try again.' });
    }
    const error = await addPasskey(req, session.user, challenge.challenge, body);
    if (error) return sendJson(req, res, 400, { error });
    sendJson(req, res, 200, { ok: true, passkeys: listPasskeys(session.user) });
  },

  async '/auth/passkey/delete'(req, res, body, session) {
    const { user } = session;
    const index = user.passkeys.findIndex((p) => p.id === body.id);
    if (index < 0) return sendJson(req, res, 404, { error: 'No such passkey.' });
    const passwordFallback = PASSWORD && user === recoveryAdmin();
    if (user.passkeys.length === 1 && !passwordFallback) {
      return sendJson(req, res, 409, { error: 'This is your only way to sign in. Add another passkey first.' });
    }
    const [removed] = user.passkeys.splice(index, 1);
    saveStore();
    logEvent('passkey.removed', { user, ip: clientIp(req), detail: removed.name });
    sendJson(req, res, 200, { ok: true, passkeys: listPasskeys(user) });
  },

  async '/printer/disconnect'(req, res, body, session) {
    epson.deleteTokens(session.user.id);
    logEvent('printer.disconnected', { user: session.user, ip: clientIp(req) });
    sendJson(req, res, 200, printerStatus(session.user));
  },
};

const ROLES = ['admin', 'user'];

const adminApi = {
  async '/admin/users/create'(req, res, body, session) {
    const name = String(body.name || '').trim().slice(0, 60);
    if (!name) return sendJson(req, res, 400, { error: 'Enter a name.' });
    if (!ROLES.includes(body.role)) return sendJson(req, res, 400, { error: 'Pick a role.' });
    if (store.users.some((u) => u.name.toLowerCase() === name.toLowerCase())) {
      return sendJson(req, res, 409, { error: `There is already a user called "${name}".` });
    }
    const user = newUser(name, body.role);
    store.users.push(user);
    logEvent('user.created', { user, ip: clientIp(req), detail: `${user.role}, by ${session.user.name}` });
    const link = createInvite(req, user, session.user);
    sendJson(req, res, 200, { users: listUsers(), invite: { name: user.name, link } });
  },

  async '/admin/users/invite'(req, res, body, session) {
    const user = findUser(body.userId);
    if (!user) return sendJson(req, res, 404, { error: 'No such user.' });
    const link = createInvite(req, user, session.user);
    sendJson(req, res, 200, { users: listUsers(), invite: { name: user.name, link } });
  },

  async '/admin/users/role'(req, res, body, session) {
    const user = findUser(body.userId);
    if (!user) return sendJson(req, res, 404, { error: 'No such user.' });
    if (!ROLES.includes(body.role)) return sendJson(req, res, 400, { error: 'Pick a role.' });
    if (user.role === 'admin' && body.role !== 'admin' && admins().length === 1) {
      return sendJson(req, res, 409, { error: 'There must be at least one admin.' });
    }
    if (user.role !== body.role) {
      user.role = body.role;
      saveStore();
      logEvent('user.role-changed', { user, ip: clientIp(req), detail: `${body.role}, by ${session.user.name}` });
    }
    sendJson(req, res, 200, { users: listUsers() });
  },

  async '/admin/users/delete'(req, res, body, session) {
    const user = findUser(body.userId);
    if (!user) return sendJson(req, res, 404, { error: 'No such user.' });
    if (user === session.user) return sendJson(req, res, 409, { error: 'Another admin has to remove you.' });
    store.users = store.users.filter((u) => u !== user);
    store.invites = store.invites.filter((i) => i.userId !== user.id);
    saveStore();
    destroyUserSessions(user.id);
    epson.deleteTokens(user.id);
    if (epson.loadRouting().defaultUserId === user.id) epson.saveRouting({ defaultUserId: null });
    logEvent('user.deleted', { user, ip: clientIp(req), detail: `by ${session.user.name}` });
    sendJson(req, res, 200, { users: listUsers() });
  },

  async '/admin/printer/default'(req, res, body, session) {
    const user = body.userId ? findUser(body.userId) : null;
    if (body.userId && !user) return sendJson(req, res, 404, { error: 'No such user.' });
    if (user && !epson.loadTokens(user.id)) {
      return sendJson(req, res, 409, { error: `${user.name} has not connected a printer.` });
    }
    epson.saveRouting({ defaultUserId: user?.id || null });
    logEvent('printer.default-changed', {
      user: session.user,
      ip: clientIp(req),
      detail: user ? `${user.name}'s printer` : 'none',
    });
    sendJson(req, res, 200, { users: listUsers() });
  },
};

async function handle(req, res) {
  const url = new URL(req.url, 'http://internal');
  const { pathname } = url;
  const session = getSession(req);
  const isAdmin = session?.user.role === 'admin';

  if (req.method === 'POST') {
    const handler = publicApi[pathname] || (session && privateApi[pathname]) || (isAdmin && adminApi[pathname]);
    if (!handler) {
      if (pathname in privateApi || pathname in adminApi) {
        return session
          ? sendJson(req, res, 403, { error: 'Only admins can do that.' })
          : sendJson(req, res, 401, { error: 'Sign in first.' });
      }
      return sendJson(req, res, 404, { error: 'Not found.' });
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
  if (pathname === '/invite') return serveFile(req, res, PUBLIC_DIR, 'invite.html', page);
  if (pathname === '/auth/config') {
    return sendJson(req, res, 200, { password: Boolean(PASSWORD), passkeys: anyPasskeys() });
  }
  if (pathname === '/auth/webauthn.js') return serveFile(req, res, WEBAUTHN_BUNDLE_DIR, 'index.umd.min.js');
  if (pathname.startsWith('/auth/static/')) {
    return serveFile(req, res, PUBLIC_DIR, pathname.slice('/auth/static/'.length));
  }

  if (!session) return redirect(req, res, '/login');
  const { user } = session;

  if (pathname === '/') return redirect(req, res, DESKTOP_URL);
  if (pathname === '/account') return serveFile(req, res, PUBLIC_DIR, 'account.html', page);
  if (pathname === '/auth/passkeys') {
    return sendJson(req, res, 200, {
      user: { name: user.name, role: user.role },
      passkeys: listPasskeys(user),
      password: Boolean(PASSWORD),
      recovery: user === recoveryAdmin(),
      rpId: RP_ID,
    });
  }
  if (pathname === '/auth/log') return sendJson(req, res, 200, { events: readEvents({ userId: user.id, limit: 50 }) });
  if (pathname === '/printer/status') return sendJson(req, res, 200, printerStatus(user));
  if (pathname === '/printer/connect') {
    if (!epson.configured) return send(req, res, 503, 'Epson Connect is not configured.');
    return redirect(req, res, epson.authorizeUrl(EPSON_REDIRECT_URI, newChallenge({ kind: 'epson', userId: user.id })));
  }
  if (pathname === '/printer/callback') return printerCallback(req, res, session);

  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    if (!isAdmin) return pathname === '/admin' ? redirect(req, res, '/account') : sendJson(req, res, 403, { error: 'Only admins can do that.' });
    if (pathname === '/admin') return serveFile(req, res, PUBLIC_DIR, 'admin.html', page);
    if (pathname === '/admin/users') return sendJson(req, res, 200, { users: listUsers(), self: user.id });
    if (pathname === '/admin/log') {
      const userId = url.searchParams.get('userId') || null;
      return sendJson(req, res, 200, { events: readEvents({ userId, limit: 500 }) });
    }
    return sendJson(req, res, 404, { error: 'Not found.' });
  }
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

// Who last used the desktop, for the print agent: DHPOS printouts go to that
// user's printer. Written when it changes, and at most every few seconds
// otherwise.
let lastActivity = { userId: null, savedAt: 0 };

function noteActivity(userId) {
  const now = Date.now();
  if (userId === lastActivity.userId && now - lastActivity.savedAt < 5000) return;
  lastActivity = { userId, savedAt: now };
  try {
    epson.saveActiveUser({ userId, at: new Date(now).toISOString() });
  } catch (err) {
    console.error(`[gateway] could not record the active user: ${err.message}`);
  }
}

// RFB client-to-server message types that mean a person is at the keyboard
// or mouse (as opposed to noVNC asking for screen updates).
const RFB_KEY_EVENT = 4;
const RFB_POINTER_EVENT = 5;

// Byte-for-byte relay between the browser's WebSocket and the VNC server.
function bridge(ws, session) {
  session.sockets.add(ws);
  const vnc = net.connect(VNC_PORT, VNC_HOST);
  vnc.on('data', (chunk) => {
    vnc.pause();
    ws.send(chunk, () => vnc.resume());
  });
  ws.on('message', (data) => {
    if (data[0] === RFB_KEY_EVENT || data[0] === RFB_POINTER_EVENT) noteActivity(session.userId);
    vnc.write(data);
  });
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

// First start with multiple users: the owner's passkeys and printer move to
// the first admin.
if (store.migrated) {
  const owner = store.users[0];
  saveStore();
  delete store.migrated;
  if (fs.existsSync(LEGACY_STORE_FILE)) fs.renameSync(LEGACY_STORE_FILE, `${LEGACY_STORE_FILE}.migrated`);
  epson.adoptLegacyTokens(owner);
  if (epson.loadTokens(owner.id)) epson.saveRouting({ defaultUserId: owner.id });
  console.log(`[gateway] created admin "${owner.name}" (${owner.passkeys.length} passkey(s) carried over)`);
}
trimLog(MAX_LOG_LINES);

server.listen(PORT, '::', () => {
  console.log(`[gateway] listening on :${PORT}, passkey hostname "${RP_ID}"`);
  console.log(
    `[gateway] ${store.users.length} user(s); sign-in methods: ${[PASSWORD && 'recovery password', anyPasskeys() && 'passkey'].filter(Boolean).join(', ')}`,
  );
});

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
