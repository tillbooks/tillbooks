/**
 * G04 item 18, option C: WHAT COULD BE ADDED NOW («Recht hinzufügen»), one kind at a time: the rights the agent does not have, each with
 * the call that gives it and, when that call would be refused today, by what. `apply_restored_agent_powers` takes an entry as
 * `{kind, ref}` with the value it `needs`. Read-only; the caller is told only a kind they may read on its own page.
 */
import type Database from 'better-sqlite3';

import { requiredCapabilitiesFor } from '../access/actionCapabilities.js';
import { readDialLevel, DIAL_CAPABILITIES } from '../agent/dial.js';
import { isNotAutomatable } from '../automation/denylist.js';
import { sameRuleProblem } from '../automation/sameRule.js';
import { grantBlockedBy } from '../banking/autobook.js';
import { readLiveRule, recipeOfRow } from '../banking/bankStandards.js';
import type { WorkspaceContext } from '../context.js';
import { err, ok, type Err, type Result } from '../result.js';
import { containsText } from '../search/contains.js';
import { AGENT_POWER_LANDING, widerValues } from '../settings/agentPowerSettings.js';
import { settingDef, type SettingSchema, type SettingValue } from '../settings/registry.js';
import { getSetting } from '../settings/settings.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { nameOf } from './restoredPowerChoices.js';
import { AGENT_POWER_KINDS, listRestoredAgentPowers, openRowsOf, personOnly, POWER_READ_RIGHT, toldRef, type AgentPowerKind, type ToldPower } from './restoredPowers.js';

export interface AddablePower {
  readonly kind: AgentPowerKind;
  readonly ref: string;
  readonly name: ToldPower['name'];
  /** A setting's value today. */
  readonly now?: SettingValue;
  /** The values that would give the agent more than `now`, where the setting has a list of them; else its schema says what fits. */
  readonly wider?: readonly SettingValue[];
  readonly schema?: SettingSchema;
  /** The ceiling a booking rule has earned. */
  readonly ceiling?: { readonly amountMinor: number; readonly currency: string };
  /** How a Dauerbuchung proposes today. */
  readonly rhythm?: ToldPower['rhythm'];
  /** The amounts a Vorlage asks for (`value.asks`, by leg), with the one it proposes today. */
  readonly asks?: readonly { readonly leg: number; readonly label: string; readonly amountMinor?: number }[];
  /** What a value has to name before this can be given. */
  readonly needs?: readonly string[];
  readonly switchOn: { readonly verb: string; readonly input: Readonly<Record<string, unknown>> };
  /** What refuses it today, as the call itself would. */
  readonly blocked?: Err;
}

export const ADDABLE_LIMIT = 50;
export const ADDABLE_LIMIT_MAX = 200;

type Found = Omit<AddablePower, 'kind'>;

function settings(ctx: WorkspaceContext): Found[] {
  return Object.keys(AGENT_POWER_LANDING).flatMap((key): Found[] => {
    const def = settingDef(key);
    if (def === undefined) return [];
    const now = getSetting<SettingValue>(ctx, key);
    const wider = widerValues(key, now);
    if (wider?.length === 0) return [];
    return [{ ref: key, name: def.label, now, ...(wider === undefined ? {} : { wider }), schema: def.schema, needs: ['value'], switchOn: { verb: 'settings_set', input: { key } } }];
  });
}

const named = (db: Database.Database, sql: string, workspaceId: string): { ref: string; name: string }[] => db.prepare(sql).all(workspaceId) as { ref: string; name: string }[];

/** What a Dauerbuchung on this Vorlage has to name: its rhythm, and an amount for each leg the Vorlage asks for; as it proposes today, where it does. */
function scheduleNeeds(ctx: WorkspaceContext, vorlageId: string): Pick<Found, 'needs' | 'asks' | 'rhythm'> {
  const rule = readLiveRule(ctx, vorlageId);
  const legs = (rule === undefined ? null : recipeOfRow(rule)) ?? [];
  const today = ctx.store.db
    .prepare(
      `WITH RECURSIVE v(id, before) AS (SELECT id, replaces_id FROM bank_standard WHERE workspace_id = ? AND id = ?
         UNION SELECT s.id, s.replaces_id FROM bank_standard s JOIN v ON s.id = v.before WHERE s.workspace_id = ?)
       SELECT every, anchor_day AS anchorDay, start_date AS start, end_date AS end, asks_json AS asks FROM vorlage_schedule
        WHERE workspace_id = ? AND status = 'active' AND series_id IN (SELECT id FROM v)`,
    )
    .get(ctx.workspaceId, vorlageId, ctx.workspaceId, ctx.workspaceId) as { every: string; anchorDay: number; start: string; end: string | null; asks: string | null } | undefined;
  const given = JSON.parse(today?.asks ?? '{}') as Record<string, number>;
  const asks = legs.flatMap((leg, i) => (leg.amount.kind === 'ask' ? [{ leg: i, label: leg.amount.label, ...(given[i] === undefined ? {} : { amountMinor: given[i] }) }] : []));
  const { asks: _asks, ...rhythm } = today ?? {};
  return { needs: ['every', 'anchorDay', 'start', ...(asks.length === 0 ? [] : ['asks'])], ...(asks.length === 0 ? {} : { asks }), ...(today === undefined ? {} : { rhythm: rhythm as NonNullable<AddablePower['rhythm']> }) };
}

