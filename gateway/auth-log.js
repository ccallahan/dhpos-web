// Authentication log, shared by the gateway and the print agent.
//
// One JSON object per line in AUTH_DIR/auth-log.jsonl. Lines are short and
// written with O_APPEND, so the two processes can append without locking.

import fs from 'node:fs';
import path from 'node:path';

const AUTH_DIR = process.env.AUTH_DIR || '/data/auth';
const LOG_FILE = path.join(AUTH_DIR, 'auth-log.jsonl');

// Records an event. `user` is a user record (or null for anonymous events
// such as a failed sign-in); `detail` is a short free-form string.
export function logEvent(event, { user = null, ip = null, detail = null, source = 'gateway' } = {}) {
  const entry = {
    at: new Date().toISOString(),
    event,
    userId: user?.id || null,
    userName: user?.name || null,
    ip,
    detail,
  };
  const who = user ? ` "${user.name}"` : '';
  const from = ip ? ` from ${ip}` : '';
  console.log(`[${source}] ${event}${who}${from}${detail ? `: ${detail}` : ''}`);
  try {
    fs.mkdirSync(AUTH_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(LOG_FILE, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (err) {
    console.error(`[${source}] could not write the auth log: ${err.message}`);
  }
}

function readLines() {
  try {
    return fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return [];
  }
}

// Newest first, optionally only one user's events.
export function readEvents({ userId = null, limit = 200 } = {}) {
  const out = [];
  const lines = readLines();
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    let entry;
    try {
      entry = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!userId || entry.userId === userId) out.push(entry);
  }
  return out;
}

// Keeps the newest `maxLines` events. Run once at gateway startup.
export function trimLog(maxLines) {
  const lines = readLines();
  if (lines.length <= maxLines) return;
  const tmp = `${LOG_FILE}.tmp`;
  fs.writeFileSync(tmp, `${lines.slice(-maxLines).join('\n')}\n`, { mode: 0o600 });
  fs.renameSync(tmp, LOG_FILE);
}
