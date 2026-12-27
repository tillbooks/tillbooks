/**
 * O01 small notice (owner, 15.12.2026): IS A NEWER TILL OUT, AND DOES IT CHANGE THE BOOK FORMAT?
 *
 * A notice only. Nothing here updates, reverts or touches a book: it reads two small documents from the npm
 * registry and remembers the answer in the install's support folder (`<supportDir>/update-check.json`), never
 * in the book.
 *
 * WHEN IT ASKS. Only when the workspace setting `releases.update_check` is `on`; with `ask` (the default, until
 * a person answers the Studio's first-start question) and with `off` nothing leaves the machine. At most once per
 * `releases.update_interval` (D276: `daily` by default, `6h` or `weekly`): the attempt is written BEFORE the request,
 * so a request that fails or hangs still counts as the interval's. A person's «Jetzt suchen» (`force`) asks at once,
 * but never twice within `UPDATE_FORCE_MIN_MS`.
 *
 * THE CHANNEL. A pre-release install (`1.0.0-beta.10`) compares against the npm dist-tag `beta`, a release
 * against `latest`: a beta person is offered the next beta, a stable person never a beta.
 *
 * THE BOOK FORMAT. A release declares its book generation in its package.json (`till.bookGeneration`, held equal
 * to `SCHEMA_GENERATION` by `test/releases/update-check.test.mjs`), and npm keeps that field in the version
 * document. A target whose generation is higher than this build's opens the book into a format this build can no
 * longer read: the card says so. A target that declares none (every release before this one) or a document that
 * cannot be read says so too: the warning fails toward showing.
 *
 * A SECURITY REPAIR (US-O01.7). A release also declares the newest version that repaired a security hole
 * (`till.securityVersion`, from the release notes). When that is newer than this install, the answer says
 * `security: true`, also when the version on offer is a later one without a repair of its own. A release that declares
 * none, or a document that cannot be read, never claims it.
 *
 * A WARNING ABOUT A PUBLISHED VERSION (§2d, `versionWarning.ts`). The first request asks for npm's list of all TILL
 * versions: it names the channels and carries the publisher's warnings. The question is the same for every install and
 * every company, whatever `releases.warnings` says; the running version is looked up in the answer here, so the request
 * does not name it. `releases.warnings` = `off` hides the warnings of that company and changes nothing that is asked
 * (two critics, 24.12.2026: two kinds of request over one shared cache silenced a warning or asked too often).
 */

import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeDirectoryDurably, writeFileDurably } from '../store/sqlite-store.js';
import { noteConnectionUse } from '../egress/connections.js';
import { compareVersions, isVersion } from './notes.js';
import { cleanWarnings, warningFor, warningsOf, type VersionWarning } from './versionWarning.js';
import { fixedPattern } from '../text/pattern.js';

export const UPDATE_CHECK_FILE = 'update-check.json';
export const UPDATE_CHECK_SETTING = 'releases.update_check';
export const UPDATE_SKIP_PREF = 'releases.skipped_version';
/** D276: how often TILL asks while it runs (workspace setting, `daily` by default). */
export const UPDATE_INTERVAL_SETTING = 'releases.update_interval';
export type UpdateInterval = 'daily' | '6h' | 'weekly';
const HOUR_MS = 60 * 60 * 1000;
export const UPDATE_INTERVALS: Readonly<Record<UpdateInterval, number>> = { daily: 24 * HOUR_MS, '6h': 6 * HOUR_MS, weekly: 7 * 24 * HOUR_MS };
/** The default interval: at most one request a day. */
export const UPDATE_CHECK_INTERVAL_MS = UPDATE_INTERVALS.daily;
/** A forced check («Jetzt suchen») still waits this long after the last attempt, so a held key cannot flood npm. */
export const UPDATE_FORCE_MIN_MS = 30 * 1000;

/** The interval a setting value names; anything unknown reads as the default (`daily`). */
export function updateIntervalOf(value: unknown): UpdateInterval {
  return value === '6h' || value === 'weekly' ? value : 'daily';
}
/** How long one registry request may take before it counts as failed. */
export const UPDATE_FETCH_TIMEOUT_MS = 8000;

