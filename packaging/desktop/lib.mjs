// lib.mjs: the pure parts of the TILL desktop shell for Windows and Linux (main.mjs), kept free of
// Electron so node:test can hold them to the contract of packaging/macos/TillApp.swift.
//
// Everything here mirrors a Swift function of the same purpose, named in each comment. Nothing reads
// the network; the few functions that touch the disk take the path they read.

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse as parsePath } from 'node:path';

// --- language (Swift: `german`, `L`) ----------------------------------------------------------------

/** German when the first preferred language is German, as TillApp.swift decides it. */
export function isGerman(preferredLanguages) {
  const first = Array.isArray(preferredLanguages) && preferredLanguages.length > 0 ? String(preferredLanguages[0]) : 'de';
  return first.toLowerCase().startsWith('de');
}

// --- configuration (Swift: `LaunchConfig`) ----------------------------------------------------------

/** `~` and `~/...` expanded against `home`, as NSString.expandingTildeInPath does. */
export function expandTilde(path, home = homedir()) {
  if (path === '~') return home;
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(home, path.slice(2));
  return path;
}

/** The default log file for the platform: the Mac app's `~/Library/Logs/TILL.log`, and its peers. */
export function defaultLogFile(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'darwin') return join(home, 'Library', 'Logs', 'TILL.log');
  if (platform === 'win32') return join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'TILL', 'TILL.log');
  return join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'TILL', 'TILL.log');
}

/** The config file: `TILL_APP_CONFIG` (a throwaway test install), else `~/.till/app.json`. */
export function configPath(env = process.env, home = homedir()) {
  return env.TILL_APP_CONFIG ? expandTilde(env.TILL_APP_CONFIG, home) : join(home, '.till', 'app.json');
}

/**
 * The launch configuration, with the same keys and defaults as the Mac app: `command` (none), `port`
 * 8788, `supportDir` `~/.till`, `logFile` per platform. A missing or unreadable file, or a key of the
 * wrong type, leaves the default in place.
 */
export function parseConfig(text, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  const config = {
    command: null,
    port: 8788,
    supportDir: join(home, '.till'),
    logFile: defaultLogFile(platform, env, home),
  };
  let json;
  try {
    json = typeof text === 'string' ? JSON.parse(text) : null;
  } catch {
    return config;
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return config;
  if (typeof json.command === 'string' && json.command !== '') config.command = expandTilde(json.command, home);
  if (Number.isInteger(json.port) && json.port >= 1 && json.port <= 65535) config.port = json.port;
  if (typeof json.supportDir === 'string' && json.supportDir !== '') config.supportDir = expandTilde(json.supportDir, home);
  if (typeof json.logFile === 'string' && json.logFile !== '') config.logFile = expandTilde(json.logFile, home);
  return config;
}

export function loadConfig({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  let text = null;
  try {
    text = readFileSync(configPath(env, home), 'utf8');
  } catch {
    text = null;
  }
  return parseConfig(text, { platform, env, home });
}

export function baseUrl(config) {
  return `http://127.0.0.1:${config.port}`;
}

// --- the key file (Swift: `readStudioKey`) ----------------------------------------------------------

/**
 * The Studio key from `<support dir>/studio.key`, on the same terms `till up` reads it: a plain file
 * (never a symlink), owner-only and owned by this user on POSIX (Windows reports synthetic mode bits,
 * so there the profile's ACLs decide, as in src/api/studio-key-store.ts), base64url of at least 43
 * characters. Anything else is no key.
 */
export function readStudioKey(supportDir, platform = process.platform) {
  const file = join(supportDir, 'studio.key');
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return null;
    if (platform !== 'win32') {
      if ((st.mode & 0o077) !== 0) return null;
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    }
    const key = readFileSync(file, 'utf8').trim();
    if (key.length < 43 || !/^[A-Za-z0-9_-]+$/.test(key)) return null;
    return key;
  } catch {
    return null;
  }
}

// --- the lock (Swift: `LiveLock`, `readLiveLock`, `isAlive`) ----------------------------------------

/** Is the pid alive? `kill(pid, 0)` probes; EPERM means alive but another user's, as in Swift. */
export function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e && e.code === 'EPERM';
  }
}

