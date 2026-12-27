/**
 * G04 item 18: WHAT AN AGENT MAY DO ON ITS OWN DOES NOT COME BACK SWITCHED ON. A backup holds permissions a person gave the
 * agent in another company, perhaps long ago, perhaps on another computer. The restored company starts with them off, each
 * named (`restored_agent_power`), and a person switches on again what they still mean, one press each.
 *
 *  - `setting`: a setting that widens the agent and stands wider than in a new company (`../settings/agentPowerSettings.ts`).
 *  - `autobook`: a booking rule that books its lines alone (N04). The grant lands revoked; switched on again it is a new
 *    grant with the same ceiling, in the name of the person who pressed.
 *  - `dial`: a family of acts the agent runs without asking. It never came along (D103) and nobody said so; now it is named.
 *  - `grounding`: a contact whose books the agent may draw on for a draft.
 *  - `automation`, `series`, `schedule`: an automation rule, a Serie that issues its invoices, a Dauerbuchung that posts, where nobody
 *    can say that a person wrote all of it (`writtenByPerson`, `../access/contentAuthor.ts`). A person's own keeps running.
 *
 * `access.restore_agent_powers` decides, read in the SOURCE company on this install and never in the bundle (a file cannot
 * say whether it is to be believed): `off` (default), `as_backup` (only for a backup that company made itself), `ask`. A person may say it for one restore. The dial stays
 * out in every way (D103) and is named.
 *
 * Switching on is the verb a person uses for it anyway (`settings_set`, `set_agent_dial`, `update_contact`, `enable_automation_rule`, ...), each behind its own
 * right and its own refusals; the list only says which. A grant of a rule has no such verb, because `grant_rule_autobook`
 * wants uses the restore ended, so it has one here. Several at once, with other values, or before the restore:
 * `./restoredPowerChoices.ts`. What could be added besides: `./restoredPowerAddable.ts`.
 */
import type Database from 'better-sqlite3';

import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { notAPersonsWord, writtenByPerson, type ActsAloneTable } from '../access/contentAuthor.js';
import { isNotAutomatable } from '../automation/denylist.js';
import { autobookEligibility, autobookOn, ceilingAboveEarned, grantBlockedBy, insertGrant, typedCeilingRefusal } from '../banking/autobook.js';
import { readLiveRule } from '../banking/bankStandards.js';
import { CHECKLIST_AUTOSTART_RULES, CHECKLIST_AUTOSTART_TRIGGER } from '../checklists/autostart.js';
import type { WorkspaceContext } from '../context.js';
import type { IdGen } from '../ids.js';
import { DIAL_CAPABILITIES, STRONG_DEFAULT_ASK_CAPABILITIES } from '../agent/dial.js';
import { requireString } from '../ledger/inputGuards.js';
import { err, ok, type Err, type Result } from '../result.js';
import { givesAgentMore, landAgentPower, letGo, widerValues } from '../settings/agentPowerSettings.js';
import { settingDef, valueFitsSchema, type SettingSchema, type SettingValue } from '../settings/registry.js';
import { getSetting } from '../settings/settings.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { markSettled } from './restoredPowerSettled.js';

export const RESTORE_AGENT_POWERS_SETTING = 'access.restore_agent_powers';
/** What a restore can be told: `ask` is a setting only, because the answer to it is one of these. */
export const RESTORE_AGENT_POWERS_RULES = ['off', 'as_backup'] as const;
export type RestoreAgentPowersRule = (typeof RESTORE_AGENT_POWERS_RULES)[number];

export type AgentPowerKind = 'setting' | 'autobook' | 'schedule' | 'series' | 'dial' | 'grounding' | 'automation';

/** One permission as the restore found it: its place in the bundle (or the source), before any id is minted anew. */
interface FoundPower {
  readonly kind: AgentPowerKind;
  readonly ref: string;
  readonly was?: SettingValue | undefined;
}

export interface OpenRow {
  readonly id: string;
  readonly kind: AgentPowerKind;
  readonly ref: string;
  readonly was_json: string | null;
  /** Why the last try to switch it on was refused; NULL in a bundle from before the column. */
  readonly refused_json: string | null;
  /** Opened again by a person: the row the restore wrote, and the grant or schedule that was the newest then. */
  readonly reopens: string | null;
  readonly seen_ref: string | null;
}

/** What books or sends alone stands first, what only reads for a draft last. */
export const AGENT_POWER_KINDS: readonly AgentPowerKind[] = ['autobook', 'schedule', 'series', 'dial', 'setting', 'automation', 'grounding'];
const inOrder = <T extends { readonly kind: AgentPowerKind }>(powers: readonly T[]): T[] => [...powers].sort((a, b) => AGENT_POWER_KINDS.indexOf(a.kind) - AGENT_POWER_KINDS.indexOf(b.kind));

export const holds = (db: Database.Database, table: string, ...columns: string[]): boolean => {
  const known = (db.prepare(`SELECT name FROM pragma_table_info(?)`).pluck().all(table) as string[]);
  return columns.every((c) => known.includes(c));
};

/** The settings of a company that give the agent more than a new company would. */
function settingPowers(db: Database.Database, workspaceId: string): (FoundPower & { value: SettingValue | undefined })[] {
  if (!holds(db, 'workspace_setting', 'key', 'value_json')) return [];
  const rows = db.prepare('SELECT key, value_json AS v FROM workspace_setting WHERE workspace_id = ? ORDER BY key').all(workspaceId) as { key: string; v: unknown }[];
  return rows.flatMap(({ key, v }) => {
    const lands = landAgentPower(String(key), String(v));
    return lands.off ? [{ kind: 'setting' as const, ref: String(key), was: lands.was, value: lands.value }] : [];
  });
}

type Row = Readonly<Record<string, unknown>>;

