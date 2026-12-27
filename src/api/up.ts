/**
 * `till up` (M00): ONE loopback process that is the whole product for a human.
 *
 * `till serve` (D23) hosts `/mcp` alone: no REST face, no GUI, and no tick source for the G01/A12/
 * A15/A33 cadences. `till up` is `till serve` PLUS the three things that make TILL reachable by its
 * own personas without a terminal:
 *
 *   1. it serves the BUILT Studio (static files) at `/`, so there is no Vite and no second terminal;
 *   2. it mounts the REST twins (`/api/:action`) beside `/mcp`, behind the SAME localhost guard
 *      (`createLocalHttpRouter({ rest: true })`), which is the shipped form of the dev bridge, and
 *      both faces hand the human seat only to the Studio it serves, through the Studio key;
 *   3. it runs the in-process scheduler tick (US-M00.4) so "recurring" does not mean "recurring
 *      whenever an agent happens to poke the tick".
 *
 * IT ADDS NOTHING TO THE TRUST STORY. The bind policy is `till serve`'s, imported verbatim: loopback
 * only, the same `TILL_EXPOSE_LEDGER_UNAUTHENTICATED` escape hatch with the same loud banner, and the
 * same refusal to fall back to a random port (a moving URL breaks bookmarks and the mcpb config). It
 * opens no outbound socket (the E07 posture extends to the new process). Any SERVED deployment goes
 * through M01, not here.
 *
 * SINGLE INSTANCE. A second `till up` detects the first through the advisory lock (`up-lock.ts`),
 * prints its URL, opens the browser at it and exits without starting a second scheduler.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { existsSync, lstatSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join, normalize, extname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';

import { makeApiDeps, SHADOW_TIDY_AFTER_MS } from './mcp.js';
import { PreUpgradeBackupError } from '../core/store/pre-upgrade-backup.js';
import { resolveEbicsRuntime, type HostEbicsPorts } from './host-runtime.js';
import { resolveOutboundHostPorts } from './outbound-host-ports.js';
import { takeOverSealedPeriods } from '../core/vat/keptTakeOver.js';
import { startShopDailySweep, sweepShopAtStart } from '../core/shop/retention.js';
import { createBankActivationOffload, createBankSyncOffload, isSharableDbPath, type BankSyncRunner } from './bank-sync-offload.js';
import { reclaimDeadSyncLeases } from '../core/banking/ebics/index.js';
import type { ApiDeps } from './registry.js';
import type { LocalFileGrant } from '../core/files/index.js';
import { createLocalHttpRouter, MCP_PATH, pathnameOf } from './local-http.js';
import { resolveServedMode, type ServedModeConfig } from './served-mode.js';
import { rejectNonLocal } from './local-guard.js';
import { studioTicketLink } from './session.js';
import { openStudioKeyStore, readStudioKeyFile, studioKeyPath, type StudioKeySource } from './studio-key-store.js';
import { deriveTicket, instanceIdOf, openStudioDeviceRegistry, type StudioDeviceRegistry } from './studio-devices.js';
import { doorHostKey } from './studio-door.js';
import { adoptBook, forgetBook, probeBook } from './book-adopt.js';
import {
  isBindablePort,
  invalidPortRefusal,
  isLoopbackBindHost,
  nonLoopbackRefusal,
  nonLoopbackWarning,
  normalizeBindHostForUrl,
  DEFAULT_PORT,
  EXPOSE_ENV,
} from './serve.js';
import { err } from '../core/result.js';
import type { ParentHold } from '../core/store/hold.js';
import type { RepairMemory, RepairRun } from '../core/releases/repairState.js';
import { shadowTidy } from '../core/payroll/inhouse/shadowStore.js';
import { MEMORY_DB, resolveBackupDir, resolveSupportDir, type AdoptedBookUnavailable } from './db-path.js';
import { setAdoptedBookUnavailable, setDeliveryRuntime, resetDeliveryRuntime } from './runtime-state.js';
import { createScheduler, resolveTickMs, type Scheduler } from './scheduler.js';
import { acquireLock, releaseLock, type AcquireResult, type UpLock } from './up-lock.js';
import { readLocalPresence } from './agent-presence.js';
import { bookHasEntries } from './releases-actions.js';
import type { ReleaseFeedPort } from '../core/releases/updateCheck.js';
import { seedSeen } from '../core/releases/whatsNew.js';
import { TILL_PACKAGE_VERSION } from '../core/version.js';
import { startStallClock } from './stall-clock.js';
import { createRepairHost } from './repair-install-host.js';

import type { SqliteStore } from '../core/store/sqlite-store.js';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Where the built Studio lives. THREE candidates, in order, and the first that exists wins:
 *
 *   1. `TILL_STUDIO_DIR`, an explicit override (tests, and an operator who vendored it elsewhere);
 *   2. `dist/studio`, the VENDORED location a packaging step copies `app/dist` into (this file
 *      compiles to `dist/api/up.js`, so `dist/studio` is one directory up and over);
 *   3. `app/dist`, the repo-checkout location `npm --prefix app run build` writes.
 *
 * The package-layout call M00 §9 left owner-gated is answered (beta launch plan P0.1, 30.09.2026):
 * VENDORED. `prepack` runs `scripts/vendor-studio.mjs --build`, so a packed tarball carries
 * `dist/studio` and the Docker image already did. The resolver still serves whichever is present, so
 * a checkout works off `app/dist` without a pack. When NEITHER exists, `till up` still starts and
 * serves the API faces; a GET for the Studio returns `STUDIO_NOT_BUILT`, naming both ways out.
 */
export function resolveStudioDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = env.TILL_STUDIO_DIR?.trim();
  const candidates = [
    ...(override !== undefined && override !== '' ? [override] : []),
    resolve(here, '..', 'studio'),
    resolve(here, '..', '..', 'app', 'dist'),
  ];
  return candidates.find((dir) => existsSync(join(dir, 'index.html'))) ?? null;
}

/**
 * What a Studio GET answers when no build was found. Since the beta (P0.1) the npm package VENDORS
 * the Studio into `dist/studio` at `prepack`, so an npm install that lands here is an older or broken
 * package, and the old advice ("npm --prefix app run build") was a command an installed package
 * cannot run: it has no `app/`. Both ways out are named, the checkout one and the package one.
 */