const RULE_NAME = "COALESCE(NULLIF(s.label, ''), s.counterparty_label)";

const FINDERS: Readonly<Record<AgentPowerKind, (ctx: WorkspaceContext) => Found[]>> = {
  setting: settings,
  autobook: (ctx) =>
    named(
      ctx.store.db,
      `SELECT s.id AS ref, ${RULE_NAME} AS name FROM bank_standard s WHERE s.workspace_id = ? AND s.superseded_at IS NULL AND s.scope = 'bank'
          AND NOT EXISTS (SELECT 1 FROM rule_autobook_grant g WHERE g.workspace_id = s.workspace_id AND g.standard_id = s.id AND g.suspended_at IS NULL AND g.revoked_at IS NULL) ORDER BY name, s.id`,
      ctx.workspaceId,
    ).map((r) => {
      const { blocked, ceiling } = grantBlockedBy(ctx, r.ref);
      return { ...r, ...(ceiling === undefined ? {} : { ceiling }), switchOn: { verb: 'grant_rule_autobook', input: { standardId: r.ref } }, ...(blocked === undefined ? {} : { blocked }) };
    }),
  // A Vorlage that posts already is no right to add; the version a person confirmed is the one in force.
  schedule: (ctx) =>
    named(
      ctx.store.db,
      `SELECT s.id AS ref, ${RULE_NAME} AS name FROM bank_standard s WHERE s.workspace_id = ? AND s.superseded_at IS NULL AND s.scope = 'manual'
          AND NOT EXISTS (SELECT 1 FROM vorlage_schedule v WHERE v.workspace_id = s.workspace_id AND v.status = 'active' AND v.mode = 'post' AND v.post_version_id = s.id) ORDER BY name, s.id`,
      ctx.workspaceId,
    ).map((r) => ({ ...r, ...scheduleNeeds(ctx, r.ref), switchOn: { verb: 'set_vorlage_schedule', input: { vorlageId: r.ref, mode: 'post' } } })),
  series: (ctx) =>
    named(
      ctx.store.db,
      `SELECT s.id AS ref, COALESCE(NULLIF(s.name, ''), c.name, s.id) AS name FROM recurring_schedule s LEFT JOIN contact c ON c.id = s.contact_id AND c.workspace_id = s.workspace_id
        WHERE s.workspace_id = ? AND s.status <> 'ended' AND s.auto_issue = 0 ORDER BY name, s.id`,
      ctx.workspaceId,
    ).map((r) => ({ ...r, switchOn: { verb: 'update_recurring_schedule', input: { scheduleId: r.ref, patch: { autoIssue: true } } } })),
  dial: (ctx) =>
    DIAL_CAPABILITIES.filter((family) => readDialLevel(ctx, family) !== 'auto').map((family) => ({ ref: family, name: family, switchOn: { verb: 'set_agent_dial', input: { capability: family, level: 'auto' } } })),
  grounding: (ctx) =>
    named(ctx.store.db, 'SELECT id AS ref, name FROM contact WHERE workspace_id = ? AND ledger_grounding_enabled = 0 AND merged_into_id IS NULL ORDER BY name, id', ctx.workspaceId).map((r) => ({
      ...r,
      switchOn: { verb: 'update_contact', input: { contactId: r.ref, patch: { ledgerGroundingEnabled: true } } },
    })),
  automation: (ctx) =>
    (
      ctx.store.db
        .prepare('SELECT id, name, trigger_event, condition, action_tool, action_input, created_by FROM automation_rule WHERE workspace_id = ? AND enabled = 0 AND archived = 0 ORDER BY name, id')
        .all(ctx.workspaceId) as { id: string; name: string; trigger_event: string; condition: string; action_tool: string; action_input: string; created_by: string }[]
    ).map((r) => {
      const blocked = isNotAutomatable(r.action_tool) ? (err('action_not_automatable', { ruleId: r.id, tool: r.action_tool }) as Err) : sameRuleProblem(ctx, r, r.id, 'on');
      return { ref: r.id, name: r.name, switchOn: { verb: 'enable_automation_rule', input: { ruleId: r.id } }, ...(blocked === undefined ? {} : { blocked }) };
    }),
};