/** The rows of `table` that are on (`where`) and that no person is known to have written. */
function unproven(store: SqliteStore, db: Database.Database, workspaceId: string, table: ActsAloneTable, needs: readonly string[], where: string): Row[] {
  if (!holds(db, table, ...needs)) return [];
  const rows = db.prepare(`SELECT * FROM ${table} WHERE workspace_id = ? AND ${where} ORDER BY rowid`).all(workspaceId) as Row[];
  return rows.filter((r) => !writtenByPerson(store, table, r));
}

const unprovenRules = (store: SqliteStore, db: Database.Database, workspaceId: string): Row[] =>
  unproven(store, db, workspaceId, 'automation_rule', ['enabled', 'archived', 'created_by'], 'enabled = 1 AND archived = 0').filter((r) => !isOurs(r));

/** The rule every new company starts with, unchanged: TILL's own words, whoever founded the company. */
const isOurs = (r: Row): boolean =>
  r['action_tool'] === 'checklist_start' &&
  r['trigger_event'] === CHECKLIST_AUTOSTART_TRIGGER &&
  r['condition'] === 'null' &&
  r['trigger_at'] == null &&
  CHECKLIST_AUTOSTART_RULES.some((ours) => r['action_input'] === JSON.stringify({ templateId: ours.templateId }));

/** A Serie issues by itself now, or from the day of a change that waits. */
const unprovenSeries = (store: SqliteStore, db: Database.Database, workspaceId: string): Row[] =>
  unproven(store, db, workspaceId, 'recurring_schedule', ['auto_issue', 'status', 'created_by'], "status <> 'ended'").filter((r) => Number(r['auto_issue']) === 1 || changeOf(r)?.['autoIssue'] === true);

/** The object a JSON column holds; a bundle may hold anything there. */
function objectIn(json: unknown): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(String(json ?? 'null')) as unknown;
    return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The change of a Serie that waits for its day. */
const changeOf = (row: Row): Record<string, unknown> | undefined => objectIn(row['pending_change']);

/** The version of a Dauerbuchung's Vorlage in force; undefined when it was taken away. */
const vorlageInForce = (db: Database.Database, workspaceId: string, seriesId: unknown): { id: string; label: string } | undefined =>
  db
    .prepare(
      `WITH RECURSIVE v(id) AS (SELECT ? UNION SELECT s.id FROM bank_standard s JOIN v ON s.replaces_id = v.id WHERE s.workspace_id = ?)
       SELECT s.id, COALESCE(NULLIF(s.label, ''), s.counterparty_label) AS label FROM bank_standard s JOIN v ON v.id = s.id WHERE s.workspace_id = ? AND s.superseded_at IS NULL`,
    )
    .get(seriesId, workspaceId, workspaceId) as { id: string; label: string } | undefined;

/** What a version of a Vorlage asks for, by the position its typed amounts are stored under. */
const askedOf = (legsJson: unknown): string =>
  JSON.stringify(Object.values(objectIn(legsJson) ?? {}).map((leg) => {
    const { amount, side } = (leg ?? {}) as { amount?: { kind?: unknown; label?: unknown }; side?: unknown };
    return amount?.kind === 'ask' ? [side, amount.label ?? null] : null;
  }));

/**
 * Does the Vorlage of a Dauerbuchung ask for something else than when the restore landed it? Its amounts were typed for what it asked then, and
 * they are stored by position: the rent would be booked as cleaning. Another account under the same words is the version in force, as everywhere.
 */
function asksOtherwise(db: Database.Database, workspaceId: string, ref: string, seriesId: unknown): boolean {
  const landed = db.prepare("SELECT MIN(created_at) FROM restored_agent_power WHERE workspace_id = ? AND kind = 'schedule' AND ref = ?").pluck().get(workspaceId, ref) as string | null;
  if (landed === null || !holds(db, 'bank_standard', 'legs_json')) return false;
  const versions = db
    .prepare(
      `WITH RECURSIVE v(id) AS (SELECT ? UNION SELECT s.id FROM bank_standard s JOIN v ON s.replaces_id = v.id WHERE s.workspace_id = ?)
       SELECT s.legs_json FROM bank_standard s JOIN v ON v.id = s.id WHERE s.workspace_id = ? AND (s.superseded_at IS NULL OR s.superseded_at >= ?)`,
    )
    .pluck()
    .all(seriesId, workspaceId, workspaceId, landed);
  return new Set(versions.map(askedOf)).size > 1;
}

/**
 * A Dauerbuchung as a restore lands it: without a person behind it, it proposes and no longer posts. Before the row is written, because
 * the table lets nobody change a schedule afterwards.
 */
export function landSchedule<T extends Row>(db: Database.Database, row: T): T {
  if (row['mode'] !== 'post' || writtenByPerson({ db } as SqliteStore, 'vorlage_schedule', row)) return row;
  return { ...row, mode: 'propose', post_version_id: null };
}

/**
 * Everything of a company, settings aside, that lets something act without a person or lets the agent draw on more, and that a person could
 * switch on again. `store` tells who is an agent; what a bundle says of its people is only ever read against it.
 */