export const STUDIO_NOT_BUILT = [
  'The Studio is not built into this install.',
  'Installed from npm: reinstall a release that ships it (npm install -g tillbooks@beta).',
  'From a checkout: npm run setup, then npm run build:all.',
  'Or set TILL_STUDIO_DIR to a built Studio.',
].join('\n');

/** A small, sufficient content-type table for a Vite build's asset kinds. */
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Serve one GET from the built Studio, with an SPA fallback to `index.html` for a route the router
 * does not own (react-router owns the client paths). Returns true when it answered.
 *
 * PATH TRAVERSAL is refused: the requested path is normalised and rejoined under `studioDir`, and a
 * resolved target that escapes the directory falls back to `index.html` rather than reading it.
 *
 * The files are served AS BUILT. The shell carries no Studio key, in any mode (critic R3-B2): the key
 * reaches the browser only through the link `startUp` prints and opens.
 */
export async function serveStudio(req: IncomingMessage, res: ServerResponse, studioDir: string): Promise<boolean> {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const pathname = pathnameOf(req);

  // Map the URL path onto a file. A directory or `/` serves index.html; anything with an extension is
  // a concrete asset; a client route (no extension) falls back to index.html so a deep link loads.
  const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
  let target = join(studioDir, rel);
  if (!target.startsWith(resolve(studioDir))) target = join(studioDir, 'index.html');

  let filePath = target;
  const hasExt = extname(pathname) !== '';
  if (!hasExt || pathname === '/' || pathname.endsWith('/')) {
    filePath = join(studioDir, 'index.html');
  } else {
    try {
      const s = await stat(target);
      if (s.isDirectory()) filePath = join(studioDir, 'index.html');
    } catch {
      // A missing asset with an extension is a genuine 404 (not an SPA route).
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return true;
    }
  }

  let body: Buffer;
  try {
    body = await readFile(filePath);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return true;
  }
  const type = CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream';
  // The shell is never cached (critic H1/M1): every load of the Studio must come from the process on
  // the port now, so a window always runs the code the live `till up` serves. Hashed assets may cache.
  const isShell = filePath.endsWith('index.html');
  res.writeHead(200, { 'content-type': type, ...(isShell ? { 'cache-control': 'no-store' } : {}) });
  res.end(req.method === 'HEAD' ? undefined : body);
  return true;
}

/**
 * The URL as it may be WRITTEN anywhere (a log line, a non-terminal banner): the fragment, which
 * carries a one-time ticket (`/#t=`) or, from the dev bridge, a key (`/#k=`), is cut. A log file is
 * not owner-only, and a ticket is a credential until it is spent.
 */
export function redactStudioLink(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/**
 * What the openers below touch outside this process. Overridable so a suite records every command line
 * they would run instead of opening a browser (`test/api/up-open-argv.test.mjs`).
 */
export interface OpenerPorts {
  platform: NodeJS.Platform;
  spawn: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
  /** Where a handoff file may be written, in order (a fresh owner-only directory inside the first that takes it). */
  handoffDirs: readonly string[];
  /** How long a handoff file lives before it is removed. */
  handoffTtlMs: number;
}

/** A browser that is still starting reads the handoff file late; half a minute covers a cold start. */
export const HANDOFF_TTL_MS = 30_000;
/** How often `till up` looks at the upgrade hold file (D263 unit 3). */
const HOLD_POLL_MS = 1000;
/** How often a held `till up` repeats that it is held. */
const HELD_LOG_EVERY_MS = 60_000;
const HELD_LOG_LINE =
  'till up: the book is HELD by an upgrade: reads work, writes are refused. The way out is `till-server upgrade` finishing, or `till-server rollback`.';

/** How long a closing `till up` lets running requests end before it cuts the connections that still hang. */
export const DRAIN_MS = 10_000;

/** The prefix of a handoff directory, so a later open can sweep one an exited process left behind. */
export const HANDOFF_DIR_PREFIX = 'till-open-';

/**
 * Where the handoff page goes. On Linux the HOME directory first (critic r1 F1): Ubuntu's default
 * Firefox and Chromium are snaps with a private `/tmp`, so a page there opens as "file not found",
 * while the snap `home` interface reads a non-hidden directory under `$HOME` (which is why the
 * directory name has no leading dot). The page lives there for seconds, owner-only.
 */
function defaultHandoffDirs(platform: NodeJS.Platform): string[] {
  if (platform !== 'linux') return [tmpdir()];
  // `homedir()` throws with no HOME and no passwd entry (critic r1 nit 1): the second `till up` must
  // still open the Studio and exit 0, so a missing home only drops that choice.
  let home = '';
  try {
    home = homedir();
  } catch {
    home = '';
  }
  return home === '' ? [tmpdir()] : [home, tmpdir()];
}

function defaultOpenerPorts(): OpenerPorts {
  const platform = process.platform;
  return { platform, spawn, handoffDirs: defaultHandoffDirs(platform), handoffTtlMs: HANDOFF_TTL_MS };
}

/**
 * Run the platform's opener on `target` (a URL or a `file:` URL). THE ONE PLACE an opener gets a
 * command line, so the one place that guarantees no fragment rides on it (D162 point 3): an argument
 * is readable by every account on the machine through `ps` or `/proc/<pid>/cmdline`, and a browser
 * the opener cold-starts keeps it in ITS command line for as long as it runs.
 */
function spawnOpener(target: string, log: (line: string) => void, ports: OpenerPorts, shown?: string): void {
  const bare = redactStudioLink(target);
  // Windows: `rundll32 url.dll,FileProtocolHandler` hands the target to the shell as ONE argument, where
  // `cmd /c start` would re-parse it and split a path at a `&` (critic r1 F2).
  const cmd = ports.platform === 'darwin' ? 'open' : ports.platform === 'win32' ? 'rundll32' : 'xdg-open';
  const args = ports.platform === 'win32' ? ['url.dll,FileProtocolHandler', bare] : [bare];
  // The log names what the person can open: the http base, never a handoff page that is about to go.
  const failed = () => log(`till up: could not open a browser automatically. TILL is at ${shown ?? bare}.`);
  try {
    const child = ports.spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', failed);
    child.unref();
  } catch {
    failed();
  }
}

/**
 * Open the default browser at `url`, best-effort. A launch failure is never fatal: the URL is logged.
 * The fragment is CUT before the command line is built (it may carry a ticket or a key): a Studio link
 * that must keep its ticket goes through `openStudioLink`.
 */
export function openBrowser(url: string, log: (line: string) => void = () => {}, ports: OpenerPorts = defaultOpenerPorts()): void {
  spawnOpener(url, log, ports);
}

/** The one file a handoff directory holds. */
const HANDOFF_FILE = 'open-till.html';

/**
 * The exact name `mkdtempSync(join(base, HANDOFF_DIR_PREFIX))` makes: the prefix and six characters
 * from libuv's `[A-Za-z0-9]` alphabet. A name of any other shape is not ours (critic r1 F1: on Linux
 * the base is `$HOME`, where a person's own `~/till-open-banking` lives).
 */
const HANDOFF_DIR_SHAPE = /^till-open-[A-Za-z0-9]{6}$/;

/**
 * Remove a handoff directory WITHOUT recursion: unlink the page, then `rmdir`. A directory that holds
 * anything else fails the `rmdir` and stays, so nothing but what `writeHandoff` wrote is ever deleted.
 */
function removeHandoffDir(dir: string): void {
  try {
    unlinkSync(join(dir, HANDOFF_FILE));
  } catch {
    // already gone, or never written
  }
  try {
    rmdirSync(dir);
  } catch {
    // not empty (not ours to empty), or already gone
  }
}

/**
 * Remove handoff directories of ours older than their lifetime: a process that exited early (the
 * second `till up`, which redirects and exits) left them. Runs before every handoff and at start.
 * Only a directory `writeHandoff` could have made is touched (critic r1 F1): a mkdtemp-shaped name,
 * a real directory (never a symlink) this account owns, holding nothing but the page, itself a plain
 * file. Anything else is left alone, whatever its age.
 */
export function sweepStudioHandoffs(ports: Pick<OpenerPorts, 'handoffDirs' | 'handoffTtlMs'> = defaultOpenerPorts()): void {
  const uid = process.getuid?.();
  for (const base of ports.handoffDirs) {
    let names: string[];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!HANDOFF_DIR_SHAPE.test(name)) continue;
      const dir = join(base, name);
      try {
        const st = lstatSync(dir);
        if (!st.isDirectory() || (uid !== undefined && st.uid !== uid)) continue;
        if (Date.now() - st.mtimeMs <= ports.handoffTtlMs) continue;
        const inside = readdirSync(dir);
        if (inside.length > 1 || (inside.length === 1 && inside[0] !== HANDOFF_FILE)) continue;
        if (inside.length === 1 && !lstatSync(join(dir, HANDOFF_FILE)).isFile()) continue;
        removeHandoffDir(dir);
      } catch {
        // another process swept it first, or it is not ours to touch
      }
    }
  }
}

