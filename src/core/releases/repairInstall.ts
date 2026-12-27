/**
 * O01 §2d, the owner's pick of 26.12.2026 («TILL repairs it by itself», his answer on I1: «other options must be a
 * setting»): WHICH VERSION REPAIRS A WARNING, AND WHAT THE SCREENS SAY ABOUT ITS INSTALL.
 *
 * THIS FILE INSTALLS NOTHING. It holds the two settings, the name of the version that repairs, and the port the
 * installer answers through (`repairInstaller.ts`, wired in by `till up` alone). Where no installer is wired in
 * (`ApiDeps.repairInstall` absent: served mode, the stdio server, the desktop app), every answer reads `unavailable`,
 * and the screens show what they show when a repair cannot install by itself.
 *
 * THE REPAIR. A warning may name the version that repairs it (`fix=` in its mark, `versionWarning.ts`). The name comes
 * from outside, so it counts only when the real list knows it: newer than the version that runs, not newer than the
 * newest published one, and nobody warns about it. A warning that names none is repaired by the newest version, when
 * that is newer and nobody warns about it (W9).
 *
 * WHAT CAN INSTALL BY ITSELF. Only a repair the warning NAMED, on an npm install (`npx`, `global`), with the same book
 * format. The book format is known for the newest version alone, so a named repair that is not the newest one cannot
 * install by itself here. Every other case is `unable`: the person updates, by the line to copy where one exists.
 */

import type { InstallKind } from './updateCheck.js';
import { compareVersions, isVersion } from './notes.js';
import type { VersionWarning } from './versionWarning.js';

/** How a repair installs (workspace setting, a person's only): `quiet` (default), `next_start` or `off`. */
export const REPAIR_INSTALL_SETTING = 'releases.repair_install';
/** How many minutes without a request and without a job count as a quiet moment (workspace setting, 10). */
export const REPAIR_QUIET_MINUTES_SETTING = 'releases.repair_quiet_minutes';
/** What a click on the warning line opens (person preference): `under` (default), `page` or `agent`. */
export const WARNING_CLICK_PREF = 'releases.warning_click';

export const REPAIR_INSTALL_MODES = ['quiet', 'next_start', 'off'] as const;
export type RepairInstallMode = (typeof REPAIR_INSTALL_MODES)[number];

/** «beta.11.1» for «1.0.0-beta.11.1»: the part people say. A release keeps its whole number. */
export function sayVersion(version: string): string {
  return version.replace(/^\d+\.\d+\.\d+-/, '');
}

export function repairInstallModeOf(value: unknown): RepairInstallMode {
  return value === 'next_start' || value === 'off' ? value : 'quiet';
}

/**
 * `none`: nothing installs by itself (the setting is `off`, or there is no repair). `planned`: it will, at `plannedAt`
 * (`quiet`) or when TILL is next started (`next_start`, `plannedAt` null). `running`: it installs now.
 * `done`: the repair runs. `unavailable`: this install cannot do it by itself, or no installer is wired in.
 */
export type RepairInstallState = 'none' | 'planned' | 'running' | 'done' | 'unavailable';

export interface RepairInstallView {
  readonly mode: RepairInstallMode;
  /** Whether this install could install the repair by itself at all. */
  readonly kind: 'able' | 'unable';
  /** The earliest moment of a `quiet` install (ISO), or null. */
  readonly plannedAt: string | null;
  readonly state: RepairInstallState;
}

/** What the installer says about one repair. */
export interface RepairInstallAnswer {
  readonly state: RepairInstallState;
  readonly plannedAt?: string | null;
}

/**
 * THE PORT OF THE INSTALLER. `status` is read on every answer and must be cheap and without effect. `start` begins the
 * install of `version` at once («Jetzt», «Jetzt installieren»); `cancel` stops it while the old version still runs.
 * Whoever calls has been checked already: a person, with the right to change the settings. `workspaceId` names the
 * company that asked (its audit log takes the steps); `answerSeconds` is its `releases.repair_answer_seconds`.
 */
export interface RepairInstallPort {
  status(input: { version: string; mode: RepairInstallMode; quietMinutes: number; now: string; workspaceId?: string; answerSeconds?: number }): RepairInstallAnswer;
  start(input: { version: string; actor: string; now: string; workspaceId?: string; answerSeconds?: number }): RepairInstallAnswer;
  cancel(input: { version: string; actor: string; now: string; workspaceId?: string }): RepairInstallAnswer;
}

const UNAVAILABLE: RepairInstallAnswer = { state: 'unavailable', plannedAt: null };

/** The port every TILL carries until an installer is wired in: it can do nothing, and says so. */
export const NO_REPAIR_INSTALLER: RepairInstallPort = {
  status: () => UNAVAILABLE,
  start: () => UNAVAILABLE,
  cancel: () => UNAVAILABLE,
};

export interface RepairFacts {
  readonly installed: string;
  /** The newest published version of this install's channel, or null when nobody looked. */
  readonly latest: string | null;
  /** Whether `latest` changes the book format (`unknown` when its release does not say). */
  readonly formatChange: boolean | 'unknown';
  /** Every warned version the last look knew. */
  readonly warned: Readonly<Record<string, string>>;
}

/** The version that repairs `warning`, and whether the warning itself named it. Null: no repair is out. */
export function repairOf(warning: Pick<VersionWarning, 'fix'>, facts: RepairFacts): { version: string; named: boolean } | null {
  const { installed, latest } = facts;
  if (latest === null || !isVersion(installed) || !isVersion(latest) || compareVersions(latest, installed) <= 0) return null;
  const clean = (v: string): boolean => !Object.hasOwn(facts.warned, v);
  const fix = warning.fix;
  if (fix !== null && isVersion(fix) && compareVersions(fix, installed) > 0 && compareVersions(fix, latest) <= 0 && clean(fix)) return { version: fix, named: true };
  return clean(latest) ? { version: latest, named: false } : null;
}

/** What the screens are told about the install of `repair`. Reads the port; changes nothing. */
export function repairInstallView(input: {
  repair: { version: string; named: boolean } | null;
  mode: RepairInstallMode;
  quietMinutes: number;
  installKind: InstallKind;
  facts: RepairFacts;
  port: RepairInstallPort | undefined;
  now: string;
  /** The company that asks, and its `releases.repair_answer_seconds`: handed to the installer as they are. */
  workspaceId?: string;
  answerSeconds?: number;
}): RepairInstallView {
  const { repair, mode } = input;
  const able = repair !== null && repair.named && (input.installKind === 'npx' || input.installKind === 'global') && repair.version === input.facts.latest && input.facts.formatChange === false;
  const kind = able ? 'able' : 'unable';
  if (repair === null) return { mode, kind, plannedAt: null, state: 'none' };
  if (!able) return { mode, kind, plannedAt: null, state: mode === 'off' ? 'none' : 'unavailable' };
  let said: RepairInstallAnswer;
  try {
    said = (input.port ?? NO_REPAIR_INSTALLER).status({
      version: repair.version,
      mode,
      quietMinutes: input.quietMinutes,
      now: input.now,
      ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
      ...(input.answerSeconds === undefined ? {} : { answerSeconds: input.answerSeconds }),
    });
  } catch {
    said = UNAVAILABLE;
  }
  // With the setting off nothing is planned; an install a person started by hand still shows as running.
  const state: RepairInstallState = mode === 'off' && said.state !== 'running' && said.state !== 'done' ? 'none' : said.state;
  return { mode, kind, plannedAt: (state === 'planned' || state === 'running') && mode === 'quiet' ? (said.plannedAt ?? null) : null, state };
}
