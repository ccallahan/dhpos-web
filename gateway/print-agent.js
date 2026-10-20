// Print agent: DHPOS "prints" by writing plain text to a file in its data
// directory. This watches for that file, moves it into a spool directory as
// soon as DHPOS has finished writing it, renders it to a PDF and sends it to
// an Epson Connect printer.
//
// The desktop is shared, so a printout carries no user of its own. It goes to
// the printer of whoever last used the desktop (as recorded by the gateway),
// and falls back to the default printer an admin picked.
//
// Spooled jobs survive restarts and are retried until they print, so nothing
// is lost while the printer is offline or not yet connected.

import fs from 'node:fs';
import path from 'node:path';
import {
  EpsonApiError,
  NotConnectedError,
  PRINTER_DIR,
  configured,
  loadActiveUser,
  loadRouting,
  loadTokens,
  printPdf,
} from './epson.js';

const WATCH_FILE = process.env.PRINT_WATCH_FILE || '/data/dhpos/WLSDFKJN.DRY';
const SPOOL_DIR = path.join(PRINTER_DIR, 'spool');
const SENT_DIR = path.join(PRINTER_DIR, 'sent');
const FAILED_DIR = path.join(PRINTER_DIR, 'failed');
const POLL_MS = 500;
// How long the file must stay unchanged before it counts as complete.
const SETTLE_MS = Number(process.env.PRINT_SETTLE_MS || 1500);
const MAX_RETRY_MS = 5 * 60 * 1000;
const KEEP_SENT_DAYS = 30;

const PAPER_POINTS = {
  ps_letter: [612, 792],
  ps_legal: [612, 1008],
  ps_a4: [595, 842],
  ps_a5: [420, 595],
};

const printSettings = {
  paperSize: 'ps_letter',
  paperType: 'pt_plainpaper',
  borderless: false,
  printQuality: 'normal',
  paperSource: 'auto',
  colorMode: 'mono',
  copies: 1,
  ...(process.env.EPSON_PAPER_SIZE ? { paperSize: process.env.EPSON_PAPER_SIZE } : {}),
  ...JSON.parse(process.env.EPSON_PRINT_SETTINGS || '{}'),
};

const log = (msg) => console.log(`[print-agent] ${msg}`);

// ---------------------------------------------------------------- text -> PDF

// Upper half of code page 437, the character set DHPOS writes in.
const CP437_HIGH =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀' +
  'αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■ ';

// Courier in WinAnsi covers Latin-1; box-drawing characters become ASCII art.
function winAnsiByte(ch) {
  const code = ch.codePointAt(0);
  if (code >= 0x20 && code < 0x7f) return code;
  if (code >= 0xa0 && code <= 0xff) return code;
  if (code >= 0x2500 && code <= 0x257f) {
    if ('─━═'.includes(ch)) return 0x2d; // -
    if ('│┃║'.includes(ch)) return 0x7c; // |
    return 0x2b; // +
  }
  return 0x3f; // ?
}

function textToLines(buf, cols) {
  let text = '';
  for (const byte of buf) text += byte >= 0x80 ? CP437_HIGH[byte - 0x80] : String.fromCharCode(byte);
  const pages = [[]];
  for (const raw of text.replace(/\x1a.*$/s, '').replace(/\r\n?/g, '\n').split(/(\f)|\n/)) {
    if (raw === '\f') {
      pages.push([]);
      continue;
    }
    if (raw === undefined) continue;
    let line = '';
    for (const ch of raw) {
      if (ch === '\t') line += ' '.repeat(8 - (line.length % 8));
      else if (ch >= ' ') line += ch; // other control characters are printer commands
    }
    line = line.trimEnd();
    do {
      pages.at(-1).push(line.slice(0, cols));
      line = line.slice(cols);
    } while (line);
  }
  // A trailing newline or form feed should not produce a blank page or line.
  while (pages.length > 1 && pages.at(-1).every((l) => !l)) pages.pop();
  return pages;
}