/** The right the call asks of this caller, when they do not hold it. An agent is told the one answer it always gets. */
function whoBlocks(ctx: WorkspaceContext, p: Found): Err | undefined {
  const person = personOnly(ctx);
  if (person !== undefined) return person;
  for (const right of requiredCapabilitiesFor(p.switchOn.verb, { ...p.switchOn.input })) {
    const held = ctx.capabilities.assert(right);
    if (!held.ok) return held;
  }
  return undefined;
}

/** `list_restored_agent_powers {addable, search?, limit?}`: the list, and what of one kind could be added to it. */
export function listWithAddable(ctx: WorkspaceContext, input: { addable?: unknown; search?: unknown; limit?: unknown }): Result {
  const kind = input.addable as AgentPowerKind;
  if (!AGENT_POWER_KINDS.includes(kind)) return err('invalid_input', { field: 'addable', allowed: [...AGENT_POWER_KINDS] });
  if (input.search !== undefined && typeof input.search !== 'string') return err('invalid_input', { field: 'search' });
  const limit = input.limit ?? ADDABLE_LIMIT;
  if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > ADDABLE_LIMIT_MAX) return err('invalid_input', { field: 'limit', min: 1, max: ADDABLE_LIMIT_MAX });
  const mayRead = ctx.capabilities.assert(POWER_READ_RIGHT[kind]);
  if (!mayRead.ok) return mayRead;
  const list = listRestoredAgentPowers(ctx);
  return list.ok ? ok({ ...list, ...addableAgentPowers(ctx, kind, (input.search as string | undefined) ?? '', limit as number) }) : list;
}

/**
 * What a person may add in the QUESTION before a restore: rights whose rule, contact or setting the backup holds and that were not on. The finders
 * read the backup as if it were the book (`db` is its snapshot, opened read-only). A dial family is never offered: it does not come along (D103).
 * Who may give what is judged in the new company, by the verb itself. A backup from before a column a finder reads offers nothing of that kind.
 */
export function addableInBackup(ctx: WorkspaceContext, snapshot: Database.Database, workspaceId: string, listed: readonly Pick<ToldPower, 'kind' | 'ref'>[], search: string): { addable: AddablePower[]; more: number } {
  const inBackup: WorkspaceContext = { ...ctx, workspaceId, store: { db: snapshot } as SqliteStore };
  const names = new Set(listed.map((p) => nameOf(snapshot, workspaceId, p.kind, p.ref)));
  const addable: AddablePower[] = [];
  let more = 0;
  for (const kind of AGENT_POWER_KINDS) {
    if (kind === 'dial') continue;
    let found: Found[];
    try {
      found = FINDERS[kind](inBackup);
    } catch (e) {
      if (/no such (column|table)/.test((e as Error).message)) continue;
      throw e;
    }
    const open = found.filter((p) => p.blocked === undefined && !names.has(nameOf(snapshot, workspaceId, kind, p.ref)) && isWanted(p, search));
    addable.push(...open.slice(0, ADDABLE_LIMIT).map((p) => ({ kind, ...p })));
    more += Math.max(0, open.length - ADDABLE_LIMIT);
  }
  return { addable, more };
}

const isWanted = (p: Found, search: string): boolean => {
  const wanted = search.trim().toLowerCase();
  return [p.ref, ...(typeof p.name === 'string' ? [p.name] : Object.values(p.name))].some((n) => containsText(n.toLowerCase(), wanted));
};

/** What of `kind` is off and not in the list already; `more` counts what `limit` left out. */
export function addableAgentPowers(ctx: WorkspaceContext, kind: AgentPowerKind, search: string, limit: number): { addable: AddablePower[]; more: number } {
  const db = ctx.store.db;
  // By name: a Dauerbuchung stands in the list by its schedule and is found here by its Vorlage.
  const name = (ref: string): string => nameOf(db, ctx.workspaceId, kind, ref);
  const inList = new Set(openRowsOf(db, ctx.workspaceId).filter((r) => r.kind === kind).map((r) => name(toldRef(db, ctx.workspaceId, r) ?? r.ref)));
  const found = FINDERS[kind](ctx).filter((p) => !inList.has(name(p.ref)) && isWanted(p, search));
  const addable = found.slice(0, limit).map((p): AddablePower => {
    const blocked = whoBlocks(ctx, p) ?? p.blocked;
    return { kind, ...p, ...(blocked === undefined ? {} : { blocked }) };
  });
  return { addable, more: found.length - addable.length };
}
