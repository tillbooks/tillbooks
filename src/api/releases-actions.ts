/**
 * O00 (D199), the release verbs: What's new. Defined here and spread into
 * `ACTIONS` as ONE line (the `settingsActions` precedent), so several agents appending to the append-only
 * registry at once collide over a line rather than a block.
 *
 * `whats_new` and `whats_new_mark_seen` read and set the INSTALL's seen marker (`ApiDeps.supportDir`); no
 * ledger row moves. O01's upgrade verbs are not built yet (spec O01, held for the owner's design decision).
 *
 * `get_update_status` (O01 small notice, owner 15.12.2026) says whether a newer version of this install's channel is
 * out and whether it changes the book format. Its `run` answers from the install's cache alone and never reaches
 * the network; its `runAsync` (the doors that can await: the local HTTP face and MCP) first asks the npm
 * registry, at most once per `releases.update_interval` (D276, a day by default) and only while
 * `releases.update_check` is `on`. `refresh: true` is a person's «Jetzt suchen»: it asks at once (never twice within
 * half a minute), still only while the check is `on`. Only a PERSON's seat forces it (D276 critic B1): from a governed
 * seat (the agent, a served agent member, a personal API token, a running plugin, `isGovernedSeat`) `refresh` is
 * ignored, the verb answers within the interval like any read, and `refresh: 'person_only'` says why, so the agent can
 * ask the person to click «Jetzt suchen». The outward promise (once per interval, and when you click) holds that way.
 *
 * WARNINGS (O01 §2d, owner 24.12.2026): the same answer carries the publisher's warning about the version that runs,
 * read with that same request; `releases.warnings` = `off` leaves it out of the answer. `workspace_brief` names it too (`warningForAgent`),
 * because that is what an agent reads first.
 *
 * THE REPAIR (the owner's pick of 26.12.2026, «TILL repairs it by itself»): the answer says which version repairs the
 * warning and how its install stands (`repairInstall.ts`). `repair_install_start` and `repair_install_cancel` are a
 * person's «Jetzt installieren» and «Abbrechen». They go through `ApiDeps.repairInstall` (the installer of
 * `core/releases/repairInstaller.ts`, which `till up` wires in); where none is wired in they answer
 * `state: unavailable` and change nothing.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { err, ok } from '../core/result.js';
import { getSetting } from '../core/settings/index.js';
import { TILL_PACKAGE_VERSION } from '../core/version.js';
import { isVersion, compareVersions } from '../core/releases/notes.js';
import { markSeen, whatsNew } from '../core/releases/whatsNew.js';
import {
  UPDATE_CHECK_SETTING,
  UPDATE_INTERVALS,
  UPDATE_INTERVAL_SETTING,
  UPDATE_SKIP_PREF,
  fetchReleaseFeed,
  hiddenBySkip,
  readUpdateCache,
  refreshUpdateCache,
  updateIntervalOf,
  updateStatus,
  type ReleaseFeedPort,
  type UpdateInterval,
  type UpdateStatus,
  type UpdateCheckSetting,
} from '../core/releases/updateCheck.js';
import { WARNING_HANDLING, WARNING_READ_PREF, WARNING_SHOWN_PREF, WARNINGS_SETTING, WARNINGS_UNAFFECTED_SETTING, warningFor, type VersionWarning } from '../core/releases/versionWarning.js';
import { shownWarningOf, warningAftermath, warningFinding, warningLocaleOf, type WarningAftermath, type WarningFinding, type WarningLocale, type WarningRepaired } from '../core/releases/warningChecks.js';
import {
  NO_REPAIR_INSTALLER,
  REPAIR_INSTALL_SETTING,
  REPAIR_QUIET_MINUTES_SETTING,
  repairInstallModeOf,
  repairInstallView,
  repairOf,
  sayVersion,
  type RepairFacts,
  type RepairInstallAnswer,
  type RepairInstallView,
} from '../core/releases/repairInstall.js';
import { REPAIR_ANSWER_SECONDS_SETTING } from '../core/releases/repairInstaller.js';
import { injectWarningFixtures } from '../core/releases/warningFixtures.js';
import { inWorkspaceScope } from '../core/egress/connections.js';
import { isGovernedSeat } from '../core/access/capability.js';
import { prefsGet } from '../core/customization/prefs.js';
import { SCHEMA_GENERATION } from '../core/store/schema.js';
import type { ActionKind } from './actionKind.js';
import { systemStatus } from './system-status.js';
import { resolveBackupDir } from './db-path.js';

/**
 * FOR COMPARING THE SCREENS WITH THE PICKED PAGE ONLY: a TILL started with `TILL_WARNING_FIXTURES=1` also answers the two
 * invented conditions of `warningFixtures.ts`. It is read once, when TILL starts; no warning text and no setting can
 * turn it on, so a TILL that was started the usual way never knows them.
 */