function pdfString(line) {
  const bytes = [];
  for (const ch of line) {
    const b = winAnsiByte(ch);
    if (b === 0x28 || b === 0x29 || b === 0x5c) bytes.push(0x5c); // escape ( ) \
    bytes.push(b);
  }
  return Buffer.from(bytes).toString('latin1');
}

function renderPdf(buf) {
  const [width, height] = PAPER_POINTS[printSettings.paperSize] || PAPER_POINTS.ps_letter;
  const margin = 36;
  const fontSize = 10;
  const leading = 12;
  const cols = Math.floor((width - 2 * margin) / (fontSize * 0.6));
  const rows = Math.floor((height - 2 * margin) / leading);

  const pages = [];
  for (const formPage of textToLines(buf, cols)) {
    for (let i = 0; i === 0 || i < formPage.length; i += rows) pages.push(formPage.slice(i, i + rows));
  }

  // Objects: 1 catalog, 2 page tree, 3 font, then a page and its content per page.
  const objects = [];
  const pageIds = pages.map((_, i) => 4 + 2 * i);
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`;
  objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Courier /Encoding /WinAnsiEncoding >>';
  pages.forEach((lines, i) => {
    const content =
      `BT /F1 ${fontSize} Tf ${leading} TL ${margin} ${height - margin - fontSize} Td\n` +
      lines.map((line) => `(${pdfString(line)}) '`).join('\n').replace(/^\((.*)\) '/, '($1) Tj') +
      '\nET';
    objects[pageIds[i]] =
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] ` +
      `/Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[i] + 1} 0 R >>`;
    objects[pageIds[i] + 1] = `<< /Length ${Buffer.byteLength(content, 'latin1')} >>\nstream\n${content}\nendstream`;
  });

  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let id = 1; id < objects.length; id++) {
    offsets[id] = Buffer.byteLength(out, 'latin1');
    out += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id++) out += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ---------------------------------------------------------------- watching

let lastSeen = null; // { size, mtimeMs, since }

// Moves the print file into the spool once it has stopped changing.
function claimPrintFile() {
  let stat;
  try {
    stat = fs.statSync(WATCH_FILE);
  } catch {
    lastSeen = null;
    return;
  }
  const now = Date.now();
  if (!lastSeen || lastSeen.size !== stat.size || lastSeen.mtimeMs !== stat.mtimeMs) {
    lastSeen = { size: stat.size, mtimeMs: stat.mtimeMs, since: now };
    return;
  }
  if (now - lastSeen.since < SETTLE_MS) return;
  lastSeen = null;
  if (stat.size === 0) return fs.rmSync(WATCH_FILE, { force: true });
  const userId = activeUserId();
  const name = `${new Date().toISOString().replace(/[:.]/g, '-')}${userId ? `--${userId}` : ''}.txt`;
  fs.renameSync(WATCH_FILE, path.join(SPOOL_DIR, name));
  log(`queued ${name} (${stat.size} bytes)`);
  kick();
}

function activeUserId() {
  try {
    const userId = loadActiveUser()?.userId;
    return /^[A-Za-z0-9_-]+$/.test(userId || '') ? userId : null;
  } catch (err) {
    log(`could not read the active user: ${err.message}`);
    return null;
  }
}

// ---------------------------------------------------------------- printing

let busy = false;
let retryAt = 0;
let retryDelay = 0;
// Jobs already reported as waiting for a printer connection, to log each once.
const waitingForConnection = new Set();

function jobName(file) {
  return `DHPOS${file.replace(/\D/g, '').slice(0, 17)}`;
}

// The user a spooled job was printed by, from its name: <timestamp>--<user id>.txt.
// Jobs spooled before there were users have none.
function jobUserId(file) {
  return /--([A-Za-z0-9_-]+)\.txt$/.exec(file)?.[1] || null;
}

// Whose printers to try for a job, in order: the user who printed it, then
// the default printer. Only users with a connection count.
function printerCandidates(file) {
  const ids = [jobUserId(file), loadRouting().defaultUserId];
  return [...new Set(ids.filter(Boolean))].filter((id) => {
    try {
      return Boolean(loadTokens(id)?.refreshToken);
    } catch {
      return false;
    }
  });
}

function ownerName(userId) {
  try {
    return loadTokens(userId)?.userName || userId;
  } catch {
    return userId;
  }
}

// Prints on the first candidate printer that is connected.
async function printJob(file, pdf) {
  for (const userId of printerCandidates(file)) {
    try {
      const jobId = await printPdf(userId, pdf, { jobName: jobName(file), printSettings });
      return { jobId, userId };
    } catch (err) {
      // The connection expired just now; try the next printer.
      if (err instanceof NotConnectedError) continue;
      throw err;
    }
  }
  throw new NotConnectedError(
    jobUserId(file) ? 'Neither the printing user nor the default printer is connected.' : 'No default printer connected.',
  );
}

async function printSpool() {
  const files = fs.readdirSync(SPOOL_DIR).filter((f) => f.endsWith('.txt')).sort();
  for (const file of files) {
    const spooled = path.join(SPOOL_DIR, file);
    try {
      const { jobId, userId } = await printJob(file, renderPdf(fs.readFileSync(spooled)));
      fs.renameSync(spooled, path.join(SENT_DIR, file));
      log(`printed ${file} on ${ownerName(userId)}'s printer (job ${jobId})`);
      retryDelay = 0;
      waitingForConnection.delete(file);
    } catch (err) {
      if (err instanceof NotConnectedError) {
        // Leave it queued, but don't hold up jobs for other users' printers.
        // Checking costs nothing (no network), so a new connection is noticed
        // on the next pass.
        if (!waitingForConnection.has(file)) log(`${file} is waiting: ${err.message} Connect a printer on /account.`);
        waitingForConnection.add(file);
        continue;
      } else if (err instanceof EpsonApiError && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status)) {
        // The request itself was refused; retrying the same job won't help.
        fs.renameSync(spooled, path.join(FAILED_DIR, file));
        waitingForConnection.delete(file);
        log(`gave up on ${file}: ${err.message}`);
        continue;
      } else {
        log(`printing ${file} failed, will retry: ${err.message}`);
      }
      retryDelay = Math.min(Math.max(retryDelay * 2, 5000), MAX_RETRY_MS);
      retryAt = Date.now() + retryDelay;
      return;
    }
  }
}