export const NPM_PACKAGE = 'tillbooks';
/** npm's list of all published versions: the channels and, per version, the publisher's warning. */
export const VERSION_LIST_URL = `https://registry.npmjs.org/${NPM_PACKAGE}`;
/** npm's short form of that list (about 1 kB a version, no README); a registry that does not know it sends the long one. */
const VERSION_LIST_ACCEPT = 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8';
export function versionDocUrl(version: string): string {
  return `https://registry.npmjs.org/${NPM_PACKAGE}/${encodeURIComponent(version)}`;
}
/**
 * The release notes of one version: its GitHub release page on the public repo. Chosen over the CHANGELOG
 * because it is the one page per version that the release pipeline publishes with the npm package, so the
 * link always names exactly the version the card offers.
 */
export function releaseNotesUrl(version: string): string {
  return `https://github.com/tillbooks/tillbooks/releases/tag/v${encodeURIComponent(version)}`;
}

export type UpdateCheckSetting = 'ask' | 'on' | 'off';
export type UpdateChannel = 'beta' | 'latest';
export type FormatChange = true | false | 'unknown';

/** The registry reader, injected so a suite never reaches the network. Throws on any failure. */
export interface ReleaseFeedPort {
  getJson(url: string, timeoutMs: number): Promise<unknown>;
}

/** The child that asks: reads the address, the timeout and the form it accepts from its arguments, prints the answer body. */
const FETCH_CHILD = `
const [url, ms, accept] = process.argv.slice(1);
fetch(url, { headers: { accept }, redirect: 'error', signal: AbortSignal.timeout(Number(ms)) })
  .then(async (res) => { if (!res.ok) { process.exitCode = 2; return; } process.stdout.write(await res.text()); })
  .catch(() => { process.exitCode = 3; });
`;

/** The largest answer read: a version document is a few kilobytes, the version list about 1 kB a version. */
const MAX_ANSWER_BYTES = 2 * 1024 * 1024;

/**
 * The shipped reader. The request runs in a child `node` process, like the other connections a person sets up
 * (the settlement source, the shop), so the standing socket count of this process stays about THIS process, and
 * the note to the egress indicator (E07, `core/egress/connections.ts`) is the first statement, before the child
 * starts. Only the public registry address goes to the child; it gets no environment but the proxy settings.
 */
export const fetchReleaseFeed: ReleaseFeedPort = {
  async getJson(url, timeoutMs) {
    noteConnectionUse('updates', url);
    const body = await new Promise<string>((resolve, reject) => {
      execFile(
        process.execPath,
        ['--input-type=commonjs', '-e', FETCH_CHILD, url, String(timeoutMs), url === VERSION_LIST_URL ? VERSION_LIST_ACCEPT : 'application/json'],
        { timeout: timeoutMs + 5000, maxBuffer: MAX_ANSWER_BYTES, env: proxyEnv() },
        (error, stdout) => (error === null ? resolve(String(stdout)) : reject(error)),
      );
    });
    return JSON.parse(body) as unknown;
  },
};

function proxyEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ['PATH', 'HTTPS_PROXY', 'https_proxy', 'NO_PROXY', 'no_proxy', 'NODE_EXTRA_CA_CERTS']) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

export interface UpdateCache {
  readonly installed: string;
  readonly channel: UpdateChannel;
  /** When the last request STARTED (the throttle reads this). */
  readonly attemptedAt: string;
  /** When the last request answered, or null when it failed. */
  readonly checkedAt: string | null;
  readonly latest: string | null;
  /** The target's declared book generation, or null when it declares none or could not be read. */
  readonly bookGeneration: number | null;
  /** The newest version with a security repair the target declares, or null. */
  readonly securityVersion: string | null;
  /** The publisher's warnings by version, cleaned (`versionWarning.ts`); empty when there are none or none were read. */
  readonly warnings: Readonly<Record<string, string>>;
  /** When npm's list of versions, with its warnings, last answered; null when it never did. */
  readonly warningsCheckedAt: string | null;
}

export interface UpdateStatus {
  readonly installed: string;
  readonly channel: UpdateChannel;
  readonly latest: string | null;
  readonly newer: boolean;
  readonly formatChange: FormatChange;
  /** True when the way to `latest` holds a security repair this install lacks. */
  readonly security: boolean;
  /** The publisher's warning about the version that runs, or null. */
  readonly warning: VersionWarning | null;
  /** The publisher's warning about `latest`, or null: then `latest` is no clean way out. */
  readonly latestWarning: VersionWarning | null;
  /** When the warnings were last read from npm, or null: then no warning means nobody looked, not that there is none. */
  readonly warningsCheckedAt: string | null;
  readonly releaseNotesUrl: string | null;
  /** The line that updates this install, or null when this install has no honest one (TILL.app, a pinned or git runtime). */
  readonly command: string | null;
  readonly installKind: InstallKind;
  readonly checkedAt: string | null;
  /** When the last request started, or null when none was made for this install. */
  readonly attemptedAt: string | null;
  /** True when the last request did not answer (offline, npm down): `checkedAt` is then the last success. */
  readonly lastCheckFailed: boolean;
  readonly interval: UpdateInterval;
  readonly setting: UpdateCheckSetting;
}