/**
 * Write a page that forwards to `link`, owner-only, and return its `file:` URL; null when it could not
 * be written anywhere. The directory is a fresh `mkdtemp` (0700) and the file 0600, so another account
 * cannot read the ticket, and both are removed after `handoffTtlMs` (or by a later sweep, when this
 * process exits first). `link` already passed `STUDIO_LINK_SHAPE`, so it cannot close the script.
 *
 * Known limit: the page opens in the `.html` handler, which is usually but not always the default web
 * browser. A handler that is not a browser shows the page, not the Studio; the person still has the
 * terminal link, and the ticket in the page is single-use and short-lived (D166).
 */
function writeHandoff(link: string, ports: OpenerPorts): string | null {
  sweepStudioHandoffs(ports);
  for (const base of ports.handoffDirs) {
    let dir: string | null = null;
    try {
      dir = mkdtempSync(join(base, HANDOFF_DIR_PREFIX));
      const file = join(dir, HANDOFF_FILE);
      writeFileSync(
        file,
        `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>TILL</title>` +
          `<script>location.replace(${JSON.stringify(link)})</script>\n`,
        { mode: 0o600, flag: 'wx' },
      );
      const made = dir;
      setTimeout(() => removeHandoffDir(made), ports.handoffTtlMs).unref();
      return pathToFileURL(file).href;
    } catch {
      if (dir !== null) removeHandoffDir(dir);
    }
  }
  return null;
}

/** The shape of a Studio link (`studioTicketLink`): http(s), a host, a port, `#t=` (or the dev bridge's `#k=`), base64url. */
const STUDIO_LINK_SHAPE = /^https?:\/\/[A-Za-z0-9.:[\]-]+\/#[tk]=[A-Za-z0-9_.-]+$/;

/**
 * Open a Studio link (it carries a one-time ticket, D166) through the operating system WITHOUT the
 * ticket ever reaching a command line (D162 point 3), on every platform and every fallback:
 *
 *   - macOS: the link goes to `osascript` on stdin (`open location`);
 *   - elsewhere, and when `osascript` cannot start: the opener gets the `file:` URL of an owner-only
 *     handoff page that forwards to the link (`writeHandoff`);
 *   - when no handoff can be written, or the link is not ours: the bare URL, and the tab pairs itself
 *     or shows how to get in.
 *
 * Best-effort, never fatal.
 */
export function openStudioLink(url: string, log: (line: string) => void = () => {}, ports: OpenerPorts = defaultOpenerPorts()): void {
  // Anything not shaped like our link is embedded in no script and no page, whatever produced it.
  if (!STUDIO_LINK_SHAPE.test(url)) {
    spawnOpener(url, log, ports);
    return;
  }
  // Once only: a failed `osascript` may report through more than one path.
  let handed = false;
  const handOver = () => {
    if (handed) return;
    handed = true;
    spawnOpener(writeHandoff(url, ports) ?? url, log, ports, redactStudioLink(url));
  };
  if (ports.platform !== 'darwin') {
    handOver();
    return;
  }
  try {
    const child = ports.spawn('/usr/bin/osascript', ['-'], { stdio: ['pipe', 'ignore', 'ignore'], detached: true });
    child.on('error', handOver);
    child.stdin?.on('error', () => {}); // an osascript that died first must not crash the host with EPIPE
    child.stdin?.end(`open location "${url}"\n`);
    child.unref();
  } catch {
    handOver();
  }
}

/**
 * O01 §2e: WHERE THE INSTALLER OF A REPAIR IS WIRED IN AT ALL. Only a local TILL (no proxy between the person and
 * this process), on a book that is there and is a file a second connection can open, that the guard started (which can
 * switch it, `up-guard.ts`), and not under the desktop app (which starts and stops its own server). One false and
 * the port stays absent: `repair_install_start` answers `unavailable` and nothing ever installs by itself.
 */