function kick() {
  if (busy || Date.now() < retryAt) return;
  busy = true;
  printSpool()
    .catch((err) => log(`spool error: ${err.message}`))
    .finally(() => {
      busy = false;
    });
}

function pruneSent() {
  const cutoff = Date.now() - KEEP_SENT_DAYS * 24 * 3600 * 1000;
  for (const file of fs.readdirSync(SENT_DIR)) {
    const full = path.join(SENT_DIR, file);
    if (fs.statSync(full).mtimeMs < cutoff) fs.rmSync(full, { force: true });
  }
}

// ---------------------------------------------------------------- main

if (process.argv[2] === '--render') {
  // Debugging aid: node print-agent.js --render input.txt > out.pdf
  process.stdout.write(renderPdf(fs.readFileSync(process.argv[3])));
} else if (!configured) {
  log('EPSON_CLIENT_ID, EPSON_CLIENT_SECRET and EPSON_API_KEY are not all set; printing is off.');
  // Stay up so supervisord doesn't restart us in a loop.
  setInterval(() => {}, 1 << 30);
} else {
  for (const dir of [SPOOL_DIR, SENT_DIR, FAILED_DIR]) fs.mkdirSync(dir, { recursive: true });
  log(`watching ${WATCH_FILE}, paper ${printSettings.paperSize}`);
  setInterval(() => {
    try {
      claimPrintFile();
    } catch (err) {
      log(`could not claim ${WATCH_FILE}: ${err.message}`);
    }
  }, POLL_MS);
  // Picks up jobs left from before a restart, retries, and a newly connected printer.
  setInterval(kick, 5000);
  setInterval(pruneSent, 24 * 3600 * 1000).unref();
  pruneSent();
  kick();
}

for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
