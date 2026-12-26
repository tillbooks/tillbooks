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
  type UpdateCheckSetting,
} from '../core/releases/updateCheck.js';
import { inWorkspaceScope } from '../core/egress/connections.js';
import { isGovernedSeat } from '../core/access/capability.js';
import { prefsGet } from '../core/customization/prefs.js';
import { SCHEMA_GENERATION } from '../core/store/schema.js';
import type { ActionKind } from './actionKind.js';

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

/** The caller's skipped version (a person preference), or null when it cannot be read for this seat. */
function skippedVersion(ctx: WorkspaceContext): string | null {
  try {
    const r = prefsGet(ctx, { key: UPDATE_SKIP_PREF });
    return r.ok && typeof r.pref.value === 'string' && r.pref.value.length > 0 ? r.pref.value : null;
  } catch {
    return null;
  }
}

function updateCheckSetting(ctx: WorkspaceContext): UpdateCheckSetting {
  const v = getSetting<string>(ctx, UPDATE_CHECK_SETTING);
  return v === 'on' || v === 'off' ? v : 'ask';
}

function updateInterval(ctx: WorkspaceContext): UpdateInterval {
  return updateIntervalOf(getSetting<string>(ctx, UPDATE_INTERVAL_SETTING));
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
      "Read What's new: the running TILL version, the release notes this install has not seen yet (newest first) and the recent ones, each entry {version, date, items[]} with every item's kind (new, improved, fixed), icon, title, one-sentence body and security (a security repair). With locale (en or de-CH) the texts come in that language, otherwise both. toast says whether the Studio shows its after-update note (setting releases.whats_new_toast); the lists are capped by releases.whats_new_versions. The notes ship with the build, so this works offline. An agent may read it to tell the person what changed.",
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
        "Say whether a newer TILL of this install's channel is out: installed, channel (beta for a pre-release install, else latest), latest, newer, formatChange (true when the newer version changes the book format so an older TILL can no longer open it, 'unknown' when the release does not say), security (true when a version between this one and latest repairs a security hole, as its release declares; say so first), releaseNotesUrl, command (the line that updates this install: the npx line for an npx run, `npm install -g` for a global install, null for TILL.app or a pinned or git runtime) and installKind, checkedAt, setting, and skipped (the person skipped this version). Also attemptedAt and lastCheckFailed (the last request did not answer, so checkedAt is the last success) and interval. Only while the setting releases.update_check is on does TILL ask the npm registry, at most once per releases.update_interval (daily by default, 6h or weekly); refresh: true asks at once (the person's Jetzt suchen, never twice within half a minute), and only from a person's seat: an agent, a token or a plugin gets the interval's answer, so tell the person to click Jetzt suchen. With refresh the answer says what became of it: refresh is asked, held (asked under half a minute ago), not_on (ask or off) or person_only. With ask or off nothing leaves the machine and latest is null. It only reports: it updates nothing and touches no book.",
        ctxSchema({ refresh: { type: 'boolean' } }),
        (ctx, input, deps) => {
          if (input.refresh !== undefined && typeof input.refresh !== 'boolean') return err('invalid_input', { field: 'refresh' });
          const status = updateStatus({
            installed: TILL_PACKAGE_VERSION,
            setting: updateCheckSetting(ctx),
            cache: readUpdateCache(deps.supportDir),
            ownGeneration: SCHEMA_GENERATION,
            interval: updateInterval(ctx),
          });
          return ok({ ...status, skipped: status.newer && hiddenBySkip(status.latest, skippedVersion(ctx)) });
        },
      ),
    ),
  ];
}