export function channelOf(installed: string): UpdateChannel {
  return /^\d+\.\d+\.\d+-/.test(installed) ? 'beta' : 'latest';
}

/** How this copy of TILL was started: from npx's cache, from `npm install -g`, or from anything else. */
export type InstallKind = 'npx' | 'global' | 'other';

/**
 * Which kind of install a package path belongs to. An npx run lives under `_npx` in npm's cache; a global
 * install under `lib/node_modules/tillbooks` (`npm/node_modules/tillbooks` on Windows). Everything else
 * (TILL.app's bundled payload, a git checkout, a pinned runtime, a .mcpb) has no npm line that updates IT.
 */
export function installKindOf(modulePath: string): InstallKind {
  const p = modulePath.replace(/\\/g, '/');
  if (p.includes('/_npx/')) return 'npx';
  if (fixedPattern(`/(?:lib|npm)/node_modules/${NPM_PACKAGE}/`).test(p)) return 'global';
  return 'other';
}

/** The install kind of the running copy, read from where this very module was loaded from. */
export function runningInstallKind(): InstallKind {
  try {
    return installKindOf(fileURLToPath(import.meta.url));
  } catch {
    return 'other';
  }
}

/** The line that updates an install of this kind, or null when no npm line would update THAT copy. */
export function updateCommand(channel: UpdateChannel, kind: InstallKind): string | null {
  if (kind === 'npx') return `npx -y ${NPM_PACKAGE}@${channel} up`;
  if (kind === 'global') return `npm install -g ${NPM_PACKAGE}@${channel}`;
  return null;
}

export function cachePath(supportDir: string): string {
  return join(supportDir, UPDATE_CHECK_FILE);
}

export function readUpdateCache(supportDir: string | undefined): UpdateCache | null {
  if (supportDir === undefined) return null;
  try {
    const raw = JSON.parse(readFileSync(cachePath(supportDir), 'utf8')) as Record<string, unknown>;
    const { installed, channel, attemptedAt, checkedAt, latest } = raw;
    if (typeof installed !== 'string' || (channel !== 'beta' && channel !== 'latest') || typeof attemptedAt !== 'string') return null;
    return {
      installed,
      channel,
      attemptedAt,
      checkedAt: typeof checkedAt === 'string' ? checkedAt : null,
      latest: isVersion(latest) ? latest : null,
      bookGeneration: generationOf(raw.bookGeneration),
      securityVersion: isVersion(raw.securityVersion) ? raw.securityVersion : null,
      warnings: cleanWarnings(raw.warnings),
      warningsCheckedAt: typeof raw.warningsCheckedAt === 'string' ? raw.warningsCheckedAt : null,
    };
  } catch {
    return null;
  }
}

export function writeUpdateCache(supportDir: string, cache: UpdateCache): void {
  makeDirectoryDurably(supportDir);
  writeFileDurably(cachePath(supportDir), `${JSON.stringify(cache, null, 2)}\n`);
}

function generationOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
}

/** The book generation a version document declares (`till.bookGeneration`), or null. */
export function declaredGeneration(doc: unknown): number | null {
  if (typeof doc !== 'object' || doc === null) return null;
  const till = (doc as { till?: unknown }).till;
  if (typeof till !== 'object' || till === null) return null;
  return generationOf((till as { bookGeneration?: unknown }).bookGeneration);
}

/** The newest version with a security repair a version document declares (`till.securityVersion`), or null. */
export function declaredSecurityVersion(doc: unknown): string | null {
  const till = (doc as { till?: { securityVersion?: unknown } | null } | null)?.till;
  return isVersion(till?.securityVersion) ? till.securityVersion : null;
}

/** true: the target writes a newer book format; 'unknown': it declares none or it could not be read. */
export function formatChangeOf(targetGeneration: number | null, ownGeneration: number): FormatChange {
  if (targetGeneration === null) return 'unknown';
  return targetGeneration > ownGeneration;
}