function rowPowers(store: SqliteStore, db: Database.Database, workspaceId: string): FoundPower[] {
  const ids = (sql: string): string[] => (db.prepare(sql).pluck().all(workspaceId) as unknown[]).map(String);
  const named = (kind: AgentPowerKind, refs: readonly unknown[]): FoundPower[] => refs.map((ref) => ({ kind, ref: String(ref) }));
  return [
    ...(holds(db, 'rule_autobook_grant', 'suspended_at', 'revoked_at') && holds(db, 'bank_standard', 'superseded_at')
      ? named(
          'autobook',
          ids(`SELECT g.id FROM rule_autobook_grant g JOIN bank_standard s ON s.id = g.standard_id AND s.workspace_id = g.workspace_id
              WHERE g.workspace_id = ? AND g.suspended_at IS NULL AND g.revoked_at IS NULL AND s.superseded_at IS NULL ORDER BY g.granted_at, g.id`),
        )
      : []),
    ...named(
      'schedule',
      (holds(db, 'bank_standard', 'replaces_id') ? unproven(store, db, workspaceId, 'vorlage_schedule', ['mode', 'status', 'series_id', 'set_by'], "status = 'active' AND mode = 'post'") : [])
        .filter((r) => vorlageInForce(db, workspaceId, r['series_id'])?.id === r['post_version_id'])
        .map((r) => r['id']),
    ),
    ...named('series', unprovenSeries(store, db, workspaceId).map((r) => r['id'])),
    ...(holds(db, 'agent_dial', 'capability', 'level') ? named('dial', ids("SELECT capability FROM agent_dial WHERE workspace_id = ? AND level = 'auto' ORDER BY capability").filter((c) => DIAL_CAPABILITIES.includes(c))) : []),
    ...(holds(db, 'contact', 'ledger_grounding_enabled', 'merged_into_id')
      ? named('grounding', ids('SELECT id FROM contact WHERE workspace_id = ? AND ledger_grounding_enabled = 1 AND merged_into_id IS NULL ORDER BY name, id'))
      : []),
    ...named('automation', unprovenRules(store, db, workspaceId).filter((r) => !isNotAutomatable(String(r['action_tool']))).map((r) => r['id'])),
  ];
}

/** What an earlier restore left open in a company, that is still off and still nobody's decision. */
export function openRowsOf(db: Database.Database, workspaceId: string): OpenRow[] {
  if (!holds(db, 'restored_agent_power', 'settled_at')) return [];
  const why = holds(db, 'restored_agent_power', 'refused_json') ? 'refused_json' : 'NULL AS refused_json';
  const again = holds(db, 'restored_agent_power', 'reopens', 'seen_ref');
  // A right opened again stands where it stood.
  const place = again ? 'COALESCE((SELECT f.rowid FROM restored_agent_power f WHERE f.workspace_id = p.workspace_id AND f.id = p.reopens), p.rowid)' : 'p.rowid';
  const rows = db
    .prepare(`SELECT id, kind, ref, was_json, ${why}, ${again ? 'reopens, seen_ref' : 'NULL AS reopens, NULL AS seen_ref'} FROM restored_agent_power p WHERE workspace_id = ? AND settled_at IS NULL ORDER BY ${place}, p.rowid`)
    .all(workspaceId) as OpenRow[];
  return inOrder(rows).filter((r) => isOff(db, workspaceId, r));
}

const wasOf = (r: OpenRow): SettingValue | undefined => (r.was_json === null ? undefined : (JSON.parse(r.was_json) as SettingValue));

/**
 * Every right the list will name after a restore, in its words, so the question, the line and the list count the same. `staysOff`: the dial, and
 * what an earlier restore left open, stay off under `as_backup` too.
 */
export function powersInBackup(store: SqliteStore, db: Database.Database, workspaceId: string): (ToldPower & { readonly staysOff?: true })[] {
  const on: FoundPower[] = [...settingPowers(db, workspaceId), ...rowPowers(store, db, workspaceId)];
  const left = openRowsOf(db, workspaceId).filter((r) => !on.some((p) => p.kind === r.kind && p.ref === r.ref));
  const found = inOrder<FoundPower & { readonly stays: boolean }>([
    ...on.map((p) => ({ ...p, stays: p.kind === 'dial' })),
    ...left.map((r) => ({ kind: r.kind, ref: r.ref, was: wasOf(r), stays: true })),
  ]);
  return found.map((p) => ({ ...words(db, workspaceId, p.kind, p.ref, p.was), ...(p.stays ? { staysOff: true as const } : {}) }));
}

/** What a person is asked about before a restore under `ask`; empty when whatever they answer changes nothing. */
export function agentPowersToDecide(store: SqliteStore, db: Database.Database, workspaceId: string): (ToldPower & { readonly staysOff?: true })[] {
  const found = powersInBackup(store, db, workspaceId);
  return found.every((p) => p.staysOff === true) ? [] : found;
}

/**
 * The load's own step, inside its transaction and after every row landed: switches off, names, and answers what it changed.
 * `bundle` says what the backup held (an agent's restore has switched its rows off already, ruling S6), `store` holds the copy,
 * whose settings are the bundle's or, in an agent's restore, the source's. `waits` is the length of the list a person then reads.
 *
 * An open row the backup brought along stays open, unless it was decided there or stands in the list anew: one right, one row.
 */