/** The lock's text read as the Swift app reads it: pid and startedAt, and only for OUR port. */
export function parseLock(text, port) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    return null;
  }
  if (json === null || typeof json !== 'object') return null;
  if (!Number.isInteger(json.pid) || !Number.isInteger(json.port) || json.port !== port) return null;
  if (typeof json.startedAt !== 'string') return null;
  return { pid: json.pid, startedAt: json.startedAt };
}

/** What `<support dir>/up.lock` says about a LIVE `till up` on our port, or null. */
export function readLiveLock(config, alive = isAlive) {
  let text;
  try {
    text = readFileSync(join(config.supportDir, 'up.lock'), 'utf8');
  } catch {
    return null;
  }
  const lock = parseLock(text, config.port);
  return lock !== null && alive(lock.pid) ? lock : null;
}

// --- tickets and the server proof (Swift: `deriveTicket`, `proveServer`) ----------------------------

export function base64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function hmacSha256(key, message) {
  return createHmac('sha256', Buffer.from(key, 'utf8')).update(message, 'utf8').digest();
}

export function randomNonce() {
  return base64url(randomBytes(18));
}

export function instanceId(lock) {
  return `${lock.pid}.${lock.startedAt}`;
}

/**
 * A one-time ticket for the `till up` named by `lock`, exactly as TillApp.swift and `deriveTicket` in
 * src/api/studio-devices.ts compute it:
 * `d.<issuedAt ms>.<nonce>.<HMAC-SHA256(key, "till-studio-ticket\n<pid>.<startedAt>\n<issuedAt>\n<nonce>")>`.
 */
export function deriveTicket(key, lock, issuedAt = Date.now(), nonce = randomNonce()) {
  const mac = hmacSha256(key, `till-studio-ticket\n${instanceId(lock)}\n${issuedAt}\n${nonce}`);
  return `d.${issuedAt}.${nonce}.${base64url(mac)}`;
}

/** The proof the server must answer a nonce with (`proofMessage` in src/api/studio-devices.ts). */
export function expectedProof(key, lock, nonce) {
  return base64url(hmacSha256(key, `till-studio-server\n${instanceId(lock)}\n${nonce}`));
}

/** Compare without an early exit, as the Swift loop does. */
export function proofMatches(proof, expected) {
  if (typeof proof !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(proof, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) {
    timingSafeEqual(b, b); // spend the same work, then say no
    return false;
  }
  return timingSafeEqual(a, b);
}

// --- navigation (Swift: `isStudio`, `decidePolicyFor`) ----------------------------------------------

/** Is this URL the Studio this app serves: http on the loopback, our port? */
export function isStudioUrl(url, port) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:') return false;
  if (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') return false;
  return Number(u.port) === port;
}

/**
 * What the window does with a navigation to `url`, the Swift policy as a value:
 *   'restart'  the app's own till-app://restart button;
 *   'studio'   our Studio (still proved before a page-initiated load is let through);
 *   'external' http(s) and mailto go to the system browser or mail program;
 *   'inline'   about:, blob:, data: stay (the app's own messages and the Studio's in-page files);
 *   'block'    everything else (file:, custom app schemes) is never handed to the operating system.
 */
export function classifyNavigation(url, port) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'block';
  }
  const scheme = u.protocol.replace(/:$/, '').toLowerCase();
  if (scheme === 'till-app') return u.hostname === 'restart' ? 'restart' : 'block';
  if (scheme === 'http' || scheme === 'https') return isStudioUrl(url, port) ? 'studio' : 'external';
  if (scheme === 'mailto') return 'external';
  if (scheme === 'about' || scheme === 'blob' || scheme === 'data') return 'inline';
  return 'block';
}

/**
 * The links to an agent app the Studio may ask for (`tillAgent`, the owner's answer of 26.12.2026), and nothing else: each
 * opens the app with a question filled in, the person sends it there. One parameter, the question, percent-coded.
 * The same list stands in TillApp.swift and in app/src/app/agent/agentApp.ts.
 */