/** Whether a cached answer still belongs to this install and is younger than the interval (a day by default). */
export function isFresh(cache: UpdateCache | null, installed: string, now: string, intervalMs: number = UPDATE_CHECK_INTERVAL_MS): boolean {
  if (cache === null || cache.installed !== installed || cache.channel !== channelOf(installed)) return false;
  const age = Date.parse(now) - Date.parse(cache.attemptedAt);
  return Number.isFinite(age) && age >= 0 && age < intervalMs;
}

/** The answer, from the cache alone. Never reaches the network. */
export function updateStatus(input: { installed: string; setting: UpdateCheckSetting; cache: UpdateCache | null; ownGeneration: number; installKind?: InstallKind; interval?: UpdateInterval; warnings?: boolean }): UpdateStatus {
  const channel = channelOf(input.installed);
  const installKind = input.installKind ?? runningInstallKind();
  const base = { installed: input.installed, channel, installKind, command: updateCommand(channel, installKind), setting: input.setting, interval: input.interval ?? 'daily' };
  const cache = input.cache;
  // The warnings name their version, so they hold for this copy also when another version of TILL on this computer
  // asked (an agent's own TILL reads what the Studio's looked up), and right after an update.
  const warned = input.setting === 'on' && input.warnings !== false && cache !== null && cache.warningsCheckedAt !== null ? cache : null;
  const warning = warned === null ? null : warningFor(warned.warnings, input.installed);
  const warningsCheckedAt = warned?.warningsCheckedAt ?? null;
  const usable = input.setting === 'on' && cache !== null && cache.installed === input.installed && cache.channel === channel;
  if (!usable) return { ...base, latest: null, newer: false, formatChange: false, security: false, warning, latestWarning: null, warningsCheckedAt, releaseNotesUrl: null, checkedAt: null, attemptedAt: null, lastCheckFailed: false };
  const latest = cache.latest;
  const newer = latest !== null && isVersion(input.installed) && compareVersions(latest, input.installed) > 0;
  return {
    ...base,
    latest,
    newer,
    formatChange: newer ? formatChangeOf(cache.bookGeneration, input.ownGeneration) : false,
    security: newer && cache.securityVersion !== null && compareVersions(cache.securityVersion, input.installed) > 0,
    warning,
    latestWarning: newer && latest !== null && warned !== null ? warningFor(warned.warnings, latest) : null,
    warningsCheckedAt,
    releaseNotesUrl: newer && latest !== null ? releaseNotesUrl(latest) : null,
    checkedAt: cache.checkedAt,
    attemptedAt: cache.attemptedAt,
    // The success writes `checkedAt` equal to the attempt's start; any other value means the last attempt failed.
    lastCheckFailed: cache.checkedAt !== cache.attemptedAt,
  };
}

/** What npm says about a repair right before it is installed: the checksum it publishes, or why it is not installed. */
export type RepairWord = { ok: true; integrity: string } | { ok: false; reason: 'no_answer' | 'withdrawn' | 'no_checksum' };

/**
 * ASK NPM NOW whether `version` is still what the publisher offers, whatever the interval says, and remember the answer. The
 * remembered answer may be a week old, and taking a version back (a warning on it, the channel's tag moved) is the
 * publisher's only brake: so an install never rests on memory. `no_answer` says nothing about the version.
 */
export async function askAboutRepair(input: { installed: string; version: string; supportDir: string; now: string; feed: ReleaseFeedPort }): Promise<RepairWord> {
  const answers = new Map<string, unknown>();
  const feed: ReleaseFeedPort = {
    async getJson(url, timeoutMs) {
      const answer = await input.feed.getJson(url, timeoutMs);
      answers.set(url, answer);
      return answer;
    },
  };
  await refreshUpdateCache({ installed: input.installed, setting: 'on', supportDir: input.supportDir, now: input.now, feed, intervalMs: 0 });
  const list = answers.get(VERSION_LIST_URL) as { 'dist-tags'?: Record<string, unknown> | null; versions?: Record<string, { deprecated?: unknown } | null> } | null | undefined;
  if (list === undefined || warningsOf(list) === null) return { ok: false, reason: 'no_answer' };
  const entry = list?.versions?.[input.version];
  if (typeof entry !== 'object' || entry === null || list?.['dist-tags']?.[channelOf(input.installed)] !== input.version) return { ok: false, reason: 'withdrawn' };
  // Any mark counts here, also one that holds nothing to read: a clean version carries none.
  if (entry.deprecated !== undefined && entry.deprecated !== false && entry.deprecated !== '') return { ok: false, reason: 'withdrawn' };
  const doc = answers.get(versionDocUrl(input.version)) as { dist?: { integrity?: unknown } | null } | null | undefined;
  if (doc === undefined) return { ok: false, reason: 'no_answer' };
  const integrity = doc?.dist?.integrity;
  return typeof integrity === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity) ? { ok: true, integrity } : { ok: false, reason: 'no_checksum' };
}

