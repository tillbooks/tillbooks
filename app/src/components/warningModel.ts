/**
 * O01 §2d, the owner's pick of 25.12.2026 («One line on every page»): WHAT THE STUDIO SAYS ABOUT A WARNING, as one pure
 * answer, so the line, the status dot, the version dialog and the report page never disagree.
 *
 *  - `warn`: the error touches this company (`yes`) or TILL cannot tell (`unknown`). Amber for an error, red only for a
 *    security hole (the picked page of 26.12.2026 draws it so; the publisher's `level` does not change the sign).
 *  - `calm`: one quiet line, with a tick. After an update («Behoben mit ...»), when the condition stopped holding
 *    («Nicht mehr betroffen»), or, only with `releases.warnings_unaffected` on, «Hier nicht betroffen».
 *  - `none`: nothing is said (owner: «if not, don't say anything»).
 *
 * The pick of 26.12.2026 («TILL repairs it by itself»): the answer also says which version repairs the error and how it
 * comes (`RepairWay`), from what the engine reads (`warning.repair`, `warning.install`). Nothing here names a person or a rule.
 */
import type { RepairInstallView, UpdateStatusView, WarningRepairedView, WarningView } from './UpdateNotice.store';

/** Einstellungen › Versionen: the screen with the three rows about repairs and warnings. */
export const VERSION_SETTINGS_PATH = '/settings/versionen';

export type WarningPlace = 'line' | 'overview' | 'icon';

export function warningPlaceOf(value: unknown): WarningPlace {
  return value === 'overview' || value === 'icon' ? value : 'line';
}

/** What a click on the warning opens (`releases.warning_click`): the panel under the line, its own page, or the agent sheet. */
export type WarningClick = 'under' | 'page' | 'agent';

export function warningClickOf(value: unknown): WarningClick {
  return value === 'page' || value === 'agent' ? value : 'under';
}

/**
 * How the repair comes, as the screens say it (the owner's pick of 26.12.2026 and his answer «other options must be a
 * setting»):
 *  - `planned`: it installs by itself, at `plannedAt` (`quiet`) or at the next start (`next_start`); «Jetzt» starts it now.
 *  - `running`: it installs now; «Abbrechen» stops it.
 *  - `manual`: a repair is out and does not install by itself (the setting is `off`, or this install cannot): the person
 *    updates with one click.
 *  - `none`: no repair is out yet.
 */
export type RepairWay = 'planned' | 'running' | 'manual' | 'none';

export type WarningSay =
  | { kind: 'none' }
  | { kind: 'warn'; warning: WarningView; red: boolean; security: boolean; maybe: boolean; repair: string | null; way: RepairWay; install: RepairInstallView | null; read: boolean }
  | { kind: 'calm'; why: 'fixed' | 'no_longer' | 'not_here'; version: string; installed: string; warning: WarningView | null; repaired: WarningRepairedView | null; read: boolean };

/** «beta.11» for «1.0.0-beta.11»: the part people say. A release keeps its whole number. */
export function shortVersion(version: string): string {
  return version.replace(/^\d+\.\d+\.\d+-/, '');
}

/** What there is to say. `readId` is the person's `releases.read_warning`. */
export function warningSay(status: UpdateStatusView | null, readId: string): WarningSay {
  if (status === null || status.setting !== 'on' || status.warnings === 'off') return { kind: 'none' };
  const aftermath = status.aftermath ?? null;
  const warning = status.warning ?? null;
  if (aftermath !== null) return { kind: 'calm', why: aftermath.state, version: aftermath.version, installed: aftermath.installed, warning, repaired: aftermath.repaired ?? null, read: false };
  if (warning === null) return { kind: 'none' };
  const read = warning.read === true || readId === warning.id;
  const affected = warning.affected ?? 'unknown';
  if (affected === 'no') {
    return status.warningsUnaffected === 'on' ? { kind: 'calm', why: 'not_here', version: warning.version, installed: status.installed, warning, repaired: null, read } : { kind: 'none' };
  }
  // The engine names the repair. A TILL from before that field: a newer version is the way out only when nobody warns about it too (W9).
  const repair = warning.repair !== undefined ? warning.repair : status.newer && status.latest !== null && (status.latestWarning ?? null) === null ? status.latest : null;
  const install = warning.install ?? null;
  const way: RepairWay = repair === null ? 'none' : install?.state === 'running' ? 'running' : install?.state === 'planned' ? 'planned' : 'manual';
  const security = warning.security === true;
  // A security hole is not about a figure: «cannot tell» is no question there.
  return { kind: 'warn', warning, red: security, security, maybe: affected === 'unknown' && !security, repair, way, install, read };
}

/** «12:30» and whether that moment is today, in this computer's time. Null for a moment that is none. */
export function plannedClock(plannedAt: string | null | undefined, now: Date = new Date()): { time: string; day: string | null } | null {
  if (plannedAt === null || plannedAt === undefined) return null;
  const d = new Date(plannedAt);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  const today = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  return { time: `${p(d.getHours())}:${p(d.getMinutes())}`, day: today ? null : `${p(d.getDate())}.${p(d.getMonth() + 1)}.` };
}

/** `<version> <id>`: what `releases.shown_warning` keeps of a warning that was shown as touching the company. */
export function shownMark(warning: WarningView): string {
  return `${warning.version} ${warning.id}`;
}

/** The address of the form on the website (F4). Nothing of the book is in it: only the language. */
export function errorMailUrl(locale: string): string {
  return locale.startsWith('de') ? 'https://www.tillbooks.ch/de/fehler-mail' : 'https://www.tillbooks.ch/en/error-mail';
}

/** TILL's own link to the notes of a version on GitHub. Never taken from a warning's text. */
export function versionReportUrl(version: string): string {
  return `https://github.com/tillbooks/tillbooks/releases/tag/v${encodeURIComponent(version)}`;
}
