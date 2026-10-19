// Epson Connect API (v2) client, shared by the gateway (which runs the
// one-time "connect a printer" OAuth flow) and the print agent (which prints).
//
// Printing needs a device token, obtained with the OAuth authorization-code
// flow: the owner signs in to Epson and picks a printer. Tokens are kept in
// PRINTER_DIR/epson.json; the device token lasts an hour and is refreshed
// with the refresh token, which Epson rotates on every refresh.

import fs from 'node:fs';
import path from 'node:path';

const AUTH_BASE = 'https://auth.epsonconnect.com';
const API_BASE = 'https://api.epsonconnect.com/api/2';

export const PRINTER_DIR = process.env.PRINTER_DIR || '/data/printer';
const TOKEN_FILE = path.join(PRINTER_DIR, 'epson.json');

const CLIENT_ID = process.env.EPSON_CLIENT_ID || '';
const CLIENT_SECRET = process.env.EPSON_CLIENT_SECRET || '';
const API_KEY = process.env.EPSON_API_KEY || '';

export const configured = Boolean(CLIENT_ID && CLIENT_SECRET && API_KEY);

// Thrown when there is no usable device token; the owner has to (re)connect
// the printer from the account page.
export class NotConnectedError extends Error {}

export class EpsonApiError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

// ---------------------------------------------------------------- tokens

export function loadTokens() {
  try {
    return JSON.parse(fs.readFileSync(TOKEN_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

function saveTokens(tokens) {
  fs.mkdirSync(PRINTER_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${TOKEN_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(tokens, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, TOKEN_FILE);
}

export function authorizeUrl(redirectUri, state) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirectUri,
    scope: 'device',
    state,
  });
  return `${AUTH_BASE}/auth/authorize?${params}`;
}

async function tokenRequest(form) {
  const res = await fetch(`${AUTH_BASE}/auth/token`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(form),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new EpsonApiError(`token request failed (${res.status}): ${data.error_description || data.error || ''}`, res.status);
  }
  return data;
}

function storeTokens(data, connectedAt) {
  const tokens = {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + Number(data.expires_in || 3600) * 1000,
    connectedAt,
  };
  saveTokens(tokens);
  return tokens;
}

export async function exchangeCode(code, redirectUri) {
  const data = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri, client_id: CLIENT_ID });
  return storeTokens(data, new Date().toISOString());
}

export async function accessToken({ forceRefresh = false } = {}) {
  const tokens = loadTokens();
  if (!tokens?.refreshToken) throw new NotConnectedError('No printer connected.');
  if (!forceRefresh && tokens.expiresAt - 60 * 1000 > Date.now()) return tokens.accessToken;
  let data;
  try {
    data = await tokenRequest({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken });
  } catch (err) {
    // A rejected refresh token (expired after 30 days, or revoked) only
    // comes back by connecting the printer again.
    if (err.status === 400 || err.status === 401) {
      saveTokens({ ...tokens, refreshToken: null, accessToken: null, expiredAt: new Date().toISOString() });
      throw new NotConnectedError(`Printer connection expired: ${err.message}`);
    }
    throw err;
  }
  return storeTokens(data, tokens.connectedAt).accessToken;
}

// ---------------------------------------------------------------- printing

async function api(method, pathname, body) {
  const call = async (token) =>
    fetch(`${API_BASE}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'x-api-key': API_KEY,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  let res = await call(await accessToken());
  if (res.status === 401) res = await call(await accessToken({ forceRefresh: true }));
  const text = await res.text();
  if (!res.ok) throw new EpsonApiError(`${method} ${pathname} failed (${res.status}): ${text.slice(0, 300)}`, res.status);
  return text ? JSON.parse(text) : {};
}

// Creates a job, uploads the PDF to it and starts printing. Returns the job id.
export async function printPdf(pdf, { jobName, printSettings }) {
  const { jobId, uploadUri } = await api('POST', '/printing/jobs', { jobName, printMode: 'document', printSettings });
  const upload = await fetch(`${uploadUri}&File=1.pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/pdf' },
    body: pdf,
  });
  if (!upload.ok) {
    throw new EpsonApiError(`upload failed (${upload.status}): ${(await upload.text()).slice(0, 300)}`, upload.status);
  }
  await api('POST', `/printing/jobs/${encodeURIComponent(jobId)}/print`);
  return jobId;
}