/** Whether the person's skipped version hides the notice: only that version or an older one does. */
export function hiddenBySkip(latest: string | null, skipped: string | null | undefined): boolean {
  if (latest === null || typeof skipped !== 'string' || !isVersion(skipped)) return false;
  return compareVersions(latest, skipped) <= 0;
}

/**
 * Ask the registry when the setting allows it and the interval's request is still open (or `force`, a person's
 * «Jetzt suchen», and the last attempt is older than `UPDATE_FORCE_MIN_MS`), then remember the answer.
 * Returns whether a request was made. Never throws: a failure keeps the earlier answer of this install, if any, and counts as the interval's request.
 */
export async function refreshUpdateCache(input: {
  installed: string;
  setting: UpdateCheckSetting;
  supportDir: string | undefined;
  now: string;
  feed: ReleaseFeedPort;
  intervalMs?: number;
  force?: boolean;
}): Promise<boolean> {
  if (input.setting !== 'on' || input.supportDir === undefined || !isVersion(input.installed)) return false;
  const supportDir = input.supportDir;
  const previous = readUpdateCache(supportDir);
  const windowMs = input.force === true ? UPDATE_FORCE_MIN_MS : (input.intervalMs ?? UPDATE_CHECK_INTERVAL_MS);
  if (isFresh(previous, input.installed, input.now, windowMs)) return false;
  const channel = channelOf(input.installed);
  // A failed request must not erase a good earlier answer: carry it into the attempt record when it is this install's.
  const kept = previous !== null && previous.installed === input.installed && previous.channel === channel ? previous : null;
  const attempt: UpdateCache = {
    installed: input.installed,
    channel,
    attemptedAt: input.now,
    checkedAt: kept?.checkedAt ?? null,
    latest: kept?.latest ?? null,
    bookGeneration: kept?.bookGeneration ?? null,
    securityVersion: kept?.securityVersion ?? null,
    // A warning names its version, so the last known ones stay whatever version asked.
    warnings: previous?.warnings ?? {},
    warningsCheckedAt: previous?.warningsCheckedAt ?? null,
  };
  try {
    writeUpdateCache(supportDir, attempt);
  } catch {
    // No writable support folder means no throttle: do not ask at all.
    return false;
  }
  try {
    const list = await input.feed.getJson(VERSION_LIST_URL, UPDATE_FETCH_TIMEOUT_MS);
    const tags = (list as { 'dist-tags'?: unknown } | null)?.['dist-tags'];
    const read = warningsOf(list);
    // A warning that is no longer in the list was taken back; an answer without a list says nothing about warnings.
    const known: UpdateCache = read === null ? attempt : { ...attempt, warnings: read, warningsCheckedAt: input.now };
    const latest = typeof tags === 'object' && tags !== null ? (tags as Record<string, unknown>)[channel] : undefined;
    if (!isVersion(latest)) {
      if (read !== null) writeUpdateCache(supportDir, known);
      return true;
    }
    let bookGeneration: number | null = null;
    let securityVersion: string | null = null;
    if (compareVersions(latest, input.installed) > 0) {
      try {
        const doc = await input.feed.getJson(versionDocUrl(latest), UPDATE_FETCH_TIMEOUT_MS);
        bookGeneration = declaredGeneration(doc);
        securityVersion = declaredSecurityVersion(doc);
      } catch {
        // The version document failed: keep the earlier answers when they were declared for this very version.
        bookGeneration = latest === kept?.latest ? kept.bookGeneration : null;
        securityVersion = latest === kept?.latest ? kept.securityVersion : null;
      }
    }
    writeUpdateCache(supportDir, { ...known, checkedAt: input.now, latest, bookGeneration, securityVersion });
  } catch {
    // Network failure: the attempt stays written (the earlier answer, if any, stays; no retry before the next interval).
  }
  return true;
}