export const AGENT_LINKS = Object.freeze(['claude://claude.ai/new?q=', 'claude-cli://open?q=', 'codex://threads/new?prompt=', 'cursor://anysphere.cursor-deeplink/prompt?text=']);
const AGENT_LINK_MAX = 13_000;

/** Is this address one of those links, whole and with its question only? */
export function isAgentLink(address) {
  if (typeof address !== 'string' || address.length > AGENT_LINK_MAX) return false;
  const start = AGENT_LINKS.find((s) => address.startsWith(s));
  return start !== undefined && /^(?:[A-Za-z0-9_.!~*'()-]|%[0-9A-Fa-f]{2})+$/.test(address.slice(start.length));
}

/** May a message from this frame reach the app? Only the main frame of our own Studio origin. */
export function isTrustedSender({ isMainFrame, url }, port) {
  return isMainFrame === true && isStudioUrl(url, port) && new URL(url).hostname === '127.0.0.1';
}

// --- listeners on the port (Swift: `listenerPids`) --------------------------------------------------

/** `lsof -t` output: one pid per line. */
export function parseLsofPids(text) {
  return String(text)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .map(Number);
}

/** `ss -Hltnp` output: the pids listening on exactly 127.0.0.1:<port>. */
export function parseSsPids(text, port) {
  const pids = [];
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    if (!cols.includes(`127.0.0.1:${port}`)) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) pids.push(Number(m[1]));
  }
  return [...new Set(pids)];
}

/** `netstat -ano -p TCP` output (Windows): the pids LISTENING on exactly 127.0.0.1:<port>. */
export function parseNetstatPids(text, port) {
  const pids = [];
  for (const line of String(text).split(/\r?\n/)) {
    const cols = line.trim().split(/\s+/);
    // Proto  Local Address  Foreign Address  State  PID
    if (cols.length < 5 || cols[0].toUpperCase() !== 'TCP') continue;
    if (cols[1] !== `127.0.0.1:${port}`) continue;
    if (cols[3].toUpperCase() !== 'LISTENING') continue;
    if (/^\d+$/.test(cols[4])) pids.push(Number(cols[4]));
  }
  return [...new Set(pids)];
}

// --- downloads (Swift: `decideDestinationUsing`) ----------------------------------------------------

/** `name`, or `name 2.ext`, `name 3.ext` ... in `folder`: the first that does not exist yet. */
export function uniqueDownloadPath(folder, suggested, exists = existsSync) {
  const { name, ext } = parsePath(String(suggested).split(/[\\/]/).pop() || 'download');
  let target = join(folder, `${name}${ext}`);
  for (let n = 2; exists(target); n++) target = join(folder, `${name} ${n}${ext}`);
  return target;
}

// --- child processes started by the server ----------------------------------------------------------

/**
 * Was this Electron binary started as a plain Node child by the server it hosts? The server spawns
 * `process.execPath` for a few helpers, some with a scrubbed environment that drops
 * ELECTRON_RUN_AS_NODE; Electron then starts as the app with Node's arguments. Such a launch must end
 * at once rather than open a window or poke the running instance.
 */
export function looksLikeNodeChildArgv(argv) {
  return argv.slice(1).some((a) =>
    a === '-e' || a === '--eval' || a === '-p' || a === '--print' || a === '--permission' ||
    a.startsWith('--input-type') || a.startsWith('--allow-fs-') || a.startsWith('--max-old-space-size'));
}

// --- messages the app shows itself (Swift: `showMessage`) -------------------------------------------

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function messageHtml(title, body, action = null) {
  const button = action ? `<p><a href="till-app://restart">${escapeHtml(action)}</a></p>` : '';
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<title>TILL</title><style>
  html,body{height:100%;margin:0}
  body{display:flex;align-items:center;justify-content:center;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;
       background:#faf8f4;color:#1f1d1a}
  @media (prefers-color-scheme: dark){body{background:#161513;color:#ece8e1}}
  main{max-width:32rem;padding:24px}
  h1{font-size:22px;font-weight:600;margin:0 0 8px}
  p{margin:0 0 12px;opacity:.75}
  a{color:inherit}
</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p>${button}</main></body></html>`;
}

/** POSIX single-quote, for `exec <command>` through a login shell (Swift: `shellQuote`). */
export function shellQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