export function repairHostWanted(at: { local: boolean; bookAvailable: boolean; bookIsAFile: boolean; canStopItself: boolean; supervised: boolean }): boolean {
  return at.local && at.bookAvailable && at.bookIsAFile && at.canStopItself && !at.supervised;
}

/**
 * N02 (D183, critic F6): the local-file grant `till up` hands its faces and its scheduler, or none. Only a
 * LOCAL instance (not served) bound to LOOPBACK reads receipts by path: a served caller sits across a
 * proxy, and a LAN bind (opted into with TILL_EXPOSE_LEDGER_UNAUTHENTICATED) is reachable by any peer.
 */
export function localFileGrantFor(opts: { served: boolean; host: string; home: string }): LocalFileGrant | undefined {
  if (opts.served || !isLoopbackBindHost(opts.host)) return undefined;
  return { home: opts.home };
}

export interface UpOptions {
  dbPath?: string;
  host?: string;
  port?: number;
  supportDir?: string;
  studioDir?: string | null;
  /** Open the browser once bound. Defaults to true; the CLI turns it off with `--no-open`. */
  open?: boolean;
  /** The scheduler tick interval in ms, already resolved. Defaults to `resolveTickMs()`. */
  tickMs?: number;
  /** Permit a non-loopback bind. Defaults to the `till serve` env rule. */
  allowNonLoopback?: boolean;
  /** M01: served-mode config. Defaults to `resolveServedMode()` (env, throws on misconfiguration). */
  servedMode?: ServedModeConfig;
  /** N02: the home folder `~/` expands to for `sourcePath` and the Belegeingang. Defaults to `os.homedir()`; suites inject one. */
  homeDir?: string;
  /**
   * D142: the ports module the sync worker builds its wire from, instead of the live-wire recipe. For
   * the suites (a slow synthetic bank behind the worker); production leaves it unset.
   */
  bankSyncPorts?: { portsModule: string; portsOptions?: unknown };
  /**
   * How a URL is opened through the operating system: the browser at start, and the D166 reopen.
   * Defaults to `openBrowser`. Suites pass a recorder so no real browser opens.
   */
  openUrl?: (url: string) => void;
  /**
   * Print the Studio link (with its one-time ticket) in the start banner. Defaults to FALSE, the safe
   * side; the CLI passes true only when stderr is a terminal (D166): a banner in a log file
   * (`~/Library/Logs/TILL.log`, a launcher's log) would keep a live credential in a file that is not
   * owner-only. Off, the banner names the bare URL.
   */
  announceStudioLink?: boolean;
  /**
   * D166 point 8: how this process restarts itself after the Studio adopted an existing book
   * (`POST /studio/adopt-book`), so the next start opens it. Called once, after the answer is out.
   * The CLI passes it (`bin/till.mjs`: exit 75 under TILL.app, else a detached successor); without
   * it the door refuses an adopt with `restart_unavailable` and records nothing.
   */
  onRestartRequested?: () => void;
  /**
   * D166 point 8 (critic F1/F2): `dbPath` is the ADOPTED book (`resolveDbChoice` source `adopted`).
   * Then a failed open does not stop `till up`: it starts on an in-memory book and reports the adopted
   * book unavailable (`unopenable`). `unavailable` says `resolveDbChoice` already found it unavailable,
   * and why: `missing` (the file is gone) or `unopenable` (it is there but holds no ledger, e.g. 0 bytes,
   * critic R4-L1/R5-L1), so the Studio shows the sentence that fits.
   */
  adoptedBook?: { path: string; unavailable?: AdoptedBookUnavailable['reason'] };
  /**
   * O01 §2e: the guard of this process (`up-guard.ts`), which can switch to a repair: its memory, and what takes a fetched,
   * proven version. Without it no installer is wired in, so an embedder or a suite never installs a repair by itself.
   */
  repair?: { memory: RepairMemory; handOver: (run: RepairRun, book: { path: string; backupDir: string; supportDir: string }) => boolean };
  /** Who asks npm about versions, for the update check and before a repair installs. The suites pass a pretend one. */
  releaseFeed?: ReleaseFeedPort;
  /** O01 §2e: another TILL started this one and holds it until `UpHandle.release` (`up-guard.ts`). */
  parentHold?: ParentHold;
  /**
   * O01 §2e: start even when the lock file cannot be written (a full disk), and say so. Only the guard asks for it, for the
   * TILL it opens again after a switch that did not work; every other start fails with `LockNotWrittenError`.
   */
  withoutLock?: boolean;
  /** How long `close` lets running requests end. Defaults to `DRAIN_MS`; the suites pass a short one. */
  drainMs?: number;
  log?: (line: string) => void;
}

export interface UpHandle {
  server: Server;
  store: SqliteStore;
  scheduler: Scheduler;
  url: string;
  /**
   * The link the person opens the Studio through: `url` plus `/#t=<one-time ticket>` (D166; the key
   * itself is never in a link). The fragment never reaches
   * a server, which is how the key reaches the browser and nothing else (critic R3-B2).
   */
  studioUrl: string;
  studioServed: boolean;
  /**
   * The Studio key at start. In process only: the caller that started `till up` already holds the
   * store, so handing it the key grants nothing new. Tests use it to act as the Studio over HTTP.
   * After a rotation (D166) the live key is `studioKeys.current()`.
   */
  studioKey: string;
  /** The live key source the faces read on every request (D166). */
  studioKeys: StudioKeySource;
  /** The paired browsers (D166 layer 2). */
  studioDevices: StudioDeviceRegistry;
  /** The book this process really opened: `:memory:` for the stand-in of an adopted book that is not reachable. */
  bookPath: string;
  /**
   * O01 §2e: the TILL that started this one lets go (`UpOptions.parentHold`): writes are open and the start work that waited
   * runs now, once. `run` is the switch this TILL was started for: its steps go into the audit log. Throws what the start
   * work throws, as an ordinary start would.
   */
  release(run: RepairRun): void;
  /** O01 §2e, a global install: whether the `till` command was moved to this version. */
  commandMoved(moved: boolean): void;
  /**
   * Take no new request, let the running ones end (at most `drainMs`, then their connections are cut), close the book, give
   * the lock back. A second call waits for the first.
   */
  close(): Promise<void>;
  /** End a close that waits for a running request now: its connection is cut. For a second Ctrl-C. */
  cut(): void;
}

/** The lock file could not be written (a full disk, a folder nobody may write). Nothing was opened. */
export class LockNotWrittenError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'LockNotWrittenError';
  }
}