if (process.env.TILL_WARNING_FIXTURES === '1') injectWarningFixtures();

export interface ReleasesActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
}

/** Whether the open book holds at least one posted entry (the baseline's "existing install"). */
export function bookHasEntries(deps: ApiDeps): boolean {
  try {
    const row = deps.store.db.prepare('SELECT 1 AS one FROM journal_entry LIMIT 1').get() as { one: number } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

/** A person preference of the caller that names something (a version, a warning), or null when it is empty or this seat has none. */
function ownPref(ctx: WorkspaceContext, key: string): string | null {
  try {
    const r = prefsGet(ctx, { key });
    return r.ok && typeof r.pref.value === 'string' && r.pref.value.length > 0 ? r.pref.value : null;
  } catch {
    return null;
  }
}

function updateCheckSetting(ctx: WorkspaceContext): UpdateCheckSetting {
  const v = getSetting<string>(ctx, UPDATE_CHECK_SETTING);
  return v === 'on' || v === 'off' ? v : 'ask';
}

function warningsOn(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, WARNINGS_SETTING) !== 'off';
}

/** The answer of the running copy, from the cache alone: the install's own, or the one an stdio agent may only read. */
function statusOf(ctx: WorkspaceContext, deps: ApiDeps): UpdateStatus {
  return updateStatus({
    installed: TILL_PACKAGE_VERSION,
    setting: updateCheckSetting(ctx),
    cache: readUpdateCache(deps.supportDir ?? deps.updateCacheDir),
    ownGeneration: SCHEMA_GENERATION,
    interval: updateInterval(ctx),
    warnings: warningsOn(ctx),
    ...(deps.installKind === undefined ? {} : { installKind: deps.installKind }),
  });
}

/** A warning as an answer carries it: the text never travels without what it is. */
function told(warning: VersionWarning | null): (VersionWarning & { handling: string }) | null {
  return warning === null ? null : { ...warning, handling: WARNING_HANDLING };
}

function unaffectedShown(ctx: WorkspaceContext): boolean {
  return getSetting<string>(ctx, WARNINGS_UNAFFECTED_SETTING) === 'on';
}

/** What a warning says about this company and its repair, beside the warning itself. */
type WarningHere = VersionWarning & { handling: string; sentence: string; repair: string | null; install: RepairInstallView } & Omit<WarningFinding, 'check'>;

/** What the last look knows of the versions, for the question which one repairs. */
function repairFacts(status: UpdateStatus, deps: ApiDeps): RepairFacts {
  return { installed: status.installed, latest: status.latest, formatChange: status.formatChange, warned: readUpdateCache(deps.supportDir ?? deps.updateCacheDir)?.warnings ?? {} };
}

/**
 * The warning about the TILL that runs with what its condition says about this company (`warningChecks.ts`), the version
 * that repairs it and how its install stands (`repairInstall.ts`), or null. Reads only.
 */
function toldHere(ctx: WorkspaceContext, deps: ApiDeps, status: UpdateStatus, locale: WarningLocale = 'de-CH'): WarningHere | null {
  const warning = status.warning;
  if (warning === null) return null;
  const facts = repairFacts(status, deps);
  const repair = repairOf(warning, facts);
  // `check` stays the name the publisher gave; `affected: unknown` says when this TILL does not carry it.
  const { check: _known, ...finding } = warningFinding(ctx, warning.check, { locale, repair: repair === null ? null : sayVersion(repair.version) });
  const install = repairInstallView({
    repair,
    mode: repairInstallModeOf(getSetting<string>(ctx, REPAIR_INSTALL_SETTING)),
    quietMinutes: getSetting<number>(ctx, REPAIR_QUIET_MINUTES_SETTING),
    installKind: status.installKind,
    facts,
    port: deps.repairInstall,
    now: deps.clock.now(),
    workspaceId: ctx.workspaceId,
    answerSeconds: getSetting<number>(ctx, REPAIR_ANSWER_SECONDS_SETTING),
  });
  return { ...warning, handling: WARNING_HANDLING, sentence: warning.text, repair: repair?.version ?? null, install, ...finding };
}

/**
 * After the update: the sentence of the warning that was repaired and what became of its records, for the person who
 * was shown it. Null where that warning is no longer published (then there is nothing to tell beyond «Behoben mit»).
 */
function repairedOf(ctx: WorkspaceContext, deps: ApiDeps, aftermath: WarningAftermath | null, shown: string | null, locale: WarningLocale): WarningRepaired | null {
  const mark = shownWarningOf(shown);
  if (aftermath === null || aftermath.state !== 'fixed' || mark === null) return null;
  const old = warningFor(readUpdateCache(deps.supportDir ?? deps.updateCacheDir)?.warnings ?? {}, mark.version);
  if (old === null || old.id !== mark.id) return null;
  const found = warningFinding(ctx, old.check, { locale });
  return { sentence: old.text, security: old.security, records: found.records, after: found.after, withheld: found.withheld };
}

/**
 * What `workspace_brief` says about the TILL that answers: its warning, or nothing at all. Never reaches the network.
 * A warning whose condition does not hold in this company is left out (owner, 25.12.2026: «if not, don't say anything»)
 * unless `releases.warnings_unaffected` is `on`; «cannot tell» is always said, and so is a security hole.
 */
export function warningForAgent(ctx: WorkspaceContext, deps: ApiDeps): { tillWarning?: VersionWarning & { handling: string } } {
  const warning = toldHere(ctx, deps, statusOf(ctx, deps), 'en');
  return warning === null || (warning.affected === 'no' && !warning.security && !unaffectedShown(ctx)) ? {} : { tillWarning: warning };
}

/** A person at this computer who may change the settings: the only caller that starts or stops an install. */
function mayInstall(ctx: WorkspaceContext, deps: ApiDeps): Result | null {
  if (isGovernedSeat(deps.store, deps.actor)) return err('person_only', { hint: 'Only a person starts or stops the install of a repair. Tell the person to click «Jetzt installieren».' });
  const allowed = ctx.capabilities.assert('manage_settings');
  return allowed.ok ? null : allowed;
}

/** One call of the installer for the repair of the warning about the TILL that runs. */
function installerCall(ctx: WorkspaceContext, deps: ApiDeps, input: ActionInput, act: 'start' | 'cancel'): Result {
  const refused = mayInstall(ctx, deps);
  if (refused !== null) return refused;
  const status = statusOf(ctx, deps);
  const warning = toldHere(ctx, deps, status);
  // No warning, or no repair out yet: there is nothing to install or to stop, and that is an answer, not a failure.
  if (warning === null || warning.repair === null) return ok({ version: null, state: 'none', plannedAt: null });
  if (input.version !== undefined && input.version !== warning.repair) return err('invalid_input', { field: 'version', expected: warning.repair });
  let answer: RepairInstallAnswer = { state: 'unavailable', plannedAt: null };
  if (warning.install.kind === 'able') {
    try {
      answer = (deps.repairInstall ?? NO_REPAIR_INSTALLER)[act]({
        version: warning.repair,
        actor: deps.actor,
        now: deps.clock.now(),
        workspaceId: ctx.workspaceId,
        answerSeconds: getSetting<number>(ctx, REPAIR_ANSWER_SECONDS_SETTING),
      });
    } catch {
      // An installer that fails has installed nothing: the screens read «cannot install by itself».
    }
  }
  return ok({ version: warning.repair, state: answer.state, plannedAt: answer.plannedAt ?? null });
}

function updateInterval(ctx: WorkspaceContext): UpdateInterval {
  return updateIntervalOf(getSetting<string>(ctx, UPDATE_INTERVAL_SETTING));
}

/** What this install knows of newer versions, from its cache alone. */
function updateFacts(ctx: WorkspaceContext, deps: ApiDeps): UpdateStatus & { skipped: boolean } {
  const status = statusOf(ctx, deps);
  return { ...status, skipped: status.newer && hiddenBySkip(status.latest, ownPref(ctx, UPDATE_SKIP_PREF)) };
}

/**
 * What became of a `refresh: true` (the field `refresh` of the answer, present only when the call asked for one):
 * `asked` the registry was asked at once; `held` the last attempt is younger than half a minute (or there is no
 * support folder to keep the throttle in); `not_on` the check is `ask` or `off`, so nothing leaves the machine;
 * `person_only` the caller is not a person (an agent, a token, a plugin), so it got the interval's answer.
 */
export type UpdateRefreshOutcome = 'asked' | 'held' | 'not_on' | 'person_only';

/**
 * Give `get_update_status` its awaiting twin: run the verb (every gate, the tenant check, the setting read), ask the
 * registry when the answer says the check is `on` and the interval's request is still open (or a person's
 * `refresh: true`), then answer again from the refreshed cache. A refused or `ask`/`off` answer comes back as it is,
 * with no request made.
 */
function withRegistryRefresh(action: ActionDef): ActionDef {
  return {
    ...action,
    runAsync: async (deps, input) => {
      // Read the seat before the first await: a plugin's call scope (D161.2) is open only while the bridge runs.
      const personSeat = !isGovernedSeat(deps.store, deps.actor);
      const wantsRefresh = input.refresh === true;
      const force = wantsRefresh && personSeat;
      const tell = (r: Result, outcome: UpdateRefreshOutcome): Result => (r.ok && wantsRefresh ? { ...r, refresh: personSeat ? outcome : 'person_only' } : r);
      const first = action.run(deps, input);
      if (!first.ok) return first;
      if (first.setting !== 'on') return tell(first, 'not_on');
      const base = deps.releaseFeed ?? fetchReleaseFeed;
      const workspaceId = String(input.workspaceId);
      // E07: the request is noted for the workspace whose Studio asked (the note runs before the first await).
      const feed: ReleaseFeedPort = { getJson: (url, timeoutMs) => inWorkspaceScope(workspaceId, () => base.getJson(url, timeoutMs)) };
      const asked = await refreshUpdateCache({
        installed: TILL_PACKAGE_VERSION,
        setting: 'on',
        supportDir: deps.supportDir,
        now: deps.clock.now(),
        feed,
        intervalMs: UPDATE_INTERVALS[updateIntervalOf(first.interval)],
        force,
      });
      return tell(asked ? action.run(deps, input) : first, asked ? 'asked' : 'held');
    },
  };
}

export function releasesActions(h: ReleasesActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  return [
    ctxAction(
      'whats_new',
      'read',
      "Read What's new: the running TILL version, the release notes this install has not seen yet (newest first) and the recent ones, each entry {version, date, items[]} with every item's kind (new, improved, fixed), icon, title, one-sentence body, security. With locale (en or de-CH) the texts come in that language, otherwise both. toast says whether the Studio shows its after-update note (setting releases.whats_new_toast); the lists are capped by releases.whats_new_versions. The notes ship with the build, so this works offline. An agent may read it to tell the person what changed.",
      ctxSchema({ locale: STR }),
      (ctx, input, deps) => {
        const locale = typeof input.locale === 'string' && (input.locale === 'en' || input.locale.startsWith('de')) ? input.locale : undefined;
        const answer = whatsNew({
          running: TILL_PACKAGE_VERSION,
          supportDir: deps.supportDir,
          existingInstall: () => bookHasEntries(deps),
          max: getSetting<number>(ctx, 'releases.whats_new_versions'),
          locale,
        });
        return ok({ ...answer, toast: getSetting<boolean>(ctx, 'releases.whats_new_toast') });
      },
    ),
    ctxAction(
      'whats_new_mark_seen',
      'write:final:ui-state',
      "Mark the release notes of this install as read up to the running version (the Studio calls it when the person closes What's new). It only decides whether the after-update note shows again; no book changes. version, when given, must be the running version. Refused seen_unwritable when the support folder cannot be written; a face without one (stdio MCP) answers persisted: false.",
      ctxSchema({ version: STR }),
      (_ctx, input, deps) => {
        if (input.version !== undefined && (typeof input.version !== 'string' || !isVersion(input.version) || compareVersions(input.version, TILL_PACKAGE_VERSION) !== 0)) {
          return err('invalid_input', { field: 'version' });
        }
        // A face with no support folder (stdio MCP, an embedder) has no install marker to write: nothing to persist.
        if (deps.supportDir === undefined) return ok({ seen: TILL_PACKAGE_VERSION, persisted: false });
        try {
          const marker = markSeen({ running: TILL_PACKAGE_VERSION, supportDir: deps.supportDir });
          return ok({ seen: marker.seen, persisted: true });
        } catch (e) {
          return err('seen_unwritable', { reason: e instanceof Error ? e.message : String(e) });
        }
      },
    ),
    withRegistryRefresh(
      ctxAction(
        'get_update_status',
        'read',
        "Say whether a newer TILL of this install's channel is out: installed, channel (beta for a pre-release install, else latest), latest, newer, formatChange (true when the newer version changes the book format so an older TILL can no longer open it, 'unknown' when the release does not say), security (true when a version between this one and latest repairs a security hole, as its release declares; say so first), warning (null, or the publisher's warning about the TILL that runs, for example a wrong figure: tell the person before you book anything it touches; {version, id, text and sentence (what is wrong), level (amber, or red for figures that are wrong now), security (true for a security hole), check (the condition the publisher named, or null), affected (yes, no or unknown: whether that condition holds in this company, looked up on this computer; unknown means cannot tell, never no), count, records (what it found, each {id, name, value, details [{label, value}], target {route, label}, after {value, needsYou, target, details (the pairs after the repair, where they differ)}}; never a person or a rule; empty where the condition names none; null with withheld naming the right when the caller may not read them; affected unknown may come with records: the things to look at), hit, sum (with its unit and word), told (one sentence about this company), todo and after (the words about those records, in locale: de-CH or en), repair (the version that repairs it, or null while none is out), install ({mode (the setting releases.repair_install: quiet, next_start or off), kind (able or unable: whether this install can install the repair by itself), plannedAt, state: none, planned, running, done or unavailable}; only a person starts it, with repair_install_start), handling, read}), latestWarning (the same about latest, without affected), aftermath (null, or what became of the warning the person was last shown: {state: fixed (a newer version runs and nobody warns about it) or no_longer (its condition no longer holds), version, installed, repaired (null, or the sentence of the repaired warning and its records as they read now)}), warningsCheckedAt (null: nobody looked), warnings (the setting releases.warnings, on or off), warningsUnaffected (releases.warnings_unaffected: on also shows a warning that does not touch this company), releaseNotesUrl, command (the line that updates this install: the npx line for an npx run, `npm install -g` for a global install, null for TILL.app or a pinned or git runtime) and installKind, checkedAt, setting, and skipped (the person skipped this version). Also attemptedAt and lastCheckFailed (the last request did not answer, so checkedAt is the last success) and interval. Only while the setting releases.update_check is on does TILL ask the npm registry (its list of TILL versions; the running version is not named), at most once per releases.update_interval (daily by default, 6h or weekly); refresh: true asks at once (the person's Jetzt suchen, never twice within half a minute), and only from a person's seat: an agent, a token or a plugin gets the interval's answer, so tell the person to click Jetzt suchen. With refresh the answer says what became of it: refresh is asked, held (asked under half a minute ago), not_on (ask or off) or person_only. With ask or off nothing leaves the machine and latest is null. It only reports: it updates nothing and touches no book.",
        ctxSchema({ refresh: { type: 'boolean' }, locale: STR }),
        (ctx, input, deps) => {
          if (input.refresh !== undefined && typeof input.refresh !== 'boolean') return err('invalid_input', { field: 'refresh' });
          if (input.locale !== undefined && typeof input.locale !== 'string') return err('invalid_input', { field: 'locale' });
          const locale = warningLocaleOf(input.locale);
          const status = updateFacts(ctx, deps);
          const warning = toldHere(ctx, deps, status, locale);
          const shown = ownPref(ctx, WARNING_SHOWN_PREF);
          // With the warnings off nothing is said about an earlier one either.
          const aftermath = warningsOn(ctx)
            ? warningAftermath({ shown, installed: status.installed, warning, looked: status.warningsCheckedAt !== null, newerThan: (a, b) => isVersion(a) && isVersion(b) && compareVersions(a, b) > 0 })
            : null;
          return ok({
            ...status,
            warnings: warningsOn(ctx) ? 'on' : 'off',
            warningsUnaffected: unaffectedShown(ctx) ? 'on' : 'off',
            warning: warning === null ? null : { ...warning, read: ownPref(ctx, WARNING_READ_PREF) === warning.id },
            latestWarning: told(status.latestWarning),
            aftermath: aftermath === null ? null : { ...aftermath, repaired: repairedOf(ctx, deps, aftermath, shown, locale) },
            skipped: status.skipped,
          });
        },
      ),
    ),
    ctxAction(
      'repair_install_start',
      'write:final:human-only',
      "A person's «Jetzt installieren»: install at once the version that repairs the warning about the TILL that runs (get_update_status: warning.repair), without waiting for the quiet moment of releases.repair_install. Only a person who may change the settings: an agent, a token or a plugin is refused person_only, so tell the person to click. version, when given, must be that repair. Answers {version, state, plannedAt}: state none with version null when no warning names a repair that is out, running once the install began, unavailable when this install cannot install by itself (TILL.app, a checkout, a pinned runtime, a repair that changes the book format) or no installer is part of this TILL: then nothing changed and the person updates with the line get_update_status gives as command. It books nothing and changes no figure.",
      ctxSchema({ version: STR }),
      (ctx, input, deps) => installerCall(ctx, deps, input, 'start'),
    ),
    ctxAction(
      'repair_install_cancel',
      'write:final:human-only',
      "A person's «Abbrechen»: stop the install of a repair that is planned or running, while the old version still runs; once the new version started there is no way back by this verb (TILL goes back by itself when the new one does not answer). Only a person who may change the settings: an agent, a token or a plugin is refused person_only. version, when given, must be that repair. Answers {version, state, plannedAt}; none with version null when no warning names a repair that is out, unavailable when this install cannot install by itself or no installer is part of this TILL: then there was nothing to stop. It books nothing and changes no figure.",
      ctxSchema({ version: STR }),
      (ctx, input, deps) => installerCall(ctx, deps, input, 'cancel'),
    ),
    ctxAction(
      'system_status',
      'read',
      "Say in one answer whether this TILL is well for this company: version (a newer one is out), backup (the newest that can be restored, how old, how many entries no backup holds, whether it is made by itself), disk (free space where the book and the backups lie), bank (connections and their last fetch) and mail (letters that did not go out in the last 30 days, connected mail folders). Each part: state well | attention | off, code (what there is to do or why it is off: newer_version, not_checked, not_checked_yet, backup_failed, backup_old, backup_missing, schedule_stopped, no_backup, no_backup_yet, nothing_to_back_up, disk_nearly_full, disk_unreadable, not_watched, fetch_failed, keys_to_check, activation_open, connection_blocked, bank_unreadable, letters_not_sent, mail_folder_missing, not_connected) and facts. allWell is false when a part needs attention, true when none does, null when none of the shown ones does but notShown names parts this caller may not see: then say so instead of saying all is well. status.backup_days and status.disk_free_gb set from when a backup counts as old and a disk as nearly full. It asks nothing outside this computer and changes nothing.",
      ctxSchema(),
      (ctx, _input, deps) => systemStatus(ctx, { backupDir: deps.backupDir ?? resolveBackupDir(), update: updateFacts(ctx, deps), served: deps.identitySource === 'served_subject' }, deps.identitySource),
    ),
  ];
}