export function landAgentPowers(input: {
  readonly store: SqliteStore;
  readonly bundle: Database.Database;
  readonly sourceWorkspaceId: string;
  readonly workspaceId: string;
  readonly newId: (table: string, id: string) => string | undefined;
  readonly ids: IdGen;
  readonly at: string;
  readonly actor: string;
  readonly rule: RestoreAgentPowersRule;
}): { waits: number; settings: { key: string; before: string; after: string | null }[] } {
  const { store, workspaceId, at } = input;
  const db = store.db;
  const off = input.rule === 'off';
  const settings = off ? settingPowers(db, workspaceId) : [];
  for (const { ref, value } of settings) {
    if (value === undefined) db.prepare('DELETE FROM workspace_setting WHERE workspace_id = ? AND key = ?').run(workspaceId, ref);
    else db.prepare('UPDATE workspace_setting SET value_json = ?, updated_at = ?, updated_by = ? WHERE workspace_id = ? AND key = ?').run(JSON.stringify(value), at, input.actor, workspaceId, ref);
  }
  const table = { autobook: 'rule_autobook_grant', schedule: 'vorlage_schedule', series: 'recurring_schedule', grounding: 'contact', automation: 'automation_rule' } as const;
  const rows = rowPowers(store, input.bundle, input.sourceWorkspaceId).flatMap((p): FoundPower[] => {
    if (p.kind === 'dial' || p.kind === 'setting') return [p];
    const ref = input.newId(table[p.kind], p.ref);
    return ref === undefined ? [] : [{ ...p, ref }];
  });
  if (off) {
    // Every live grant and every open contact of the copy, not only the named ones: one on a rule nobody uses any more is off too.
    db.prepare('UPDATE rule_autobook_grant SET revoked_at = ?, revoked_by = ? WHERE workspace_id = ? AND suspended_at IS NULL AND revoked_at IS NULL').run(at, input.actor, workspaceId);
    db.prepare('UPDATE contact SET ledger_grounding_enabled = 0 WHERE workspace_id = ? AND ledger_grounding_enabled <> 0').run(workspaceId);
    for (const r of unprovenRules(store, db, workspaceId)) {
      db.prepare('UPDATE automation_rule SET enabled = 0, updated_at = ? WHERE workspace_id = ? AND id = ?').run(at, workspaceId, r['id']);
      // What it was waiting to do goes with it: switched on again weeks later, it would act on a day long gone, and a second time beside the original.
      db.prepare("UPDATE automation_run SET status = 'cancelled', error_code = 'restored_copy', finished_at = ? WHERE workspace_id = ? AND rule_id = ? AND status = 'waiting'").run(at, workspaceId, r['id']);
    }
    // The invoices go on being drafted; a change that waits for its day keeps everything but the issuing. The schedules landed so already (`landSchedule`).
    for (const r of unprovenSeries(store, db, workspaceId)) {
      const change = changeOf(r);
      const { autoIssue, ...rest } = change ?? {};
      const waits = change === undefined || autoIssue !== true ? r['pending_change'] ?? null : Object.keys(rest).length > 1 ? JSON.stringify(rest) : null;
      db.prepare('UPDATE recurring_schedule SET auto_issue = 0, pending_change = ?, updated_at = ? WHERE workspace_id = ? AND id = ?').run(waits, at, workspaceId, r['id']);
    }
  }
  const named = inOrder<FoundPower>([...settings, ...rows.filter((p) => isOff(db, workspaceId, p))]);
  closeCarriedRows(input, named);
  const insert = db.prepare('INSERT INTO restored_agent_power (id, workspace_id, kind, ref, was_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const p of named) insert.run(input.ids.next('rap'), workspaceId, p.kind, p.ref, p.was === undefined ? null : JSON.stringify(p.was), at);
  return { waits: openRowsOf(db, workspaceId).length, settings: settings.map((s) => ({ key: s.ref, before: JSON.stringify(s.was), after: s.value === undefined ? null : JSON.stringify(s.value) })) };
}

/** The open rows of an earlier restore that came along: closed where a person had decided there, or where `named` names it anew. */
function closeCarriedRows(input: Parameters<typeof landAgentPowers>[0], named: readonly FoundPower[]): void {
  const { store, bundle, workspaceId } = input;
  if (!holds(bundle, 'restored_agent_power', 'settled_at')) return;
  const open = 'SELECT id, kind, ref, was_json FROM restored_agent_power WHERE workspace_id = ? AND settled_at IS NULL';
  const undecided = new Set(openRowsOf(bundle, input.sourceWorkspaceId).map((r) => input.newId('restored_agent_power', r.id)));
  for (const r of store.db.prepare(open).all(workspaceId) as OpenRow[]) {
    if (undecided.has(r.id) && !named.some((p) => p.kind === r.kind && p.ref === r.ref)) {
      // Why a try was refused there says nothing about this company.
      store.db.prepare('UPDATE restored_agent_power SET refused_json = NULL WHERE workspace_id = ? AND id = ?').run(workspaceId, r.id);
      continue;
    }
    store.db.prepare("UPDATE restored_agent_power SET settled_at = ?, settled_as = 'left_off', settled_by = ? WHERE workspace_id = ? AND id = ?").run(input.at, input.actor, workspaceId, r.id);
  }
}

/**
 * Is this permission still off, and still nobody's decision? A person who set the setting, the dial or the contact by its own
 * page has settled it (`./restoredPowerSettled.ts`), and so has one who changed, removed or granted the rule: such a row is
 * no longer in the list. A rule granted anew and stopped later earns its uses again on its own page (critic F4).
 */
function isOff(db: Database.Database, workspaceId: string, p: { kind: AgentPowerKind; ref: string; was_json?: string | null; reopens?: string | null; seen_ref?: string | null }): boolean {
  if (p.reopens != null) {
    const now = standing(db, workspaceId, { kind: p.kind, ref: p.ref, was_json: p.was_json ?? null });
    return now.is === 'off' && now.seen === (p.seen_ref ?? null);
  }
  switch (p.kind) {
    case 'setting': {
      if (p.was_json == null) return false;
      const lands = landAgentPower(p.ref, p.was_json);
      if (!lands.off) return false;
      const now = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').pluck().get(workspaceId, p.ref) as string | undefined;
      return now === (lands.value === undefined ? undefined : JSON.stringify(lands.value));
    }
    case 'autobook': {
      const rule = db
        .prepare(
          `SELECT s.id FROM rule_autobook_grant g JOIN bank_standard s ON s.id = g.standard_id AND s.workspace_id = g.workspace_id
            WHERE g.workspace_id = ? AND g.id = ? AND s.superseded_at IS NULL`,
        )
        .pluck()
        .get(workspaceId, p.ref) as string | undefined;
      if (rule === undefined) return false;
      return (
        // A live grant, or a later one: somebody granted it since.
        db
          .prepare(
            `SELECT 1 FROM rule_autobook_grant g WHERE workspace_id = ? AND standard_id = ? AND ((suspended_at IS NULL AND revoked_at IS NULL)
               OR rowid > (SELECT rowid FROM rule_autobook_grant WHERE workspace_id = g.workspace_id AND id = ?))`,
          )
          .get(workspaceId, rule, p.ref) === undefined && !correctedSince(db, workspaceId, rule, p.ref)
      );
    }
    case 'schedule': {
      const series = db.prepare("SELECT series_id FROM vorlage_schedule WHERE workspace_id = ? AND id = ? AND status = 'active' AND mode = 'propose'").pluck().get(workspaceId, p.ref) as string | undefined;
      return series !== undefined && vorlageInForce(db, workspaceId, series) !== undefined && !asksOtherwise(db, workspaceId, p.ref, series);
    }
    case 'series': {
      const row = db.prepare("SELECT * FROM recurring_schedule WHERE workspace_id = ? AND id = ? AND status <> 'ended' AND auto_issue = 0").get(workspaceId, p.ref) as Row | undefined;
      return row !== undefined && changeOf(row)?.['autoIssue'] !== true;
    }
    case 'dial':
      return db.prepare('SELECT 1 FROM agent_dial WHERE workspace_id = ? AND capability = ?').get(workspaceId, p.ref) === undefined;
    case 'grounding':
      return db.prepare('SELECT 1 FROM contact WHERE workspace_id = ? AND id = ? AND ledger_grounding_enabled = 0 AND merged_into_id IS NULL').get(workspaceId, p.ref) !== undefined;
    case 'automation':
      return db.prepare('SELECT 1 FROM automation_rule WHERE workspace_id = ? AND id = ? AND enabled = 0 AND archived = 0').get(workspaceId, p.ref) !== undefined;
  }
}

/**
 * Did a person correct what the rule booked or proposed since its grant `ref` ended with the restore: undid a booking it made alone, or changed
 * its proposal? TILL pauses only a grant that is on, so for one that is off this is the only trace. It counts what would have paused it: a
 * changed proposal while `rules.autobook_suspend_on_change` is on, and a booking of this grant or a later one.
 */
function correctedSince(db: Database.Database, workspaceId: string, rule: string, ref: string): boolean {
  const since = db.prepare('SELECT revoked_at FROM rule_autobook_grant WHERE workspace_id = ? AND id = ?').pluck().get(workspaceId, ref) as string | null | undefined;
  if (typeof since !== 'string') return false;
  const pauses = (settingInForce(db, workspaceId, 'rules.autobook_suspend_on_change') ?? settingDef('rules.autobook_suspend_on_change')?.default) === 'on' ? 1 : 0;
  return (
    db
      .prepare(
        `SELECT 1 FROM bank_line_decision d WHERE d.workspace_id = @workspaceId AND d.proposed_rule_id = @rule AND ((@pauses = 1 AND d.rule_changed = 1 AND d.created_at > @since)
           OR (d.superseded_at > @since AND EXISTS (SELECT 1 FROM autobook_run r JOIN rule_autobook_grant g ON g.workspace_id = r.workspace_id AND g.id = r.grant_id
             WHERE r.workspace_id = d.workspace_id AND r.bank_txn_id = d.bank_txn_id AND r.outcome = 'booked' AND g.standard_id = @rule
               AND g.rowid >= (SELECT rowid FROM rule_autobook_grant WHERE workspace_id = @workspaceId AND id = @ref)) AND d.channel IS NOT NULL))`,
      )
      .get({ workspaceId, rule, ref, since, pauses }) !== undefined
  );
}

/**
 * How the right of a row stands now, whatever a person has said about it since: `on`, `off`, or `changed`, when what it stood for is no longer there. `seen` is
 * the newest grant or schedule, the record a later word would come after. A row opened again is measured by this, because the traces of
 * the earlier switching stay: a setting set back holds a value of its own, a dial family a level, a rule a grant that ended.
 */
export function standing(db: Database.Database, workspaceId: string, p: Pick<OpenRow, 'kind' | 'ref' | 'was_json'>): { readonly is: 'on' | 'off' | 'changed'; readonly seen: string | null } {
  const as = (is: 'on' | 'off' | 'changed', seen: string | null = null) => ({ is, seen });
  const get = (sql: string): Row | undefined => db.prepare(sql).get(workspaceId, p.ref) as Row | undefined;
  switch (p.kind) {
    case 'setting': {
      const def = settingDef(p.ref);
      const lands = p.was_json === null ? undefined : landAgentPower(p.ref, p.was_json);
      if (def === undefined || lands === undefined || !lands.off) return as('changed');
      const landed = lands.value ?? def.default;
      const now = settingInForce(db, workspaceId, p.ref) ?? def.default;
      return as(now !== landed && givesAgentMore(p.ref, now, landed) ? 'on' : 'off');
    }
    case 'autobook': {
      const rule = get('SELECT s.id FROM rule_autobook_grant g JOIN bank_standard s ON s.id = g.standard_id AND s.workspace_id = g.workspace_id WHERE g.workspace_id = ? AND g.id = ? AND s.superseded_at IS NULL');
      if (rule === undefined) return as('changed');
      const grants = db
        .prepare(
          `SELECT id, suspended_at, revoked_at FROM rule_autobook_grant g WHERE workspace_id = ? AND standard_id = ?
              AND rowid >= (SELECT rowid FROM rule_autobook_grant WHERE workspace_id = g.workspace_id AND id = ?) ORDER BY rowid`,
        )
        .all(workspaceId, rule['id'], p.ref) as { id: string; suspended_at: string | null; revoked_at: string | null }[];
      if (grants.some((g) => g.suspended_at === null && g.revoked_at === null)) return as('on');
      // A booking of it was corrected, while it was on (TILL paused it) or after: no wrong click, so it earns its uses again.
      if (grants.some((g) => g.suspended_at !== null) || correctedSince(db, workspaceId, String(rule['id']), p.ref)) return as('changed');
      return as('off', grants.at(-1)?.id ?? null);
    }
    case 'schedule': {
      const had = get('SELECT * FROM vorlage_schedule WHERE workspace_id = ? AND id = ?');
      if (had === undefined || vorlageInForce(db, workspaceId, had['series_id']) === undefined || asksOtherwise(db, workspaceId, p.ref, had['series_id'])) return as('changed');
      const now = db.prepare("SELECT * FROM vorlage_schedule WHERE workspace_id = ? AND series_id = ? AND status = 'active' ORDER BY rowid DESC").get(workspaceId, had['series_id']) as Row | undefined;
      if (now === undefined) return as('changed');
      if (now['mode'] === 'post') return as('on');
      const plan = (s: Row): string => JSON.stringify([s['every'], s['anchor_day'], s['start_date'], s['end_date'] ?? null, Object.entries(objectIn(s['asks_json']) ?? {}).sort(([a], [b]) => a.localeCompare(b))]);
      return plan(had) === plan(now) ? as('off', String(now['id'])) : as('changed');
    }
    case 'series': {
      const row = get("SELECT * FROM recurring_schedule WHERE workspace_id = ? AND id = ? AND status <> 'ended'");
      if (row === undefined) return as('changed');
      return as(Number(row['auto_issue']) === 1 || changeOf(row)?.['autoIssue'] === true ? 'on' : 'off');
    }
    case 'dial':
      return as(get('SELECT level FROM agent_dial WHERE workspace_id = ? AND capability = ?')?.['level'] === 'auto' ? 'on' : 'off');
    case 'grounding': {
      const row = get('SELECT ledger_grounding_enabled AS does FROM contact WHERE workspace_id = ? AND id = ? AND merged_into_id IS NULL');
      return as(row === undefined ? 'changed' : Number(row['does']) === 0 ? 'off' : 'on');
    }
    case 'automation': {
      const row = get('SELECT enabled AS does FROM automation_rule WHERE workspace_id = ? AND id = ? AND archived = 0');
      return as(row === undefined ? 'changed' : Number(row['does']) === 0 ? 'off' : 'on');
    }
  }
}

/** The stored value of a setting where it has one that counts; `getSetting` wants a context, and a backup has none. */
function settingInForce(db: Database.Database, workspaceId: string, key: string): SettingValue | undefined {
  const stored = db.prepare('SELECT value_json FROM workspace_setting WHERE workspace_id = ? AND key = ?').pluck().get(workspaceId, key) as string | undefined;
  const def = settingDef(key);
  if (stored === undefined || def === undefined) return undefined;
  try {
    const value = JSON.parse(stored) as unknown;
    return valueFitsSchema(def.schema, value) ? (value as SettingValue) : undefined;
  } catch {
    return undefined;
  }
}

/** A permission in words, for the question before a restore and the list after it. */
export interface ToldPower {
  readonly kind: AgentPowerKind;
  /** The setting key, the dial family, the rule, the Dauerbuchung, the Serie, the contact or the automation. */
  readonly ref: string;
  readonly name: { readonly en: string; readonly 'de-CH': string } | string;
  /** A setting's value in the backup. */
  readonly was?: SettingValue;
  /** Only for a list of what waits for a person: what the backup had let go, which is what the agent may do. */
  readonly allows?: readonly string[];
  /** The most a rule may book alone for one line. */
  readonly ceiling?: { readonly amountMinor: number; readonly currency: string };
  /** Which values a setting takes, for a person who wants another one than the backup's. */
  readonly schema?: SettingSchema;
  /** When a Dauerbuchung posts. */
  readonly rhythm?: { readonly every: string; readonly anchorDay: number; readonly start: string; readonly end: string | null };
}

/** A permission as the list tells it. `switchOn` is the call one press makes; its own right and refusals hold. */
export interface RestoredAgentPower extends ToldPower {
  readonly id: string;
  readonly switchOn: { readonly verb: string; readonly input: Readonly<Record<string, unknown>> };
  /** Why the last try was refused. */
  readonly refused?: { readonly error: string; readonly reason?: string; readonly at: string };
  /** For a person only: the right the switch wants and they do not hold. */
  readonly missingRight?: string;
  /** For a person only: a setting's value in force, which taking the switch back restores. */
  readonly now?: SettingValue;
  /** For a person only: the values of a setting that would give the agent more than `now`, where it has a list of them. */
  readonly wider?: readonly SettingValue[];
  /** For a person only: a family that asks by default (`vat-file`, `plugin-install`), so no press on several switches it on. */
  readonly oneByOne?: true;
}

const openRows = (ctx: WorkspaceContext): OpenRow[] => openRowsOf(ctx.store.db, ctx.workspaceId);

/** The words of one permission of a company: `db` is this book, or the books of a backup. */
function words(db: Database.Database, workspaceId: string, kind: AgentPowerKind, ref: string, was: SettingValue | undefined): ToldPower {
  const named = (sql: string): string => String(db.prepare(sql).pluck().get(workspaceId, ref));
  switch (kind) {
    case 'setting':
      return { kind, ref, name: settingDef(ref)?.label ?? ref, ...(was === undefined ? {} : { was, ...letGo(ref, was) }), ...(settingDef(ref) === undefined ? {} : { schema: settingDef(ref)!.schema }) };
    case 'autobook': {
      const g = db
        .prepare(
          `SELECT s.id AS ruleId, COALESCE(NULLIF(s.label, ''), s.counterparty_label) AS name, g.amount_ceiling_minor AS amountMinor, g.ceiling_currency AS currency
             FROM rule_autobook_grant g JOIN bank_standard s ON s.id = g.standard_id AND s.workspace_id = g.workspace_id WHERE g.workspace_id = ? AND g.id = ?`,
        )
        .get(workspaceId, ref) as { ruleId: string; name: string; amountMinor: number; currency: string };
      return { kind, ref: g.ruleId, name: g.name, ceiling: { amountMinor: g.amountMinor, currency: g.currency } };
    }
    case 'schedule': {
      const s = db.prepare('SELECT series_id, every, anchor_day AS anchorDay, start_date AS start, end_date AS end FROM vorlage_schedule WHERE workspace_id = ? AND id = ?').get(workspaceId, ref) as {
        series_id: string;
        every: string;
        anchorDay: number;
        start: string;
        end: string | null;
      };
      const { series_id, ...rhythm } = s;
      return { kind, ref, name: vorlageInForce(db, workspaceId, series_id)?.label ?? ref, rhythm };
    }
    case 'series':
      return { kind, ref, name: named("SELECT COALESCE(NULLIF(s.name, ''), c.name, s.id) FROM recurring_schedule s LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id WHERE s.workspace_id = ? AND s.id = ?") };
    case 'dial':
      return { kind, ref, name: ref };
    case 'grounding':
      return { kind, ref, name: named('SELECT name FROM contact WHERE workspace_id = ? AND id = ?') };
    case 'automation':
      return { kind, ref, name: named('SELECT name FROM automation_rule WHERE workspace_id = ? AND id = ?') };
  }
}

/** The Dauerbuchung as it was set, posting again, on the Vorlage in force today. */
export function scheduleAgain(db: Database.Database, workspaceId: string, id: string): Record<string, unknown> {
  const s = db.prepare('SELECT series_id, every, anchor_day, start_date, end_date, asks_json FROM vorlage_schedule WHERE workspace_id = ? AND id = ?').get(workspaceId, id) as Record<string, string | number | null>;
  return { vorlageId: vorlageInForce(db, workspaceId, s['series_id'])?.id, every: s['every'], anchorDay: s['anchor_day'], start: s['start_date'], end: s['end_date'], mode: 'post', asks: objectIn(s['asks_json']) ?? {} };
}

/** What a person calls the right of a row: a booking rule by its rule, everything else by its own row. */
export function toldRef(db: Database.Database, workspaceId: string, r: Pick<OpenRow, 'kind' | 'ref'>): string | undefined {
  if (r.kind !== 'autobook') return r.ref;
  return db.prepare('SELECT standard_id FROM rule_autobook_grant WHERE workspace_id = ? AND id = ?').pluck().get(workspaceId, r.ref) as string | undefined;
}

/** The call that switches the right of a row on as it was. */
export function switchOnCall(ctx: WorkspaceContext, r: OpenRow): RestoredAgentPower['switchOn'] {
  const was = wasOf(r);
  const switchOn: Record<AgentPowerKind, () => RestoredAgentPower['switchOn']> = {
    setting: () => ({ verb: 'settings_set', input: { key: r.ref, value: was } }),
    autobook: () => ({ verb: 'switch_on_restored_autobook', input: { id: r.id } }),
    schedule: () => ({ verb: 'set_vorlage_schedule', input: scheduleAgain(ctx.store.db, ctx.workspaceId, r.ref) }),
    series: () => ({ verb: 'update_recurring_schedule', input: { scheduleId: r.ref, patch: { autoIssue: true } } }),
    dial: () => ({ verb: 'set_agent_dial', input: { capability: r.ref, level: 'auto' } }),
    grounding: () => ({ verb: 'update_contact', input: { contactId: r.ref, patch: { ledgerGroundingEnabled: true } } }),
    automation: () => ({ verb: 'enable_automation_rule', input: { ruleId: r.ref } }),
  };
  return switchOn[r.kind]();
}

function told(ctx: WorkspaceContext, r: OpenRow): RestoredAgentPower {
  const switchOn = switchOnCall(ctx, r);
  const refused = r.refused_json === null ? {} : { refused: JSON.parse(r.refused_json) as NonNullable<RestoredAgentPower['refused']> };
  return { id: r.id, ...words(ctx.store.db, ctx.workspaceId, r.kind, r.ref, wasOf(r)), switchOn, ...refused, ...(personOnly(ctx) === undefined ? forPerson(ctx, r, switchOn) : {}) };
}

/** The right that already opens each kind on its own page; the list tells nothing a caller could not read there. */
export const POWER_READ_RIGHT: Readonly<Record<AgentPowerKind, string>> = { setting: 'read_master_data', autobook: 'read_sales', schedule: 'read_sales', series: 'read_sales', dial: 'manage_agent_dial', grounding: 'read_master_data', automation: 'read_automations' };

/**
 * What the restore of this company switched off and nobody has decided about since. Empty in every other company. `notShown`
 * counts those the caller has no right to read.
 */
export function listRestoredAgentPowers(ctx: WorkspaceContext): Result<{ powers: RestoredAgentPower[]; notShown?: number }> {
  const open = openRows(ctx);
  const shown = open.filter((r) => ctx.capabilities.assert(POWER_READ_RIGHT[r.kind]).ok);
  return ok({ powers: shown.map((r) => told(ctx, r)), ...(shown.length === open.length ? {} : { notShown: open.length - shown.length }) });
}

/** How many rights wait for a person, whoever asks. */
export const openPowerCount = (ctx: WorkspaceContext): number => openRows(ctx).length;

/** The kinds among them this caller may read on their own pages. */
export const readableOpenKinds = (ctx: WorkspaceContext): AgentPowerKind[] => [...new Set(openRows(ctx).map((r) => r.kind))].filter((kind) => ctx.capabilities.assert(POWER_READ_RIGHT[kind]).ok);

/** When the newest of them was switched off. */
export function openPowersSince(ctx: WorkspaceContext): string | undefined {
  const at = ctx.store.db.prepare('SELECT created_at FROM restored_agent_power WHERE workspace_id = ? AND id = ?').pluck();
  return openRows(ctx)
    .map((r) => String(at.get(ctx.workspaceId, r.reopens ?? r.id)))
    .sort()
    .at(-1);
}

/** What only a person's list says besides, because only a person acts on it: the agent's answer stays as it was. */
function forPerson(ctx: WorkspaceContext, r: OpenRow, switchOn: RestoredAgentPower['switchOn']): Pick<RestoredAgentPower, 'missingRight' | 'now' | 'wider' | 'oneByOne'> {
  const missing = requiredCapabilitiesFor(switchOn.verb, { ...switchOn.input }).find((right) => !ctx.capabilities.assert(right).ok);
  const now = r.kind === 'setting' && settingDef(r.ref) !== undefined ? getSetting<SettingValue>(ctx, r.ref) : undefined;
  const wider = now === undefined ? undefined : widerValues(r.ref, now);
  return {
    ...(missing === undefined ? {} : { missingRight: missing }),
    ...(now === undefined ? {} : { now, ...(wider === undefined ? {} : { wider }) }),
    ...(r.kind === 'dial' && STRONG_DEFAULT_ASK_CAPABILITIES.has(r.ref) ? { oneByOne: true as const } : {}),
  };
}

/**
 * These acts are a person's: an agent never widens itself, and never takes from the list what a person was to read. Nor does a released Vorschlag,
 * a plugin or a rule, which run under a person's name.
 */
export function personOnly(ctx: WorkspaceContext): Err | undefined {
  return notAPersonsWord(ctx) ? (err('human_only', { reason: 'only a person decides what an agent may do again after a restore' }) as Err) : undefined;
}

/**
 * A booking rule books its lines alone again, up to the ceiling it had. A NEW grant in the name of the person who pressed: the one
 * from the backup stays revoked, because it names a person who gave it for other books. What `grant_rule_autobook` refuses
 * about the rule as it stands now is refused here too; only the uses it wants are not counted again. `ceilingMinor` (N04, a typed ceiling)
 * stands in place of the ceiling it had, which the new grant keeps beside it.
 */
export function switchOnRestoredAutobook(ctx: WorkspaceContext, input: { id?: unknown; ceilingMinor?: unknown; idempotencyKey?: unknown }): Result {
  const refused = personOnly(ctx);
  if (refused !== undefined) return refused;
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const guard = requireString(input.id, 'id') ?? requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const mistyped = typedCeilingRefusal(ctx, input.ceilingMinor);
  if (mistyped !== undefined) return mistyped;
  const typed = input.ceilingMinor as number | undefined;
  const id = input.id as string;
  const memo = JSON.stringify(['switch_on_restored_autobook', id, input.idempotencyKey]);
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, memo, 'switch_on_restored_autobook');
  if (replayed !== undefined) return replayed;
  if (!autobookOn(ctx)) return err('autobook_off', { setting: 'rules.autobook' });
  const judged = (): { grant: { standard_id: string; amount_ceiling_minor: number; ceiling_currency: string; clean_uses: number } } | { refusal: Result } => {
    const row = openRows(ctx).find((r) => r.id === id && r.kind === 'autobook');
    if (row === undefined) return { refusal: err('restored_power_not_open', { id, reason: 'it is switched on already, was left off, or its rule was changed since' }) };
    const grant = ctx.store.db.prepare('SELECT standard_id, amount_ceiling_minor, ceiling_currency, clean_uses FROM rule_autobook_grant WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, row.ref) as {
      standard_id: string;
      amount_ceiling_minor: number;
      ceiling_currency: string;
      clean_uses: number;
    };
    const rule = readLiveRule(ctx, grant.standard_id);
    if (rule === undefined || rule.scope !== 'bank') return { refusal: err('rule_not_found', { standardId: grant.standard_id }) };
    const eligible = autobookEligibility(ctx, rule);
    if (!eligible.eligible) return { refusal: err('autobook_not_eligible', { standardId: grant.standard_id, reason: eligible.reason }) };
    const had = { amountMinor: grant.amount_ceiling_minor, currency: grant.ceiling_currency };
    // What it earned anew in this company counts where that is more.
    const anew = typed === undefined ? undefined : grantBlockedBy(ctx, grant.standard_id).ceiling;
    const best = anew !== undefined && anew.currency === had.currency && anew.amountMinor > had.amountMinor ? anew : had;
    const above = typed === undefined ? undefined : ceilingAboveEarned(ctx, grant.standard_id, typed, best);
    return above === undefined ? { grant } : { refusal: above };
  };
  const first = judged();
  if ('refusal' in first) return first.refusal;
  return ctx.store.rememberIdempotent(ctx.workspaceId, memo, 'switch_on_restored_autobook', () => {
    // Under the write lock: another window may have pressed meanwhile (the partial unique index would refuse a second grant).
    const now = judged();
    if ('refusal' in now) return now.refusal;
    const { grant } = now;
    const ceilingMinor = typed ?? grant.amount_ceiling_minor;
    const computed = typed === undefined ? null : grant.amount_ceiling_minor;
    const grantId = insertGrant(ctx, { standardId: grant.standard_id, ceilingMinor, currency: grant.ceiling_currency, cleanUses: grant.clean_uses, computed });
    markSettled(ctx, id, 'on', ctx.clock.now(), ceilingMinor === grant.amount_ceiling_minor ? undefined : ceilingMinor);
    return ok({ grantId, standardId: grant.standard_id, ceilingMinor, currency: grant.ceiling_currency });
  });
}

/** «Aus lassen»: these stay off and leave the list. Nothing is switched; the pages of the settings keep every way to do it later. */
export function leaveRestoredAgentPowersOff(ctx: WorkspaceContext, input: { ids?: unknown; idempotencyKey?: unknown }): Result {
  const refused = personOnly(ctx);
  if (refused !== undefined) return refused;
  const capable = ctx.capabilities.assert('manage_settings');
  if (!capable.ok) return capable;
  if (!Array.isArray(input.ids) || input.ids.length === 0 || !input.ids.every((i) => typeof i === 'string')) return err('invalid_input', { field: 'ids' });
  const guard = requireString(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const ids = [...new Set(input.ids as string[])];
  return ctx.store.rememberIdempotent(ctx.workspaceId, input.idempotencyKey as string, 'leave_restored_agent_powers_off', () => {
    const open = new Set(openRows(ctx).map((r) => r.id));
    const at = ctx.clock.now();
    const left = ids.filter((id) => open.has(id));
    for (const id of left) markSettled(ctx, id, 'left_off', at);
    return ok({ leftOff: left });
  });
}