/**
 * The Studio link a live `till up` can be reopened through, for a SECOND `till up` (the redirect): the
 * holder's URL with a one-time ticket DERIVED from the owner-only key file for exactly that process
 * (its pid and start time, from the lock). The key itself never goes into a link (D166), and the lock
 * `till mcp` reads carries neither. Null when the support directory holds no trustworthy key: the
 * redirect then opens the bare URL and the tab repairs itself.
 */
export function readStudioLink(supportDir: string, holder: Pick<UpLock, 'url' | 'pid' | 'startedAt'>): string | null {
  const key = readStudioKeyFile(supportDir);
  return key === null ? null : studioTicketLink(holder.url, deriveTicket(key, instanceIdOf(holder.pid, holder.startedAt)));
}

/**
 * The result of starting `till up`: either it BOUND (a full handle), or a live instance already
 * holds the lock and this call is a REDIRECT (the caller prints the URL, opens the browser, exits 0).
 */
export type UpResult =
  | ({ started: true } & UpHandle)
  | { started: false; holder: UpLock };

/**
 * Start `till up`. Resolves once the listener is bound (or immediately, on the redirect path). The
 * bind checks run FIRST, exactly as `till serve`, so a refused run neither binds a socket nor leaves
 * a database behind.
 */
/** Is a process with this pid alive? `EPERM` means it exists but is not ours: alive. */
export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function startUp(opts: UpOptions = {}): Promise<UpResult> {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? DEFAULT_PORT;
  const log = opts.log ?? ((line: string) => console.error(line));
  const supportDir = opts.supportDir ?? resolveSupportDir();
  // D361: the stall clock's watcher, started before the first command (`stall-clock.ts`).
  startStallClock();

  // M01: resolve served mode before anything opens; `resolveServedMode` throws the refusal on a
  // misconfiguration (fail closed). Unset env means local mode, so a plain `till up` is unaffected.
  const servedMode = opts.servedMode ?? resolveServedMode();

  // Port before host, so a bad port is never reported as `host:NaN`. Both refuse before anything opens.
  if (!isBindablePort(port)) throw new Error(invalidPortRefusal(port));
  if (!isLoopbackBindHost(host)) {
    const allowed = opts.allowNonLoopback ?? process.env[EXPOSE_ENV] === '1';
    if (!allowed) throw new Error(nonLoopbackRefusal(host, port));
    for (const line of nonLoopbackWarning(host, port)) log(line);
  }

  const authority = normalizeBindHostForUrl(host);
  const startedAt = new Date().toISOString();

  // The single-instance guard, BEFORE the store is opened: a second `till up` must not even touch the
  // database, let alone start a scheduler. A live holder is a redirect; a stale lock is reclaimed. The
  // lock is written with the requested port and rewritten with the BOUND port once listening (they
  // differ only when the caller asked for an ephemeral port, which real fixed-port usage never does).
  // P0.5: the lock names the ledger too, so an agent's `till mcp` can tell whether this Studio has its book open.
  // Written absolute: the reader is another process with its own working directory.
  let lockDbPath: { dbPath?: string } = opts.dbPath !== undefined ? { dbPath: opts.dbPath === ':memory:' ? opts.dbPath : resolve(opts.dbPath) } : {};
  const lock = (boundTo: number): AcquireResult => {
    try {
      return acquireLock(supportDir, { pid: process.pid, host, port: boundTo, url: `http://${authority}:${boundTo}`, startedAt, ...lockDbPath });
    } catch (e) {
      if (opts.withoutLock !== true) throw new LockNotWrittenError(e);
      log(`till up: the lock file cannot be written (${e instanceof Error ? e.message : String(e)}). TILL runs without it: a second start will not find this one.`);
      return { acquired: true };
    }
  };
  const acquired = lock(port);
  if (!acquired.acquired) {
    // The redirect opens the live instance's Studio LINK (its URL plus the persisted key, D166), so a
    // second `till up` lands in a working Studio. Only the returned copy carries it: the lock on disk
    // keeps the bare URL `till mcp` reads.
    const link = readStudioLink(supportDir, acquired.holder);
    return { started: false, holder: link === null ? acquired.holder : { ...acquired.holder, url: link } };
  }

  const studioDir = opts.studioDir === undefined ? resolveStudioDir() : opts.studioDir;
  const studioServed = studioDir !== null;

  // D108: attach the private live bank wire when configured; otherwise EBICS steps degrade honestly.
  // An open the store refuses (a book a newer TILL wrote, `schema_newer_than_runtime`) releases the
  // single-instance lock taken above: nothing is serving, and a lock naming this still-live pid would
  // turn a retry in the same process into a redirect to a server that never started.
  let opened: ReturnType<typeof makeApiDeps>;
  let hostPorts: HostEbicsPorts;
  try {
    hostPorts = await resolveEbicsRuntime();
  } catch (e) {
    releaseLock(supportDir, process.pid);
    throw e;
  }
  // D166 point 8 (critic F1/F2): an ADOPTED book that is missing, or whose open fails, never makes
  // this process open another book and never stops it: it starts on an in-memory book that writes
  // nowhere, runs no cadence, and tells the Studio, which offers "Erneut versuchen", "Anderes
  // Hauptbuch wählen" and "Vergessen und neu beginnen". Any other refused open fails as before.
  let unavailable: AdoptedBookUnavailable | null =
    opts.adoptedBook?.unavailable !== undefined ? { path: opts.adoptedBook.path, reason: opts.adoptedBook.unavailable } : null;
  // The adopted book is PROBED read-only before the writable open, exactly as the door probed it, so a
  // file that is no longer a TILL book this runtime can open (a foreign SQLite, a newer generation, a
  // lost permission) is never written to, not even a WAL header (critic F2).
  if (unavailable === null && opts.adoptedBook !== undefined) {
    const probe = probeBook(opts.adoptedBook.path);
    if (!probe.ok) unavailable = { path: opts.adoptedBook.path, reason: probe.error === 'book_not_found' ? 'missing' : 'unopenable' };
  }
  let dbPath = unavailable === null ? opts.dbPath : MEMORY_DB;
  try {
    opened = makeApiDeps(dbPath, hostPorts, resolveOutboundHostPorts(), opts.parentHold);
  } catch (e) {
    // A refused copy before an upgrade is not an unopenable book: the book is fine and untouched, and
    // the message says what to do. It is never turned into the "not reachable" page.
    if (opts.adoptedBook === undefined || unavailable !== null || e instanceof PreUpgradeBackupError) {
      releaseLock(supportDir, process.pid);
      throw e;
    }
    unavailable = { path: opts.adoptedBook.path, reason: 'unopenable' };
    dbPath = MEMORY_DB;
    log(`till up: the adopted book could not be opened (${e instanceof Error ? e.message.split('\n')[0] : String(e)}); TILL shows what to do.`);
    opened = makeApiDeps(dbPath, hostPorts, resolveOutboundHostPorts(), opts.parentHold);
  }
  if (unavailable !== null) log(`till up: the adopted book is not reachable (${unavailable.reason}): ${unavailable.path}. Nothing is written until it is chosen again or forgotten.`);
  const { store } = opened;
  // D142 critic F2: a process killed mid-sync left its lease; the single-instance lock above proves no
  // other till up runs, so a lease whose holder process is gone is taken over now, not in 15 minutes.
  //
  // THE UPGRADE HOLD (D263 unit 3, `core/store/hold.ts`): every piece of start work below writes, so a
  // process that starts on a HELD book defers all of it until the hold is released (the watch below).
  // Started held, it serves reads and refuses writes; nothing it would do at start runs twice, because
  // nothing ran.
  let stopShopSweep: () => void = () => undefined;
  const startWork = (): void => {
    reclaimDeadSyncLeases(store, isPidAlive);
    // P00 (critic F7, F8): the shop's retention and orphan-credential sweep, once per start, for every workspace.
    sweepShopAtStart(store, { clock: opened.deps.clock, shopChannel: opened.deps.shopChannel, log });
    // Critic R2 m2: and once a day while the server runs.
    stopShopSweep = startShopDailySweep(store, { clock: opened.deps.clock, shopChannel: opened.deps.shopChannel, log });
  };
  let startWorkDone = false;
  const heldByParent = opts.parentHold?.held === true;
  if (!store.isHeld()) {
    startWork();
    startWorkDone = true;
  } else if (!heldByParent) {
    log(HELD_LOG_LINE);
  }
  // D142: `bank_sync` runs in a worker thread on its own connection to the same book, so the Studio
  // keeps answering while the bank wire waits. An in-memory book cannot be shared with a thread; there
  // the verb runs in process, exactly as before.
  //
  // Counted, and refused once this TILL closes: a worker writes on a connection of its own, so one that began while the
  // running requests end would still write after the book was closed here (O01 §2e, a switch starts another TILL then).
  let closing: Promise<void> | null = null;
  let workers = 0;
  const counted =
    (run: BankSyncRunner): BankSyncRunner =>
    async (deps, input) => {
      if (closing !== null) return err('held', { retryable: true, partial: false });
      workers += 1;
      try {
        return await run(deps, input);
      } finally {
        workers -= 1;
      }
    };
  const baseDeps: ApiDeps = isSharableDbPath(dbPath)
    ? {
        ...opened.deps,
        bankSyncRunner: counted(createBankSyncOffload({
          dbPath,
          ...(hostPorts.recipe !== undefined ? { recipe: hostPorts.recipe } : {}),
          ...(opts.bankSyncPorts !== undefined ? opts.bankSyncPorts : {}),
        })),
        // D143 critic F1: the daily activation check's HPB runs in the same kind of worker.
        bankActivationRunner: counted(createBankActivationOffload({
          dbPath,
          ...(hostPorts.recipe !== undefined ? { recipe: hostPorts.recipe } : {}),
          ...(opts.bankSyncPorts !== undefined ? opts.bankSyncPorts : {}),
        })),
      }
    : opened.deps;
  // D166 point 8 (critic N1): while the adopted book is unavailable, the transport dispatch refuses every
  // verb but delivery_status (agent-gate.ts), so nothing writes into the stand-in book.
  const deps: ApiDeps = unavailable === null ? baseDeps : { ...baseDeps, adoptedBookUnavailable: unavailable };
  // Critic L-a: the lock names the book this process actually OPENED (`:memory:` for the stand-in), so
  // `till mcp` and a second `till up` read the truth, not the book that was asked for.
  if (dbPath !== opts.dbPath && dbPath !== undefined) {
    lockDbPath = { dbPath: dbPath === ':memory:' ? dbPath : resolve(dbPath) };
    lock(port);
  }
  // The REST twins are the Studio's own bridge (D25) and the Studio is the human; the MCP face seats
  // every session by the rule in `session.ts`. Until F-08 (2026-09-05) the REST actor was also the MCP
  // face's fallback, so Claude Desktop on `till up` was seated as the Studio and bypassed the A35 dial
  // and the trace. `till up` changes transport, not rights (A24 is untouched).
  // M01: in served mode BOTH faces require and resolve the proxy-attested subject.
  //
  // THE STUDIO KEY (critic probe P6, 2026-10-12; delivery reworked for critic R3-B2 and D166). The
  // human seat used to be granted to a NAME (an MCP client declaring `till-studio`) and, on the REST
  // twins, to any caller at all. It is now granted only to a request carrying the Studio key, or a
  // session token a ticket or a paired device unlocked, checked on both faces (`session.ts`).
  //
  // HOW THE SEAT REACHES THE BROWSER: OUT OF BAND, THROUGH A LINK, never through anything served.
  // Browsers never send a URL fragment to the server, so `http://HOST:PORT/#t=<ticket>` reaches the
  // person's browser and nothing else. The served HTML carries NO credential: the first version wrote
  // the key into the page as a `<meta>` tag, and any local HTTP client (a fetch tool, a browser-driving
  // agent, curl) could GET `/`, read it and issue an invoice as the person with 0 Vorschläge (R3-B2).
  //
  // WHY A REQUEST HEADER AND NOT A COOKIE. Cookies are not isolated by port, so a page on
  // `http://localhost:3000` (any other dev server, any local tool's UI) is SAME-SITE with this one:
  // `SameSite=Strict` still attaches the cookie to its cross-origin `fetch`, the port-agnostic Origin
  // check passes it (`localhost` is local), and a `text/plain` POST needs no preflight, so that page
  // could issue an invoice as the person. The cookie would also be sent to every other server on
  // localhost. A custom header has neither problem: another origin cannot attach one without a CORS
  // preflight, which no face here answers.
  //
  // KEPT BETWEEN LAUNCHES, NEVER IN A LINK (D166, owner decision 14.10.2026). The key is read from (or,
  // on the first start, written to) `<support dir>/studio.key`, owner-only, and links carry one-time
  // tickets instead (`studio-devices.ts`): this host mints one for each link it opens, and TILL.app
  // derives one from the key file for exactly this process. A browser that redeemed a ticket pairs a
  // non-extractable device key, so bookmarks and new tabs unlock by themselves after a restart, and a
  // tab with nothing left asks the door below to reopen the Studio through the operating system. No
  // answer carries the key. Served mode keeps the key in memory: there the proxy-attested subject
  // seats the person and the key seats nobody, so it has no business on disk, and no door is mounted.
  const local = !servedMode.enabled;
  // An agent on `till mcp` is a process of its own on this book: a local Studio reads its presence file beside the
  // lock (`agent-presence.ts`). A served install reads none: there no caller is «dein Agent».
  const openedBook = (store.db as unknown as { name?: unknown }).name;
  if (local && typeof openedBook === 'string') readLocalPresence(store, { supportDir, dbPath: openedBook });
  // N02 (D183): only a LOCAL `till up` may read a receipt by path and watch the Belegeingang folder: not
  // served (a caller across a proxy), and bound to loopback only (critic F6: a LAN bind opted into with
  // TILL_EXPOSE_LEDGER_UNAUTHENTICATED would let any peer read the roots). Otherwise the grant is absent
  // and `sourcePath` refuses `source_path_local_only`.
  const grant = localFileGrantFor({ served: !local, host, home: opts.homeDir ?? homedir() });
  const grantedDeps: ApiDeps = grant === undefined ? deps : { ...deps, localFiles: grant };
  // O01 §2e: the installer of a repair, only where it can be safe: a local TILL on a book file, started by the guard
  // (which can switch it), not under the desktop app. Everywhere else the port is absent and the verbs answer
  // `unavailable`. Building it starts nothing; its first look is after the listener is bound.
  const guard = opts.repair;
  const repairBook = dbPath ?? MEMORY_DB;
  const repairWanted = repairHostWanted({ local, bookAvailable: unavailable === null, bookIsAFile: isSharableDbPath(dbPath), canStopItself: guard !== undefined, supervised: process.env.TILL_SUPERVISED === 'app' });
  const repairHost =
    repairWanted && guard !== undefined && dbPath !== undefined
      ? createRepairHost({
          store,
          supportDir,
          dbPath,
          backupDir: resolveBackupDir(),
          clock: opened.deps.clock,
          ids: opened.deps.ids,
          memory: guard.memory,
          handOver: (run) => closing === null && guard.handOver(run, { path: repairBook, backupDir: resolveBackupDir(), supportDir }),
          workerRunning: () => workers > 0,
          served: !local,
          ...(opts.releaseFeed === undefined ? {} : { releaseFeed: opts.releaseFeed }),
          log,
          listWorkspaceIds: () => (store.db.prepare('SELECT id FROM workspace WHERE archived = 0').all() as { id: string }[]).map((r) => r.id),
        })
      : null;
  // O00 (D199): the install's support folder, where the What's new marker lives.
  const fileDeps: ApiDeps = { ...grantedDeps, supportDir, ...(opts.releaseFeed === undefined ? {} : { releaseFeed: opts.releaseFeed }), ...(repairHost === null ? {} : { repairInstall: repairHost.installer.port, verbSeen: repairHost.verbSeen }) };
  // The What's new baseline is decided once, at the first start that meets this feature (whatsNew.ts).
  // Held (D263 unit 3): seeded on the release, so a version that is rolled back never marks its
  // notes as seen.
  const seedNow = (): void => {
    if (unavailable === null) seedSeen(supportDir, TILL_PACKAGE_VERSION, bookHasEntries(fileDeps));
  };
  let seedPending = !startWorkDone;
  if (!seedPending) seedNow();
  const studioKeys = openStudioKeyStore(supportDir, { persist: local });
  // D166 layer 2: the paired browsers, whose session tokens seat the person like the key does.
  const studioDevices = openStudioDeviceRegistry(supportDir, {
    persist: local,
    key: () => studioKeys.current(),
    instanceId: instanceIdOf(process.pid, startedAt),
  });
  const studioSeat = doorHostKey({ keys: studioKeys, devices: studioDevices });
  const openUrl = opts.openUrl ?? ((target: string) => openStudioLink(target, log));
  // The URL is known only once bound; the door reads it at call time.
  let boundUrl: string | null = null;
  const router = createLocalHttpRouter(fileDeps, {
    rest: true,
    servedMode,
    studioKey: studioSeat,
    ...(local && studioDir !== null
      ? {
          studioDoor: {
            keys: studioKeys,
            devices: studioDevices,
            openStudio: openUrl,
            baseUrl: () => boundUrl,
            // D166 point 8: adopt an existing book from the first-run door, then restart onto it.
            // The open book is named so adopting it again is refused rather than restarting for nothing.
            ...(opts.onRestartRequested !== undefined
              ? {
                  adoptBook: (path: unknown) => adoptBook(supportDir, path, { openPath: dbPath }),
                  forgetBook: () => forgetBook(supportDir),
                  restart: opts.onRestartRequested,
                }
              : {}),
          },
        }
      : {}),
  });

  /** Requests being answered, without the standing streams (a GET of `/mcp`), which end only when their session does. */
  let answering = 0;
  let allAnswered: () => void = () => undefined;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (closing !== null) {
      // An open connection may still ask; nothing new is begun.
      req.resume();
      res.writeHead(503, { 'content-type': 'application/json', connection: 'close' });
      res.end(JSON.stringify({ ok: false, error: 'closing', message: 'TILL is closing or changing its version. Ask again in a moment.' }));
      return;
    }
    if (!(req.method === 'GET' && pathnameOf(req) === MCP_PATH)) {
      answering += 1;
      res.once('close', () => {
        answering -= 1;
        if (answering === 0) allAnswered();
      });
    }
    void router
      .handle(req, res)
      .then(async (handled) => {
        if (handled) return;
        // Not an engine face: serve the built Studio, behind the SAME localhost guard the API faces
        // get (a rebound page must not even read the shell from a non-local Host/Origin).
        const rejection = rejectNonLocal(req);
        if (rejection !== null) {
          res.writeHead(403, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: rejection.error, message: rejection.detail }));
          return;
        }
        if (studioDir !== null && (await serveStudio(req, res, studioDir))) return;
        res.writeHead(studioDir === null ? 501 : 404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(studioDir === null ? STUDIO_NOT_BUILT : 'not found');
      })
      .catch((e) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'up_error', detail: String(e) }));
      });
  });

  try {
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolvePromise();
      });
    });
  } catch (e) {
    await router.closeAll();
    store.close();
    releaseLock(supportDir, process.pid);
    const detail = e instanceof Error ? e.message : String(e);
    const busy = (e as NodeJS.ErrnoException | undefined)?.code === 'EADDRINUSE';
    throw new Error(
      [
        `till up: cannot bind ${host}:${port}. ${detail}`,
        ...(busy
          ? ['', `Port ${port} is already in use. Set TILL_PORT to a free port; till up never moves to a random one.`]
          : []),
      ].join('\n'),
    );
  }

  const address = server.address();
  const boundPort = typeof address === 'object' && address !== null ? address.port : port;
  const url = `http://${authority}:${boundPort}`;
  boundUrl = url;
  // Finalise the lock with the real bound port, so a second `till up` redirects to a URL that dials.
  if (boundPort !== port) {
    lock(boundPort);
  }

  setDeliveryRuntime({ mode: 'up', host, port: boundPort, studioServed });
  setAdoptedBookUnavailable(unavailable);

  // No cadence runs against the stand-in in-memory book of an unavailable adopted one (D166 point 8).
  const scheduler = createScheduler(fileDeps, { intervalMs: opts.tickMs ?? resolveTickMs() });
  if (unavailable === null && startWorkDone) scheduler.start();
  // O01 §2e: what a crash left of a repair's install is finished now, and a `next_start` install begins.
  // Held by the TILL that started this one, it waits for the release: until then the run is that TILL's.
  if (!heldByParent) repairHost?.start();

  // The hold watch: once a second, only when a hold file is configured. On the release it runs the
  // deferred start work once and starts the scheduler (its start-time bank catch-up included); while
  // held it says so every minute, because a hold nobody releases is a book nobody can write to.
  let heldSince = startWorkDone ? 0 : Date.now();
  let lastHeldLog = Date.now();
  let lastStartTry = 0;
  let schedulerStarted = startWorkDone;
  const holdWatch = store.honoursHold()
    ? setInterval(() => {
        const held = store.isHeld();
        if (held) {
          if (heldSince === 0) heldSince = Date.now();
          if (Date.now() - lastHeldLog >= HELD_LOG_EVERY_MS) {
            lastHeldLog = Date.now();
            log(HELD_LOG_LINE);
          }
          return;
        }
        if (heldSince !== 0) {
          heldSince = 0;
          log('till up: the hold is released; writes are open.');
        }
        // The scheduler and the What's new seed start on the first release whatever the start sweeps
        // do; a sweep that threw is retried once a minute until it runs whole (critic r2).
        if (!schedulerStarted) {
          schedulerStarted = true;
          if (seedPending) {
            seedPending = false;
            seedNow();
          }
          if (unavailable === null) scheduler.start();
        }
        if (!startWorkDone && Date.now() - lastStartTry >= (lastStartTry === 0 ? 0 : HELD_LOG_EVERY_MS)) {
          lastStartTry = Date.now();
          try {
            startWork();
            startWorkDone = true;
          } catch (e) {
            log(`till up: start work after the release failed, retrying in a minute: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      }, HOLD_POLL_MS)
    : undefined;
  holdWatch?.unref?.();

  // The link the person opens the Studio through: a ONE-TIME ticket, never the key (D166). The key
  // itself stays in the owner-only file; no link, log line or HTTP response carries it.
  const studioKey = studioKeys.current();
  const studioUrl = local ? studioTicketLink(url, studioDevices.mintTicket()) : url;

  /** Asked twice: a close stops waiting, whether it runs already or comes later. */
  let cutNow: () => void = () => undefined;
  const cutAsked = new Promise<void>((resolve) => (cutNow = resolve));

  /** The way down, once. Each part runs whatever the one before it did: the book is closed and the lock given back. */
  async function shutDown(): Promise<void> {
    if (holdWatch !== undefined) clearInterval(holdWatch);
    scheduler.stop();
    repairHost?.stop();
    stopShopSweep();
    const gone = new Promise<void>((res) => server.close(() => res()));
    let cut: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((res) => {
      cut = setTimeout(res, opts.drainMs ?? DRAIN_MS);
      void cutAsked.then(res);
    });
    try {
      // The answers first (an MCP answer goes over the transport that is closed next), then the transports.
      if (answering > 0) await Promise.race([new Promise<void>((res) => (allAnswered = res)), deadline]);
      await Promise.race([router.closeAll().catch(() => undefined), deadline]);
      // What is left is idle, or a stream whose session is over.
      server.closeIdleConnections();
      const idle = setInterval(() => server.closeIdleConnections(), 50);
      await Promise.race([gone, deadline]);
      clearInterval(idle);
    } finally {
      clearTimeout(cut);
      server.closeAllConnections();
      await gone;
      try {
        store.close();
      } finally {
        releaseLock(supportDir, process.pid);
        resetDeliveryRuntime();
      }
    }
  }
  let released = !heldByParent;
  const handle: UpHandle = {
    server,
    store,
    scheduler,
    url,
    studioUrl,
    studioServed,
    studioKey,
    studioKeys,
    studioDevices,
    bookPath: dbPath ?? MEMORY_DB,
    release(run) {
      if (released) return;
      released = true;
      opts.parentHold?.release();
      // The connection leaves its read-only mode here: the start work below writes past the store's own statements.
      store.isHeld();
      shadowTidy(store, SHADOW_TIDY_AFTER_MS);
      takeOverSealedPeriods(store, { clock: deps.clock, ids: deps.ids });
      startWork();
      seedNow();
      if (unavailable === null) scheduler.start();
      repairHost?.released(run);
      repairHost?.start();
    },
    commandMoved: (moved) => repairHost?.installer.commandMoved(moved),
    close: () => (closing ??= shutDown()),
    cut: cutNow,
  };

  if (studioServed) {
    log(
      opts.announceStudioLink !== true
        ? `till up: the Studio is at ${url} (its key is kept owner-only in ${studioKeyPath(supportDir)})`
        : `till up: open the Studio through ${studioUrl}`,
    );
  }
  // A handoff page a redirecting `till up` left behind (it exits before its timer) goes now.
  if (local) sweepStudioHandoffs();
  if (opts.open !== false) openUrl(studioUrl);

  return { started: true, ...handle };
}
