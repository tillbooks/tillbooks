/**
 * D172, the workspace settings verbs and the typed accessor every capability reads a setting through.
 *
 * READS ARE CHEAP: `getSetting` is one primary-key lookup, no capability check (the caller already
 * passed its own) and no audit. A missing row is the registry default; a stored value that no longer
 * fits the key's schema (a bound tightened in a later build) is the default too, so a read never throws
 * and never hands a caller a value the registry would refuse.
 *
 * EVERY CHANGE IS AUDITED AND IDEMPOTENT ON ROWS. `settings_set` and `settings_reset` write the row (or
 * remove it, for a reset), append one `workspace_setting_change` row naming the old value, the new value,
 * the actor, the seat, how the change came about, the approver of a Vorschlag and the capability it was
 * checked against (D202; a reason is optional and stored as written), and append one A03 audit-chain row,
 * all in ONE transaction under the call's idempotency key: a replay answers the stored result and writes
 * nothing.
 * A set to the value already in force, or a reset of a setting that holds no override, changes nothing
 * and records nothing (`changed: false`), so a person pressing Save twice does not grow the history.
 *
 * §H-TENANT: every statement is scoped by `ctx.workspaceId`.
 */

import type { WorkspaceContext } from '../context.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { afterBelegnummerSettingChange, refuseBelegnummerSetting } from '../ledger/entryNumber.js';
// A10 US-A10.15: the start numbers of the document series (forward only, a reason after a migration or a gap).
import { numberStartLapsed, recordNumberStart, refuseNumberStartSetting, refuseZoneChangeBackdates } from '../sales/documentNumbering.js';
import { heldCapabilityFor, isGovernedSeat } from '../access/capability.js';
import { AGENT_ACTOR, isTokenActor } from '../access/actors.js';
import { isPluginCallActor } from '../plugins/callScope.js';
import { approvingActionIds } from '../agent/approving.js';
import { briefSectionsProblem } from '../hausbuch/sections.js';
import { personOnlySkipsAdded, setupListProblem } from '../onboarding/setupRules.js';
import { SETUP_SKIPPED_STEPS_KEY } from '../onboarding/setupSettings.js';
import { isPersonOnlyQuestionKey, PERSON_ONLY_QUESTION_REFUSAL } from '../onboarding/setupCatalog.js';
import { SETTINGS_AREA_DEFS, parseSettingsSections, settingsSectionsProblem, type SettingsArea } from './areas.js';
import { ownerWordExcludedProblem } from '../agent/ownerWordExcluded.js';
import { grantFamiliesProblem } from '../agent/grantFamilies.js';
import { PERSONNEL_RIGHTS } from '../agent/personnelNeeds.js';
import { sodRulesProblem } from '../access/sodRules.js';
import { applyAccessChange, judgeAccessChange } from '../access/accessWrite.js';
// Verkauf S1a (D232): the bank account per currency, checked against this book's accounts (a leaf module).
import { readAccountNumber } from '../accounts/number.js';
import { ACCOUNT_MAPPING_KEY, accountMappingProblem } from '../sales/accountMapping.js';
import { reservedBalanceAccountReason } from '../accruals/lines.js';
import { presentationOf, type SettingPresentation } from './presentation.js';
import { GROUP_COMPANY_SETTINGS } from './groupSettings.js';
import { groupFactsOf } from '../intercompany/groupFacts.js';
import { bookToday } from '../time/day.js';
import { isRealIsoDay } from '../vat/dueDate.js';
import {
  SETTINGS,
  retiredSetting,
  settingDef,
  valueFitsSchema,
  type LocalisedText,
  type SettingDef,
  type SettingSchema,
  type SettingValue,
} from './registry.js';
import { controlSettingRefusal } from '../access/controlSettings.js';
import { stockAccountMove } from '../inventory/stockAccount.js';
// D282 (Lohn L1): `payroll.mode = inhouse` stays unreachable until the in-house engine is complete.
import { payrollModeWriteRefusal } from '../payroll/mode.js';
import { refuseCashTransitAccount, refuseTransferAccount } from '../banking/onTheWay.js';
import { CASH_TRANSIT_SETTING, TRANSFER_ACCOUNT_SETTING } from '../banking/transferSettings.js';
import { refuseDifferenceAccounts } from '../payments/differenceAccounts.js';
import { DIFFERENCE_ACCOUNT_SETTINGS } from './differenceAccountSettings.js';
import { RATES_LOAD_CURRENCIES_SETTING, RATES_LOAD_TIME_SETTING, isRatesLoadTime, ratesLoadCurrenciesProblem } from '../fx/rateLoadSettings.js';
import { NEW_RULE_TIME_SETTING, isRuleTime } from '../automation/newRuleTime.js';
import { LOT_NUMBER_PATTERN_SETTING, lotNumberPatternProblem } from '../inventory/lotNumberPattern.js';
import { PUBLIC_HOLIDAY_FORMS, unreadableHoliday } from '../payroll/absenceDays.js';
import { computeTrialBalance } from '../reports/statements.js';
// G24 K1: the one configuration ledger every configuration writer calls.
import { byHand, recordConfigChange } from '../customization/package/ledger.js';
import { settleRestoredPower } from '../data/restoredPowerSettled.js';
import { givesAgentMore } from './agentPowerSettings.js';
import { refuseItemNumberRanges } from '../sales/itemNumberRanges.js';
import { refuseDefaultContactTemplate } from '../sales/contactTemplateDefault.js';

/** What `settings_list` and `settings_get` say about one setting. */
export type SettingView = {
  key: string;
  value: SettingValue;
  default: SettingValue;
  overridden: boolean;
  schema: SettingSchema;
  owningCapability: string;
  dialCapability: string;
  area: { id: string; label: LocalisedText };
  label: LocalisedText;
  description: LocalisedText;
  /** N02/N04 (D183): only a person may change it; a governed seat is refused `human_only`. */
  humanOnly: boolean;
  /**
   * A41 (D184 point 6): an ASK-FIRST setting. `answered` is false until a person in this workspace set it;
   * while false, the behaviour that reads it stays conservative and `default` is only the suggestion.
   * Always present; `answered` is true for every setting that is not ask first.
   */
  askFirst: boolean;
  answered: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  /**
   * Critic (D172 r1): a stored override that no longer fits the key's schema (a bound tightened in a later
   * build, a hand-edited row) is IGNORED and the default applies. `stale: true` says so, and
   * `ignoredStoredValue` carries the raw stored JSON, so the person sees why the history's last value is
   * not the value in force and can reset or set it. Absent `stale` (false) means no ignored row.
   */
  stale: boolean;
  ignoredStoredValue: string | null;
  /**
   * D202: how the setting is shown and found (`./presentation.ts`): its area of the ten (`section`), the
   * sub-heading, a plain label, a label per enum value and the search words.
   */
  section: SettingsArea;
  presentation: Pick<SettingPresentation, 'subgroup' | 'label' | 'valueLabels' | 'keywords' | 'widensAgent'>;
};

/** D202: one of the ten areas as `settings_list` answers it. */
export type SettingsAreaView = {
  id: SettingsArea;
  label: LocalisedText;
  icon: string;
  keywords: { en: readonly string[]; 'de-CH': readonly string[] };
  pages: { id: string; route: string; label: LocalisedText; keywords: { en: readonly string[]; 'de-CH': readonly string[] } }[];
  /** The owner lets the agent change this area's non-protected settings without a Vorschlag (live grant). */
  agentMayChange: boolean;
};

export type SettingsListOk = {
  settings: SettingView[];
  /** A41 (D184 point 6): the ask-first settings no person answered yet, by key: the open questions. */
  unanswered: string[];
  /** D202: the ten areas, in the order the Einstellungen home shows them. */
  areas: SettingsAreaView[];
};
export type SettingsGetOk = { setting: SettingView; aliasOf?: string };
export type SettingsSetOk = {
  key: string;
  value: SettingValue;
  previousValue: SettingValue;
  overridden: boolean;
  changed: boolean;
  changeId: string | null;
};

interface StoredRow {
  value_json: string;
  updated_at: string;
  updated_by: string;
}

function storedRow(ctx: WorkspaceContext, key: string, now?: string): StoredRow | undefined {
  const row = ctx.store.db
    .prepare('SELECT value_json, updated_at, updated_by FROM workspace_setting WHERE workspace_id = ? AND key = ?')
    .get(ctx.workspaceId, key) as StoredRow | undefined;
  // A key whose stored value holds only for a while (a start number holds for the year it was set in, A10
  // US-A10.15) reads a lapsed row as absent: the default is in force, and setting the old value again is a change.
  // The lapse is judged on the act's own instant when the act passes one (critic r2 R2-2: one clock read per act).
  const lapsed = SETTING_RULES[key]?.lapsed;
  if (row !== undefined && lapsed !== undefined && lapsed(ctx, key, now ?? ctx.clock.now())) return undefined;
  return row;
}

/** The stored value when it parses and fits the schema; undefined otherwise (the default applies). */
function storedValue(def: SettingDef, row: StoredRow | undefined): SettingValue | undefined {
  if (row === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value_json);
  } catch {
    return undefined;
  }
  return valueFitsSchema(def.schema, parsed) ? parsed : undefined;
}

/**
 * THE TYPED ACCESSOR. The value in force for `key` in this workspace: the stored override, else the
 * registry default. Throws on a key the registry does not know, because that is a programming error in
 * the calling capability (a typo), never user input; user input reaches `settings_get`, which refuses.
 */
export function getSetting<T extends SettingValue = SettingValue>(ctx: WorkspaceContext, key: string): T {
  const def = settingDef(key);
  if (def === undefined) throw new Error(`getSetting: '${key}' is not in the settings registry (src/core/settings/registry.ts)`);
  return (storedValue(def, storedRow(ctx, key)) ?? def.default) as T;
}

/**
 * Every value a setting ever had in this workspace: its default, each value the change ledger names, and today's. For a
 * reader that must recognise what was booked under an earlier value (an account that was changed since).
 */
export function everySettingValue(ctx: WorkspaceContext, key: string): SettingValue[] {
  const out = new Set<SettingValue>([getSetting(ctx, key)]);
  const def = settingDef(key);
  if (def !== undefined) out.add(def.default);
  const rows = ctx.store.db.prepare('SELECT old_value_json, new_value_json FROM workspace_setting_change WHERE workspace_id = ? AND key = ?').all(ctx.workspaceId, key) as {
    old_value_json: string | null;
    new_value_json: string | null;
  }[];
  for (const r of rows) for (const json of [r.old_value_json, r.new_value_json]) if (json !== null) out.add(JSON.parse(json) as SettingValue);
  return [...out];
}

/**
 * D257 item 5: does ANY workspace of this book hold `value` for `key`? For the one setting that governs a property
 * of a door rather than of a workspace: the HTTP door's tool list (`agent.http_tools`), because the MCP handshake
 * names no workspace. It deliberately reads across the book's active (not archived) workspaces and answers one
 * boolean: no row, value or workspace id leaves it. The one bit it shares is the length of a tool list, which the
 * setting's description states (it applies to the whole book). A stored value that does not fit the schema
 * counts as the default, as everywhere. Throws on a key the registry does not know (a programming error).
 */
export function anyWorkspaceHoldsSetting(store: SqliteStore, key: string, value: SettingValue): boolean {
  const def = settingDef(key);
  if (def === undefined) throw new Error(`anyWorkspaceHoldsSetting: '${key}' is not in the settings registry (src/core/settings/registry.ts)`);
  // An archived mandate takes no writes, so its value could not be reset there: it does not hold the door (critic note 5).
  const rows = store.db
    .prepare(
      'SELECT s.value_json, s.updated_at, s.updated_by FROM workspace_setting s JOIN workspace w ON w.id = s.workspace_id WHERE s.key = ? AND w.archived = 0',
    )
    .all(key) as StoredRow[];
  return rows.some((row) => storedValue(def, row) === value);
}

/**
 * A41 (D184 point 6): has a person answered this ask-first setting, and with what? `answered` is true once a
 * stored value that fits the schema exists for the workspace (only a person can write one: an ask-first
 * setting is human-only); a setting that is not ask first is always answered. Never throws for a known key.
 */
export function settingAnswer<T extends SettingValue = SettingValue>(ctx: WorkspaceContext, key: string): { answered: boolean; value: T } {
  const def = settingDef(key);
  if (def === undefined) throw new Error(`settingAnswer: '${key}' is not in the settings registry (src/core/settings/registry.ts)`);
  const stored = storedValue(def, storedRow(ctx, key));
  return { answered: def.askFirst !== true || stored !== undefined, value: (stored ?? def.default) as T };
}

/** The value a behaviour may act on: null while an ask-first setting is unanswered (the conservative state). */
export function answeredSetting<T extends SettingValue = SettingValue>(ctx: WorkspaceContext, key: string): T | null {
  const a = settingAnswer<T>(ctx, key);
  return a.answered ? a.value : null;
}

/**
 * D282 (Lohn L1): the values a person is offered. `payroll.mode = inhouse` is left out of the served schema while
 * `PAYROLL_INHOUSE_READY` is false (a write of it is refused anyway), unless the book already holds it (a test
 * fixture), so the Studio `Select` never shows a value it cannot save. Every other key is served as registered.
 */
function offeredSchema(def: SettingDef, stored: SettingValue | undefined): SettingDef['schema'] {
  if (def.key !== 'payroll.mode' || def.schema.type !== 'enum' || stored === 'inhouse') return def.schema;
  if (payrollModeWriteRefusal('inhouse') === null) return def.schema;
  return { ...def.schema, values: def.schema.values.filter((v) => v !== 'inhouse') };
}

function viewOf(ctx: WorkspaceContext, def: SettingDef): SettingView {
  const row = storedRow(ctx, def.key);
  const stored = storedValue(def, row);
  const shown = presentationOf(def.key, def.label);
  return {
    key: def.key,
    value: stored ?? def.default,
    default: def.default,
    overridden: stored !== undefined,
    schema: offeredSchema(def, stored),
    owningCapability: def.owningCapability,
    dialCapability: def.dialCapability,
    area: def.area,
    label: def.label,
    description: def.description,
    humanOnly: def.humanOnly === true,
    askFirst: def.askFirst === true,
    answered: def.askFirst !== true || stored !== undefined,
    updatedAt: row?.updated_at ?? null,
    updatedBy: row?.updated_by ?? null,
    stale: row !== undefined && stored === undefined,
    ignoredStoredValue: row !== undefined && stored === undefined ? row.value_json : null,
    section: shown.area,
    presentation: {
      subgroup: shown.subgroup,
      label: shown.label,
      ...(shown.valueLabels !== undefined ? { valueLabels: shown.valueLabels } : {}),
      keywords: shown.keywords,
      ...(shown.widensAgent === true ? { widensAgent: true } : {}),
    },
  };
}

/**
 * D196: the value in force for `key` WITH its attribution: who stored it and when (null for the registry
 * default). For a behaviour whose grant must name the person who gave it (`agent.decide_proposals`).
 * Throws on a key the registry does not know, exactly as `getSetting` does.
 */
export function settingInForce<T extends SettingValue = SettingValue>(
  ctx: WorkspaceContext,
  key: string,
): { value: T; overridden: boolean; stale: boolean; updatedBy: string | null; updatedAt: string | null } {
  const def = settingDef(key);
  if (def === undefined) throw new Error(`settingInForce: '${key}' is not in the settings registry (src/core/settings/registry.ts)`);
  const row = storedRow(ctx, key);
  const stored = storedValue(def, row);
  return {
    value: (stored ?? def.default) as T,
    overridden: stored !== undefined,
    // A stored row that no longer fits the schema (ignored; the default applies). A caller that must fail
    // closed reads this rather than the default (critic D196 round 2 L1).
    stale: row !== undefined && stored === undefined,
    updatedBy: stored !== undefined ? (row?.updated_by ?? null) : null,
    updatedAt: stored !== undefined ? (row?.updated_at ?? null) : null,
  };
}

/** The company-scope Konzern keys (`groupSettings.ts`), listed only inside a group at `intercompany` (US-A46.22). */
const GROUP_COMPANY_KEYS: ReadonlySet<string> = new Set(GROUP_COMPANY_SETTINGS.map((d) => d.key));

export function settingsList(ctx: WorkspaceContext): Result<SettingsListOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  // A46 K2 (US-A46.22, D278; code critic F2): the company's Konzernkonto keys are listed only to a company of a group at
  // `intercompany` or deeper. A book outside a group lists exactly what it listed before K2, so no group word reaches
  // its settings screen or its search. The keys stay readable and settable by name (settings_get, settings_set).
  const inGroup = groupFactsOf(ctx, bookToday(ctx), 'intercompany') !== null;
  const settings = SETTINGS.filter((def) => inGroup || !GROUP_COMPANY_KEYS.has(def.key)).map((def) => viewOf(ctx, def));
  const granted = new Set<string>(liveSettingsAreaGrant(ctx)?.areas ?? []);
  const areas: SettingsAreaView[] = SETTINGS_AREA_DEFS.map((a) => ({
    id: a.id,
    label: a.label,
    icon: a.icon,
    keywords: a.keywords,
    pages: a.pages.map((p) => ({ id: p.id, route: p.route, label: p.label, keywords: p.keywords })),
    agentMayChange: granted.has(a.id),
  }));
  return ok<SettingsListOk>({ settings, unanswered: settings.filter((v) => !v.answered).map((v) => v.key), areas });
}

// --- D202: the agent's standing permission per area ---------------------------------------------------

/** The setting that carries it, and the cap on person-only Vorschläge. */
export const SETTINGS_SECTIONS_KEY = 'agent.settings_sections';
export const SETTINGS_PROPOSALS_OPEN_MAX_KEY = 'agent.settings_proposals_open_max';

/**
 * D202 point 4: the areas the owner lets the agent change without a Vorschlag, or null when none is in
 * force. FAIL CLOSED like the D196 grant (`agent/decisionGrant.ts`): only a stored value that parses, set
 * by a seat that is not governed and that still holds `manage_agent_dial` in this workspace. A demoted or
 * removed grantor takes the permission with them; a value that does not parse is no area.
 */
export function liveSettingsAreaGrant(ctx: WorkspaceContext): { areas: SettingsArea[]; grantedBy: string; grantedAt: string } | null {
  const inForce = settingInForce<string>(ctx, SETTINGS_SECTIONS_KEY);
  if (!inForce.overridden || inForce.stale || inForce.updatedBy === null || inForce.updatedAt === null) return null;
  const areas = parseSettingsSections(inForce.value);
  if (areas.length === 0) return null;
  if (isGovernedSeat(ctx.store, inForce.updatedBy)) return null;
  if (!heldCapabilityFor(ctx.store, ctx.workspaceId, inForce.updatedBy, 'manage_agent_dial')) return null;
  return { areas, grantedBy: inForce.updatedBy, grantedAt: inForce.updatedAt };
}

/**
 * Whether an actor is THE AGENT for the settings routes: the local `agent` or a served member of kind
 * `agent`. A running plugin call is a governed seat too, but never the agent here (the D196 rule): it keeps
 * D183's refusal of a human-only key and never rides the owner's area permission.
 */
export function isSettingsAgentSeat(ctx: WorkspaceContext, actor: string): boolean {
  if (isPluginCallActor(actor)) return false;
  // D264: a personal API token is a governed agent seat, never the person who minted it.
  if (actor === AGENT_ACTOR || isTokenActor(actor)) return true;
  const row = ctx.store.db.prepare('SELECT kind FROM user WHERE actor_id = ?').get(actor) as { kind: string } | undefined;
  return row?.kind === 'agent';
}

export function settingsGet(ctx: WorkspaceContext, input: { key?: unknown }): Result<SettingsGetOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (typeof input.key !== 'string' || input.key.length === 0) return err('invalid_input', { field: 'key' });
  const def = settingDef(input.key);
  if (def === undefined) {
    // G23 U2: a retired key is never unknown. With a successor it reads as the successor (`aliasOf`).
    const retired = retiredSetting(input.key);
    if (retired === undefined) return err('unknown_setting', { key: input.key });
    const next = retired.successor === null ? undefined : settingDef(retired.successor);
    if (next === undefined) return err('retired_setting', { key: retired.key, successor: null, decision: retired.decision });
    return ok<SettingsGetOk>({ setting: viewOf(ctx, next), aliasOf: retired.key });
  }
  return ok<SettingsGetOk>({ setting: viewOf(ctx, def) });
}

export interface SettingsSetInput {
  key?: unknown;
  value?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

export interface SettingsResetInput {
  key?: unknown;
  reason?: unknown;
  idempotencyKey?: unknown;
}

/**
 * The rules a key's SCHEMA cannot state, kept beside the generic verbs and keyed by the registry key. A rule's
 * `refuse` judges the value a change would leave in force, after the schema accepted it and before anything
 * is written (its refusal is not memoised, exactly like `invalid_setting_value`). The first are the three
 * Belegnummer settings (D178 point 2, A02 §4b.5, critic r1 L1): the prefix's closed shape, and no change that
 * could hand out an existing Beleg-Nr. again. The calls go through arrow functions so the ledger module is
 * only reached when a rule runs (the ledger reads its settings through `getSetting` in this file).
 */
interface SettingRule {
  /** `reason` is the change's own reason, trimmed ('' when none): a rule may require one (A10 US-A10.15). */
  refuse(ctx: WorkspaceContext, key: string, value: SettingValue, reason: string, now: string): Err | null;
  /**
   * What only a person may do, by hand on the settings page: the refusal every other way meets (`byHand`), or null when the
   * change is free. Asked before `refuse`, whose own words are then for that person alone.
   */
  byHandOnly?(ctx: WorkspaceContext, key: string, value: SettingValue): Err | null;
  /**
   * Runs after an accepted change (`changed: true`), inside the change's own transaction and memo. Optional
   * (G23): a key whose rule HAS one acts on its own book and is `portable: 'book'` (asserted below).
   */
  afterChange?(ctx: WorkspaceContext, key: string, now: string): void;
  /**
   * Optional: has the stored value of `key` lapsed? A lapsed row reads as absent everywhere (the default is in
   * force, `overridden: false`), and its history rows stay. A10 US-A10.15: a start holds for its own stored year.
   */
  lapsed?(ctx: WorkspaceContext, key: string, now: string): boolean;
}

const BELEGNUMMER_RULE: SettingRule = {
  refuse: (ctx, key, value) => refuseBelegnummerSetting(ctx, key, value),
  // Critic r1 L2: switching numbering back on numbers the owed backlog in the same transaction.
  afterChange: (ctx) => afterBelegnummerSettingChange(ctx),
};

/**
 * N00: the brief's sections are a comma-separated list of closed names (`core/hausbuch/sections.ts`); an
 * empty list, an unknown name or a name given twice is refused like any value its schema does not fit.
 */
const BRIEF_SECTIONS_RULE: SettingRule = {
  refuse: (_ctx, key, value) => {
    const problem = briefSectionsProblem(value);
    return problem === null ? null : err('invalid_setting_value', { key, value, ...problem });
  },
};

/** D202: the agent's areas are a comma-separated list of closed area names; empty is allowed (none). */
const SETTINGS_SECTIONS_RULE: SettingRule = {
  refuse: (_ctx, key, value) => {
    const problem = settingsSectionsProblem(value);
    return problem === null ? null : err('invalid_setting_value', { key, value, ...problem });
  },
};

/**
 * D278 / US-A24.19: an access rule is loosened only by an owner, «otherwise the ceiling could lift itself». The one
 * judge of `access/accessWrite.ts` answers it (its setting branch, the rank table of `access/accessRank.ts`), so
 * `settings_set`, `settings_reset` and `config_apply` (which screens a package item through `settingRuleProblem`) meet
 * the same answer as the write itself. A person who manages members may switch a rule on or make it stricter.
 */
function accessJudge(ctx: WorkspaceContext, key: string, next: unknown): Err | null {
  const judged = judgeAccessChange(ctx, { kind: 'setting', key, value: next as SettingValue });
  return (judged as { ok?: unknown }).ok === false ? (judged as Err) : null;
}
const ACCESS_RULE: SettingRule = { refuse: (ctx, key, value) => accessJudge(ctx, key, value) };

/** D278 / US-A24.54: the segregation pairs parse (`a+b`, each side a right or an action id); empty is allowed (none). */
const SOD_RULES_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    const problem = sodRulesProblem(value);
    return problem === null ? accessJudge(ctx, key, value) : err('invalid_setting_value', { key, value, ...problem });
  },
};

/** D209 amendment: the owner's-word exclusions are a comma-separated list of dial families; empty is allowed. */
const OWNER_WORD_EXCLUDED_RULE: SettingRule = {
  refuse: (_ctx, key, value) => {
    const problem = ownerWordExcludedProblem(value);
    return problem === null ? null : err('invalid_setting_value', { key, value, ...problem });
  },
};

/** D213 R3: the grant's families are a comma-separated list of grant families, or `none`. */
const GRANT_FAMILIES_RULE: SettingRule = {
  refuse: (_ctx, key, value) => {
    const problem = grantFamiliesProblem(value);
    return problem === null ? null : err('invalid_setting_value', { key, value, ...problem });
  },
};

/** Verkauf S1a (D232, A11 US-A11.14): every account the mapping names exists here, is open, fits its currency and is CH/LI. */
const ACCOUNT_MAPPING_RULE: SettingRule = {
  refuse: (ctx, _key, value, _reason, now) => accountMappingProblem(ctx, value, now),
};

/**
 * A11 US-A11.15 (D232, S3a): the default revenue account names an ACTIVE class-3 (Betriebsertrag) account of
 * this workspace (§H-TENANT). Anything else would let every free line post to an account no sale belongs on.
 */
const DEFAULT_REVENUE_ACCOUNT_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    const number = String(value);
    const row = ctx.store.db
      .prepare('SELECT type, archived FROM account WHERE workspace_id = ? AND number = ?')
      .get(ctx.workspaceId, number) as { type: string; archived: number } | undefined;
    if (row !== undefined && row.archived === 0 && row.type === 'income' && number.startsWith('3')) return null;
    return err('invalid_account', {
      key,
      account: number,
      reason: row === undefined ? 'no account with this number' : row.archived === 1 ? 'the account is archived' : 'not a class-3 income account',
    }) as Err;
  },
};

/**
 * A46 K2 (US-A46.87): `group.ic_account_style` changes how new lines on a Konzernkonto name their partner. A switch
 * while a Konzernkonto still carries a balance would leave old lines and new ones under two styles on one account, so
 * it is refused, listing those accounts with their balances (read in the seat through `computeTrialBalance`). Posted
 * lines keep their partner either way. Re-setting the value in force is never refused.
 */
const IC_ACCOUNT_STYLE_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    if (value === getSetting(ctx, key)) return null;
    const flagged = ctx.store.db
      .prepare('SELECT id FROM account WHERE workspace_id = ? AND ic_account = 1')
      .all(ctx.workspaceId) as { id: string }[];
    if (flagged.length === 0) return null;
    const ids = new Set(flagged.map((r) => r.id));
    const tb = computeTrialBalance(ctx, { periodStart: '1900-01-01', periodEnd: '9999-12-31' }, { ledger: true });
    if (!tb.ok) return tb as Err;
    const open = (tb.rows as { account: { id: string; number: string }; closingMinor: number }[])
      .filter((r) => ids.has(r.account.id) && r.closingMinor !== 0)
      .map((r) => ({ number: r.account.number, balanceMinor: r.closingMinor }));
    if (open.length === 0) return null;
    return err('invalid_input', { field: 'value', key, reason: 'ic_account_balance', accounts: open }) as Err;
  },
};

/**
 * A10 US-A10.14 (D232, S3a, orchestrator option b): `new_rate` waits for S3b, which must first pin the priced
 * date on a credit note; until then a partial credit would book 7.7 % on Ziffer 302 against an 8.1 % invoice.
 */
const PERIOD_ACROSS_RATE_CHANGE_RULE: SettingRule = {
  refuse: (_ctx, key, value) =>
    value === 'new_rate'
      ? (err('invalid_input', {
          key,
          value,
          reason: 'needs_s3b',
          hint: 'new_rate becomes available once credit notes pin the date an invoice line was priced at (slice S3b)',
        }) as Err)
      : null,
};

/**
 * J06 §12: the stock account is written the way the chart stores a new number, or left empty for the default. It stays while a
 * valuation or freight of TILL stands on it (owner, 23.12.2026): the book could never be valued again. When only entries made by
 * hand, things taken back or bookings nobody can take back cost it the valuation, a person may move it with a reason, which is kept.
 * Any move that costs the valuation is a person's, by hand: `byHandOnly` refuses the agent, a revert, a package and a rule.
 */
const STOCK_ACCOUNT_RULE: SettingRule = {
  byHandOnly: (ctx, key, value) => {
    const move = stockAccountMove(ctx, value);
    if (move === null) return null;
    return err('stock_account_person_only', {
      key,
      value,
      stockAccountNumber: move.stockAccountNumber,
      reason: {
        'de-CH': `Das Buch lässt sich nur auf Konto ${move.stockAccountNumber} bewerten. Ein anderes Lagerkonto wählt nur ein Mensch, von Hand unter Einstellungen, «Konto für den Lagerbestand». TILL sagt dort, was es kostet.`,
        en: `The book can only be valued on account ${move.stockAccountNumber}. Only a person chooses another inventory account, by hand under Settings, "Inventory account". TILL says there what it costs.`,
      },
    }) as Err;
  },
  refuse: (ctx, key, value, reason) => {
    const read = value === '' ? null : readAccountNumber(String(value));
    if (read !== null && ('ok' in read || read.number !== value)) {
      return err('invalid_setting_value', { key, value, reason: 'an account number has no white space around or inside it' }) as Err;
    }
    const move = stockAccountMove(ctx, value);
    if (move === null) return null;
    const { why, ...said } = move;
    if (why === 'in_use') return err('stock_account_in_use', { key, value, ...said }) as Err;
    return reason === '' ? (err('reason_required', { key, value, ...said, why: 'no_stock_valuation', reason: 'the book gets no stock valuation after this change: say why' }) as Err) : null;
  },
};

/**
 * D03 US-D03.34 (D235, owner decision 24.11.2026): the year-end accrual account of delivered, uninvoiced orders names
 * an ACTIVE asset (balance-sheet Aktiv) account of this workspace (§H-TENANT). Anything else would let the Abgrenzung
 * debit an account no accrual belongs on.
 */
const SO_YEAR_END_ACCRUAL_ACCOUNT_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    const number = String(value);
    const row = ctx.store.db
      .prepare('SELECT id, type, archived FROM account WHERE workspace_id = ? AND number = ?')
      .get(ctx.workspaceId, number) as { id: string; type: string; archived: number } | undefined;
    // D235 security finding: the same reserved set A38's accrual_create refuses (control, VAT, cash, bank accounts).
    const reserved = row === undefined ? null : reservedBalanceAccountReason(ctx, { id: row.id, number });
    if (row !== undefined && row.archived === 0 && row.type === 'asset' && reserved === null) return null;
    return err('invalid_account', {
      key,
      account: number,
      reason:
        row === undefined
          ? 'no account with this number'
          : row.archived === 1
            ? 'the account is archived'
            : row.type !== 'asset'
              ? 'not a balance-sheet asset account'
              : `a reserved account (${reserved})`,
    }) as Err;
  },
};

/**
 * A10 US-A10.15 (owner, 02.12.2026): a document series' start only moves forward past the highest number used this
 * year (`number_start_below_issued`), and carries a reason after a migration or past a gap (`reason_required`).
 */
const NUMBER_START_RULE: SettingRule = {
  refuse: (ctx, key, value, reason, now) => refuseNumberStartSetting(ctx, key, value, reason, now),
  // The year a start holds for is stored when it is set, in the zone of that moment (critic r2 S1).
  afterChange: (ctx, key, now) => recordNumberStart(ctx, key, now),
  // A start holds only for the year it was set in (coordinator decision 02.12.2026): a new year begins at 0001.
  lapsed: (ctx, key, now) => numberStartLapsed(ctx, key, now),
};

/**
 * A10 US-A10.15 (critic r2 S1b): the book's zone never moves today earlier than the latest document issue day
 * (`zone_change_backdates`), so a zone switch never dates a new document before one already issued.
 */
const TIME_ZONE_RULE: SettingRule = {
  refuse: (ctx, key, value, _reason, now) => refuseZoneChangeBackdates(ctx, key, value, now),
};

/** The Einrichten hub: a list answer (`setup.channels`, `setup.connect`) and the steps set aside name closed values. */
const SETUP_LIST_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    const problem = setupListProblem(key, value);
    if (problem !== null) return err('invalid_setting_value', { key, value, reason: problem });
    // Security review (02.12.2026): an agent seat never sets the MWST steps aside; that would silence the VAT path a
    // person must decide (D257). Steps a person already set aside may stay in the list the agent writes.
    if (key === SETUP_SKIPPED_STEPS_KEY && isGovernedSeat(ctx.store, ctx.actor)) {
      const added = personOnlySkipsAdded(getSetting(ctx, key), value);
      if (added.length > 0) {
        return err('human_only', {
          key,
          steps: added,
          reason: 'vat_step_person_only',
          message: 'only a person may set the VAT steps aside; ask your person',
        }) as Err;
      }
    }
    return null;
  },
};

/**
 * D281 (critic r1, the payer who weakens four-eyes): under payroll.run_release_lock=manage_members only a holder
 * of manage_members changes payroll.run_release_by_other. The default (`pay`) keeps today's ownership.
 */
const RUN_RELEASE_RULE: SettingRule = {
  refuse: (ctx, key) => {
    if (getSetting<string>(ctx, 'payroll.run_release_lock') !== 'manage_members') return null;
    const held = ctx.capabilities.assert('manage_members');
    return held.ok ? null : err('setting_locked', { key, lockedBy: 'payroll.run_release_lock', needs: 'manage_members' });
  },
};

/**
 * D282 (Lohn L1, Q00 "Money-path rows"): a write that would leave `payroll.mode = inhouse` in force is refused
 * `payroll_inhouse_not_ready` until slice L12 flips `PAYROLL_INHOUSE_READY`, and `payroll_switch_required` after
 * it. `settings_set`, `settings_reset` and `config_apply` all meet this rule; `off` and `handoff` pass as today.
 */
const PAYROLL_MODE_RULE: SettingRule = {
  refuse: (_ctx, _key, value) => payrollModeWriteRefusal(value),
};

/**
 * Security audit 12.2026 (US-A24.15; critic r2 F4, r3 F1 and F2): `access.agent_record_scope = book_readers` shows
 * every read_books holder every personnel field of the agent's records, so it is guarded by everything it opens:
 *
 * 1. it is an access key, and only an owner loosens an access key (the one judge and the rank table, as
 *    `ACCESS_RULE`); going back to `by_right` is a tightening and stays open to the key's owning capability;
 * 2. whoever chooses `book_readers` holds EVERY personnel right, read from the same list the record scope withholds
 *    by (`PERSONNEL_RIGHTS`), so the guard cannot fall behind a right the scope gains.
 */
const AGENT_RECORD_SCOPE_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    const judged = accessJudge(ctx, key, value);
    if (judged !== null) return judged;
    if (value !== 'book_readers') return null;
    const missing = PERSONNEL_RIGHTS.find((capability) => !ctx.capabilities.assert(capability).ok);
    return missing === undefined ? null : err('setting_locked', { key, lockedBy: key, needs: missing });
  },
};

/**
 * D321 (critic v2-r3 F3: the key this one replaces had none of these guards). `automation.personnel_flow` decides
 * where a rule may copy personnel data, so it is guarded like the record scope: only an owner loosens it (the one
 * judge and the rank table: `never` to `hr_actions`), and whoever loosens it holds every personnel right. Tightening
 * to `never` stays open to the key's owning capability.
 */
const PERSONNEL_FLOW_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    const judged = accessJudge(ctx, key, value);
    if (judged !== null) return judged;
    if (value !== 'hr_actions' || getSetting<string>(ctx, key) === 'hr_actions') return null;
    const missing = PERSONNEL_RIGHTS.find((capability) => !ctx.capabilities.assert(capability).ok);
    return missing === undefined ? null : err('setting_locked', { key, lockedBy: key, needs: missing });
  },
};

/**
 * D321 (critic v2-r3 F1): `automation.edit_keeps_author` = on lets whoever edits a rule act with its first author's
 * rights, so turning it on is a loosening only an owner makes (the one judge and the rank table).
 */
const EDIT_KEEPS_AUTHOR_RULE: SettingRule = { refuse: (ctx, key, value) => accessJudge(ctx, key, value) };

/**
 * Lohn L2 (R-L10, r6 LOW m): `payroll.shadow_in_backup = never` narrows, so whoever owns the key sets it; a write that
 * leaves `with_payroll_right` in force while `never` stands widens where salary data travels, and needs `hr.payroll`
 * and `hr.sensitive` as well (`setting_locked`, `needs` naming the missing right).
 */
const SHADOW_IN_BACKUP_RULE: SettingRule = {
  refuse: (ctx, key, value) => {
    if (value !== 'with_payroll_right' || getSetting<string>(ctx, key) !== 'never') return null;
    for (const right of ['hr.payroll', 'hr.sensitive'] as const) {
      if (!ctx.capabilities.assert(right).ok) return err('setting_locked', { key, needs: right, reason: 'carrying payroll data in backups again needs hr.payroll and hr.sensitive' });
    }
    return null;
  },
};

/** `vat.due_from`: empty, or a real calendar day (a mistyped one would silently leave the bound off). */
const VAT_DUE_FROM_RULE: SettingRule = {
  refuse: (_ctx, key, value) => (value === '' || isRealIsoDay(value) ? null : err('invalid_setting_value', { key, value, expected: 'YYYY-MM-DD or empty' })),
};

/** US-A22.9: a time nobody can read would load at another hour, a mistyped currency would never get a rate. */
const RATES_LOAD_TIME_RULE: SettingRule = {
  refuse: (_ctx, key, value) => (isRatesLoadTime(String(value)) ? null : err('invalid_setting_value', { key, value, expected: 'HH:MM' })),
};
/** `automation.new_rule_time`: an hour nobody can read would start every new rule at another one. */
const NEW_RULE_TIME_RULE: SettingRule = {
  refuse: (_ctx, key, value) => (isRuleTime(value) ? null : err('invalid_setting_value', { key, value, expected: 'HH:MM' })),
};
const RATES_LOAD_CURRENCIES_RULE: SettingRule = {
  refuse: (_ctx, key, value) => {
    const problem = ratesLoadCurrenciesProblem(String(value));
    return problem === null ? null : err('invalid_setting_value', { key, value, ...problem, expected: 'currency codes with a comma between them, or empty' });
  },
};

/** `hr.public_holidays` (Q04): a list with a part nobody can read (`01.05.`) would stop every holiday balance. */
const PUBLIC_HOLIDAYS_RULE: SettingRule = {
  refuse: (_ctx, key, value) => {
    const part = unreadableHoliday(value as string);
    return part === null ? null : err('invalid_setting_value', { key, value, part, expected: PUBLIC_HOLIDAY_FORMS });
  },
};

/** US-A22.10: an account that cannot be booked on would refuse the next payment, so the setting refuses it. */
const DIFFERENCE_ACCOUNT_RULE: SettingRule = { refuse: (ctx, key, value) => refuseDifferenceAccounts(ctx, key, value) };

/** US-J01.16: a pattern nobody can number a lot with (no counter, an unknown token, too long) is refused when it is stored. */
const LOT_NUMBER_PATTERN_RULE: SettingRule = {
  refuse: (_ctx, key, value) => {
    const problem = lotNumberPatternProblem(value);
    return problem === null ? null : err('invalid_setting_value', { key, value, ...problem });
  },
};

const SETTING_RULES: Readonly<Record<string, SettingRule>> = {
  [LOT_NUMBER_PATTERN_SETTING]: LOT_NUMBER_PATTERN_RULE,
  'hr.public_holidays': PUBLIC_HOLIDAYS_RULE,
  'vat.due_from': VAT_DUE_FROM_RULE,
  ...Object.fromEntries(DIFFERENCE_ACCOUNT_SETTINGS.map((key) => [key, DIFFERENCE_ACCOUNT_RULE])),
  [TRANSFER_ACCOUNT_SETTING]: { refuse: (ctx, key, value, reason) => refuseTransferAccount(ctx, key, value, reason) },
  [CASH_TRANSIT_SETTING]: { refuse: (ctx, key, value) => refuseCashTransitAccount(ctx, key, value) },
  [RATES_LOAD_TIME_SETTING]: RATES_LOAD_TIME_RULE,
  [NEW_RULE_TIME_SETTING]: NEW_RULE_TIME_RULE,
  [RATES_LOAD_CURRENCIES_SETTING]: RATES_LOAD_CURRENCIES_RULE,
  'access.agent_record_scope': AGENT_RECORD_SCOPE_RULE,
  'automation.personnel_flow': PERSONNEL_FLOW_RULE,
  'automation.edit_keeps_author': EDIT_KEEPS_AUTHOR_RULE,
  'time.zone': TIME_ZONE_RULE,
  'group.ic_account_style': IC_ACCOUNT_STYLE_RULE,
  'documents.number_start.invoice': NUMBER_START_RULE,
  'documents.number_start.quote': NUMBER_START_RULE,
  'documents.number_start.order': NUMBER_START_RULE,
  'documents.number_start.credit_note': NUMBER_START_RULE,
  'setup.channels': SETUP_LIST_RULE,
  'setup.connect': SETUP_LIST_RULE,
  'setup.skipped_steps': SETUP_LIST_RULE,
  'setup.sources': SETUP_LIST_RULE,
  'inventory.control_account': STOCK_ACCOUNT_RULE,
  'sales_orders.year_end_accrual_account': SO_YEAR_END_ACCRUAL_ACCOUNT_RULE,
  'invoices.bank_account_by_currency': ACCOUNT_MAPPING_RULE,
  // D00 US-D00.71: readable ranges over this company's own categories.
  'items.number.ranges': { refuse: (ctx, key, value) => refuseItemNumberRanges(ctx, key, value, getSetting<string>(ctx, key)) },
  // C00 US-C00.40: a template of this company, or none.
  'contacts.default_template': { refuse: refuseDefaultContactTemplate },
  'invoices.default_revenue_account': DEFAULT_REVENUE_ACCOUNT_RULE,
  'billing.time_revenue_account': DEFAULT_REVENUE_ACCOUNT_RULE, // D239 pj-acct-revenue: the same active class-3 rule
  'invoices.period_across_rate_change': PERIOD_ACROSS_RATE_CHANGE_RULE,
  'agent.settings_sections': SETTINGS_SECTIONS_RULE,
  'agent.decide_proposals_families': GRANT_FAMILIES_RULE,
  'agent.owner_word_excluded': OWNER_WORD_EXCLUDED_RULE,
  'ledger.belegnummer_mode': BELEGNUMMER_RULE,
  'ledger.belegnummer_start': BELEGNUMMER_RULE,
  'ledger.belegnummer_prefix': BELEGNUMMER_RULE,
  'ledger.belegnummer_split_voucher': BELEGNUMMER_RULE,
  'hausbuch.brief_sections': BRIEF_SECTIONS_RULE,
  'access.sod_rules': SOD_RULES_RULE,
  'access.grant_ceiling': ACCESS_RULE,
  'access.sod_mode': ACCESS_RULE,
  'access.action_rights': ACCESS_RULE,
  'access.self_binding': ACCESS_RULE,
  'access.anchor_requires_human': ACCESS_RULE,
  'access.agent_setup': ACCESS_RULE,
  'access.agent_restore': ACCESS_RULE,
  'payroll.run_release_by_other': RUN_RELEASE_RULE,
  'payroll.mode': PAYROLL_MODE_RULE,
  'payroll.shadow_in_backup': SHADOW_IN_BACKUP_RULE,
};

// G23 (D230) principle 2: a key whose rule acts on the book after a change never travels in a package.
for (const [key, rule] of Object.entries(SETTING_RULES)) {
  if (rule.afterChange !== undefined && settingDef(key)?.portable !== 'book') {
    throw new Error(`settings: '${key}' has an afterChange rule, so its registry row must say portable: 'book' (G23)`);
  }
}

// G24 K1 (US-G24.5): a runtime key never travels in a package either, so it is always `portable: 'book'`.
for (const def of SETTINGS) {
  if (def.runtime === true && def.portable !== 'book') {
    throw new Error(`settings: '${def.key}' is a runtime key, so its registry row must say portable: 'book' (G24 US-G24.5)`);
  }
}

/**
 * G23: the key's own rule on `value` (the value it would leave in force), or null. The configuration package
 * screens every portable item with it; no portable key has an `afterChange`, so the rule is all that runs.
 */
export function settingRuleProblem(ctx: WorkspaceContext, key: string, value: SettingValue): Err | null {
  return ruleRefusal(ctx, key, value, '', ctx.clock.now(), false);
}

/**
 * THE one place a key's own rule is asked, by every writer of a setting: `settings_set`, `settings_reset`, the agent's screen, a
 * revert and a package. Who acts is read off the seat and the scope of the act (`byHand`), never off the call.
 */
function ruleRefusal(ctx: WorkspaceContext, key: string, value: SettingValue, reason: string, now: string, hand = byHand(ctx)): Err | null {
  const rule = SETTING_RULES[key];
  return (hand ? null : rule?.byHandOnly?.(ctx, key, value)) ?? rule?.refuse(ctx, key, value, reason, now) ?? null;
}

/**
 * N02/N04 (D183): a `humanOnly` setting refuses a governed seat (`isGovernedSeat`: the local agent, a
 * served agent member, a plugin call) with `human_only`, whatever the dial says, at EXECUTION: no governed
 * seat ever writes a protected setting (D202 I1). D202 point 5 changed only what comes before it: the agent
 * seat's call becomes a person-only Vorschlag at the transport seam (`./agentAccess.ts`), whose approval
 * replays as the person, who passes here. A plugin call is still refused before any draft. Null when the
 * key is not human-only or the actor is a person.
 */
export function refuseHumanOnly(ctx: WorkspaceContext, key: unknown): Err | null {
  const def = settingDef(key);
  if (def === undefined || def.humanOnly !== true) return null;
  if (!isGovernedSeat(ctx.store, ctx.actor)) return null;
  if (isPersonOnlyQuestionKey(def.key)) return personOnlyQuestionRefusal(def.key);
  return err('human_only', {
    key: def.key,
    reason: 'only a person may change this setting; the agent proposes it and a person approves',
  }) as Err;
}

/**
 * Critic B1 (02.12.2026): the MWST question is a person's alone. A governed seat neither answers nor proposes it;
 * the refusal says so on every route (the agent seam, execution, the approval of an old Vorschlag).
 */
export function personOnlyQuestionRefusal(key: string): Err {
  return err(PERSON_ONLY_QUESTION_REFUSAL, {
    key,
    reason: 'person_only',
    message: 'only a person answers this question, on the Einrichten page; an agent neither answers nor proposes it. Tell your person instead.',
  }) as Err;
}

/** The shared validation of a change; answers the def and the trimmed reason, or the refusal. */
function validateChange(
  ctx: WorkspaceContext,
  input: { key?: unknown; reason?: unknown; idempotencyKey?: unknown },
): { def: SettingDef; reason: string; idempotencyKey: string } | { refusal: Result<never> } {
  if (typeof input.key !== 'string' || input.key.length === 0) return { refusal: err('invalid_input', { field: 'key' }) };
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return { refusal: err('invalid_input', { field: 'idempotencyKey' }) };
  }
  const def = settingDef(input.key);
  if (def === undefined) return { refusal: err('unknown_setting', { key: input.key }) };
  // A46 K2 (§4.1): a group key is set by `group_setting_set` in its group, never in a company.
  if (def.holder === 'group') return { refusal: err('invalid_input', { field: 'key', reason: 'group_key', verb: 'group_setting_set' }) };
  const humanOnly = refuseHumanOnly(ctx, def.key);
  if (humanOnly !== null) return { refusal: humanOnly };
  // The registry's own gate, in the engine too: an embedder calling the verb directly (not through
  // the registry, whose A24 map asks the same capability) still needs the owning capability.
  const capable = ctx.capabilities.assert(def.owningCapability);
  if (!capable.ok) return { refusal: capable };
  // D281 `act-control-settings`: under `access.control_settings_owner = manage_settings` a key that can weaken a
  // control also needs the settings right (`../access/controlSettings.ts`). `config_apply` holds it at its boundary.
  const control = controlSettingRefusal(ctx, def.key);
  if (control !== null) return { refusal: control };
  // D202 point 6 (owner, 15.11.2026): no mandatory reason. A reason given is kept as written (trimmed); none
  // is stored as ''. Only a reason that is not text is refused.
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
    return { refusal: err('invalid_input', { field: 'reason', reason: 'a reason is optional text' }) };
  }
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  return { def, reason, idempotencyKey: input.idempotencyKey };
}

/**
 * D202: the PURE screen of a change, with no capability and no seat check: a key the registry knows, an
 * idempotency key, a reason that is text when given, and for a set a value that fits the schema and the
 * key's own rule (a reset is judged on the default it leaves in force). The transport seam runs it before it
 * routes or drafts an agent's call (`./agentAccess.ts`), so a Vorschlag that could only fail is never queued.
 */
export function screenSettingsChange(
  ctx: WorkspaceContext,
  verb: 'settings_set' | 'settings_reset',
  input: { key?: unknown; value?: unknown; reason?: unknown; idempotencyKey?: unknown },
): { def: SettingDef } | { refusal: Err } {
  if (typeof input.key !== 'string' || input.key.length === 0) return { refusal: err('invalid_input', { field: 'key' }) as Err };
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return { refusal: err('invalid_input', { field: 'idempotencyKey' }) as Err };
  }
  const def = settingDef(input.key);
  if (def === undefined) return { refusal: err('unknown_setting', { key: input.key }) as Err };
  if (def.holder === 'group') return { refusal: err('invalid_input', { field: 'key', reason: 'group_key', verb: 'group_setting_set' }) as Err };
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') {
    return { refusal: err('invalid_input', { field: 'reason', reason: 'a reason is optional text' }) as Err };
  }
  if (verb === 'settings_set' && !valueFitsSchema(def.schema, input.value)) {
    return { refusal: err('invalid_setting_value', { key: def.key, value: input.value === undefined ? null : input.value, schema: def.schema }) as Err };
  }
  const judged = verb === 'settings_set' ? (input.value as SettingValue) : def.default;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
  const refused = ruleRefusal(ctx, def.key, judged, reason, ctx.clock.now());
  if (refused !== null) return { refusal: refused };
  return { def };
}

/** D202 (I9): what a history row says about how a change came about. */
export interface ChangeProvenance {
  seat: 'person' | 'agent' | 'plugin' | 'system';
  via: 'direct' | 'vorschlag' | 'standing' | 'dial';
  approvedBy: string | null;
  draftedActionId: string | null;
  capability: string;
}

/**
 * D202 (I9): how THIS change came about, read at the moment it is written. A person's change is `direct`,
 * or `vorschlag` while the approval replay of a Vorschlag naming this key runs (`approvingActionIds`, the
 * D177 marker), with the approver and the Vorschlag named. The agent's change is `standing` when its area is
 * in the owner's live permission and the key is not protected (the route the transport seam took), else
 * `dial` (the dial of the key's family let it run). `capability` is what the change was checked against.
 */
function provenanceOf(ctx: WorkspaceContext, def: SettingDef): ChangeProvenance {
  const actor = ctx.actor;
  // Critic L6: a plugin call is a governed seat; what let its change run is the dial of the key's family.
  if (isPluginCallActor(actor)) return { seat: 'plugin', via: 'dial', approvedBy: null, draftedActionId: null, capability: `dial:${def.dialCapability}` };
  if (isSettingsAgentSeat(ctx, actor)) {
    const area = presentationOf(def.key, def.label).area;
    const standing = def.humanOnly !== true && (liveSettingsAreaGrant(ctx)?.areas.includes(area) ?? false);
    return standing
      ? { seat: 'agent', via: 'standing', approvedBy: null, draftedActionId: null, capability: `${SETTINGS_SECTIONS_KEY}:${area}` }
      : { seat: 'agent', via: 'dial', approvedBy: null, draftedActionId: null, capability: `dial:${def.dialCapability}` };
  }
  const seat = actor === 'system' ? 'system' : 'person';
  const drafted = approvedDraftFor(ctx, def.key);
  return drafted === null
    ? { seat, via: 'direct', approvedBy: null, draftedActionId: null, capability: def.owningCapability }
    : { seat, via: 'vorschlag', approvedBy: actor, draftedActionId: drafted, capability: def.owningCapability };
}

/** The Vorschlag of this workspace being approved right now whose payload names `key`, or null. */
function approvedDraftFor(ctx: WorkspaceContext, key: string): string | null {
  for (const id of approvingActionIds()) {
    const row = ctx.store.db
      .prepare("SELECT payload_json FROM agent_action WHERE workspace_id = ? AND id = ? AND action_tool IN ('settings_set', 'settings_reset')")
      .get(ctx.workspaceId, id) as { payload_json: string } | undefined;
    if (row === undefined) continue;
    try {
      const payload = JSON.parse(row.payload_json) as { key?: unknown };
      if (payload.key === key) return id;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * D202 critic L3: the answer a change would give when it changes NOTHING (a reset of a setting that holds no
 * override, a set to the value already in force), or null when it would change something. The same rule
 * `applyChange` applies, read without writing, so the agent's no-op is answered `unchanged` and never queued as
 * a Vorschlag (nor counted against the open cap).
 */
export function unchangedAnswer(ctx: WorkspaceContext, def: SettingDef, verb: 'settings_set' | 'settings_reset', value: unknown): SettingsSetOk | null {
  const row = storedRow(ctx, def.key);
  const before = storedValue(def, row);
  const previousValue = before ?? def.default;
  const unchanged =
    verb === 'settings_reset'
      ? row === undefined
      : before !== undefined
        ? before === value
        : row === undefined && value === def.default && def.askFirst !== true;
  return unchanged ? { key: def.key, value: previousValue, previousValue, overridden: before !== undefined, changed: false, changeId: null } : null;
}

/** An `access.*` write the judge refused between the key's rule and the write (a race); rolls the change back. */
class AccessSettingRefused extends Error {
  constructor(readonly outcome: Err) {
    super(`access setting refused: ${outcome.error}`);
  }
}

/** Writes the row change, the history row and the audit-chain row; runs inside the memo transaction. */
function applyChange(
  ctx: WorkspaceContext,
  def: SettingDef,
  kind: 'set' | 'reset',
  next: SettingValue | undefined,
  reason: string,
  options: { pin?: boolean; how?: ChangeProvenance; runAfterChange?: boolean; now?: string } = {},
): SettingsSetOk {
  // ONE instant for the whole change (critic r2 R2-2): the rule's judgement, the lapse, the row stamps and the
  // after-change consequence (a start number's year) all read the act's `now`, never a second clock read.
  const now = options.now ?? ctx.clock.now();
  const row = storedRow(ctx, def.key, now);
  const before = storedValue(def, row);
  const previousValue = before ?? def.default;
  // A reset of a setting that holds no override, or a set to the override already in force, is a no-op.
  // A set to the DEFAULT value while no override exists is a no-op too; while an override exists, a set
  // to the default value stores it explicitly (a person pinned the value, a later default change in a
  // new build will not move it), which is the difference between set and reset.
  const unchanged =
    kind === 'reset'
      ? row === undefined
      : before !== undefined
        ? before === next
        : // A41: answering an ask-first setting with its suggestion IS an answer, so it is stored.
          row === undefined && next === def.default && def.askFirst !== true && options.pin !== true;
  const settle = (): void =>
    settleRestoredPower(ctx, 'setting', def.key, (was) =>
      // Another value than the backup's is still the right switched on, as long as it gives the agent more than a new company does or than it had.
      kind === 'set' && (was === JSON.stringify(next) || givesAgentMore(def.key, next as SettingValue, previousValue)) ? { on: next } : 'left_off',
    );
  if (unchanged) {
    // Nothing to write, yet a person has said it: a right a restore left open is decided by it.
    settle();
    return { key: def.key, value: previousValue, previousValue, overridden: before !== undefined, changed: false, changeId: null };
  }
  const writeRow = (): void => {
    if (kind === 'set') {
      ctx.store.db
        .prepare(
          `INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(workspace_id, key) DO UPDATE SET value_json = excluded.value_json,
             updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
        )
        .run(ctx.workspaceId, def.key, JSON.stringify(next), now, ctx.actor);
    } else {
      ctx.store.db.prepare('DELETE FROM workspace_setting WHERE workspace_id = ? AND key = ?').run(ctx.workspaceId, def.key);
    }
  };
  // An `access.*` row sits behind the access gate: `accessWrite.ts` judges and writes it (the rule above ran the same
  // judge on the same state; a refusal here is a change between the two and rolls the whole change back).
  if (def.key.startsWith('access.')) {
    const written = applyAccessChange(ctx, { kind: 'setting', key: def.key, value: kind === 'set' ? (next as SettingValue) : null });
    if (!written.ok) throw new AccessSettingRefused(written);
  } else writeRow();
  settle();
  const changeId = ctx.ids.next('wsc');
  const how = options.how ?? provenanceOf(ctx, def);
  ctx.store.db
    .prepare(
      `INSERT INTO workspace_setting_change
         (id, workspace_id, key, kind, old_value_json, new_value_json, reason, actor, at, seat, via, approved_by, drafted_action_id, capability)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      changeId,
      ctx.workspaceId,
      def.key,
      kind,
      row === undefined ? null : row.value_json,
      kind === 'set' ? JSON.stringify(next) : null,
      reason,
      ctx.actor,
      now,
      how.seat,
      how.via,
      how.approvedBy,
      how.draftedActionId,
      how.capability,
    );
  // G24 K1 (US-G24.3): the configuration ledger's row, naming this history row. In the same transaction, so a replay
  // (answered from the memo before this runs) writes none and a refusal below rolls it back with the change.
  recordConfigChange(ctx, {
    area: 'settings',
    object: `settings.${def.key}`,
    op: kind,
    before: row === undefined ? null : row.value_json,
    after: kind === 'set' ? JSON.stringify(next) : null,
    areaRowId: changeId,
    seat: how.seat,
    ...(how.draftedActionId !== null ? { vorschlag: how.draftedActionId } : {}),
    reason,
  });
  // The chain row says THAT the setting changed (`update`, the generic change word the audit vocabulary
  // already carries); the history row above says set or reset, from what to what, and why.
  ctx.audit.record({ entityKind: 'workspace_setting', entityId: def.key, action: 'update', actor: ctx.actor, at: now });
  // The key's own consequence, in this same transaction (a replay never reaches here, and an unchanged
  // value returned above): for the Belegnummer, the owed catch-up when numbering is on again.
  if (options.runAfterChange !== false) SETTING_RULES[def.key]?.afterChange?.(ctx, def.key, now);
  const value = kind === 'set' ? (next as SettingValue) : def.default;
  return { key: def.key, value, previousValue, overridden: kind === 'set', changed: true, changeId };
}

/**
 * G23 (D230): the configuration package's writer of ONE setting row. No capability check and no rule here:
 * the package screened every item first (`settingRuleProblem`, the item's owning capability) and runs this
 * inside its own transaction and memo. `pin` writes the explicit row even when the value equals the default
 * (the value then no longer follows a later default). The provenance is the package's, passed in. A portable
 * key has no `afterChange`; one is never run here.
 */
export function writeSettingFromPackage(
  ctx: WorkspaceContext,
  def: SettingDef,
  value: SettingValue,
  mode: 'set' | 'pin',
  how: ChangeProvenance,
  reason: string,
): SettingsSetOk {
  if (def.portable !== undefined) throw new Error(`writeSettingFromPackage: '${def.key}' is not portable (${def.portable})`);
  return applyChange(ctx, def, 'set', value, reason, { pin: mode === 'pin', how, runAfterChange: false });
}

/**
 * US-A11.36: `set_invoice_account` writes the account of ONE currency into the mapping. The verb judged that account; the
 * others stay as they stand, so a second one that no longer holds never blocks the repair of the first. The gates of
 * `settings_set` run here all the same (a person, the owning right, the control settings). null: written.
 */
export function writeInvoiceAccountMapping(ctx: WorkspaceContext, value: string, reason: string, now: string): Err | null {
  const def = settingDef(ACCOUNT_MAPPING_KEY) as SettingDef;
  const humanOnly = refuseHumanOnly(ctx, def.key);
  if (humanOnly !== null) return humanOnly;
  const capable = ctx.capabilities.assert(def.owningCapability);
  if (!capable.ok) return capable as Err;
  const control = controlSettingRefusal(ctx, def.key);
  if (control !== null) return control as Err;
  if (value === '') applyChange(ctx, def, 'reset', undefined, reason, { now });
  else applyChange(ctx, def, 'set', value, reason, { now });
  return null;
}

/**
 * G04 item 17: a restored company goes on behind the last number its source used. The start setting of the series,
 * written by the system with its history row, its ledger row and its year (`recordNumberStart`), so it reads and is
 * changed like a start a person set. The caller (the restore) judged that it moves forward and holds the transaction.
 */
export function continueNumberStart(ctx: WorkspaceContext, key: string, value: number, reason: string, now: string): void {
  const def = settingDef(key);
  if (def === undefined || SETTING_RULES[key] !== NUMBER_START_RULE) throw new Error(`continueNumberStart: '${key}' is no start of a series`);
  applyChange(ctx, def, 'set', value, reason, { now, how: { seat: 'system', via: 'direct', approvedBy: null, draftedActionId: null, capability: def.owningCapability } });
}

/**
 * G24 K1 (US-G24.4): the configuration revert's writer of ONE setting, back to `beforeJson` (the raw stored JSON the
 * reverted change replaced; null: no override was stored, so the way back is a reset). Every check `settings_set` or
 * `settings_reset` runs runs here, in the same order: a group key, human-only, the owning capability, the
 * control-setting gate, the schema and the key's own rule. Then the same `applyChange` writes the row, the history
 * row, the A03 row and the ledger row. A value restored explicitly stays explicit (`pin`), so a pinned default comes
 * back pinned. Runs inside the revert's transaction and memo; answers the refusal, or what changed.
 */
export function restoreSettingForRevert(ctx: WorkspaceContext, def: SettingDef, beforeJson: string | null, reason: string): Err | SettingsSetOk {
  if (def.holder === 'group') return err('invalid_input', { field: 'key', reason: 'group_key', verb: 'group_setting_set' }) as Err;
  const humanOnly = refuseHumanOnly(ctx, def.key);
  if (humanOnly !== null) return humanOnly;
  const capable = ctx.capabilities.assert(def.owningCapability);
  if (!capable.ok) return capable as Err;
  const control = controlSettingRefusal(ctx, def.key);
  if (control !== null) return control as Err;
  const now = ctx.clock.now();
  if (beforeJson === null) {
    const refused = ruleRefusal(ctx, def.key, def.default, reason, now);
    if (refused !== null) return refused;
    return applyChange(ctx, def, 'reset', undefined, reason, { now });
  }
  let value: unknown;
  try {
    value = JSON.parse(beforeJson) as unknown;
  } catch {
    return err('invalid_setting_value', { key: def.key, value: beforeJson, schema: def.schema }) as Err;
  }
  if (!valueFitsSchema(def.schema, value)) return err('invalid_setting_value', { key: def.key, value: value as SettingValue, schema: def.schema }) as Err;
  const refused = ruleRefusal(ctx, def.key, value, reason, now);
  if (refused !== null) return refused;
  return applyChange(ctx, def, 'set', value, reason, { now, pin: true });
}

/**
 * G24 K1: the raw stored JSON of `key` right now (null: no override, or a lapsed one), as the ledger records it, with
 * who stored it and when (the revert names them when the value moved outside the ledger).
 */
export function currentSettingState(ctx: WorkspaceContext, key: string): { json: string | null; by: string | null; at: string | null } {
  const row = storedRow(ctx, key);
  return { json: row?.value_json ?? null, by: row?.updated_by ?? null, at: row?.updated_at ?? null };
}

/**
 * Change one setting. `value` must fit the key's schema exactly (`invalid_setting_value`); `reason` is
 * optional (D202); the owning capability is required (`permission_denied`).
 */
export function settingsSet(ctx: WorkspaceContext, input: SettingsSetInput): Result<SettingsSetOk> {
  const v = validateChange(ctx, input);
  if ('refusal' in v) return v.refusal;
  const { def, reason, idempotencyKey } = v;
  const replayed = ctx.store.recallIdempotent<Result<SettingsSetOk>>(ctx.workspaceId, idempotencyKey, 'settings_set');
  if (replayed !== undefined) return replayed;
  if (!valueFitsSchema(def.schema, input.value)) {
    return err('invalid_setting_value', { key: def.key, value: input.value === undefined ? null : input.value, schema: def.schema });
  }
  const next = input.value;
  const now = ctx.clock.now(); // the act's one read (critic r2 R2-2)
  const refused = ruleRefusal(ctx, def.key, next, reason, now);
  if (refused !== null) return refused;
  return ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, 'settings_set', () =>
    ok<SettingsSetOk>(applyChange(ctx, def, 'set', next, reason, { now })),
  );
}

/** Return one setting to its registry default (removes the override). Reason optional (D202). */
export function settingsReset(ctx: WorkspaceContext, input: SettingsResetInput): Result<SettingsSetOk> {
  const v = validateChange(ctx, input);
  if ('refusal' in v) return v.refusal;
  const { def, reason, idempotencyKey } = v;
  // A replay answers the stored result before any rule re-judges a state that has moved since (the order
  // `settingsSet` keeps); a reset leaves the default in force, so that is the value a rule judges.
  const replayed = ctx.store.recallIdempotent<Result<SettingsSetOk>>(ctx.workspaceId, idempotencyKey, 'settings_reset');
  if (replayed !== undefined) return replayed;
  const now = ctx.clock.now(); // the act's one read (critic r2 R2-2)
  const refused = ruleRefusal(ctx, def.key, def.default, reason, now);
  if (refused !== null) return refused;
  return ctx.store.rememberIdempotent(ctx.workspaceId, idempotencyKey, 'settings_reset', () =>
    ok<SettingsSetOk>(applyChange(ctx, def, 'reset', undefined, reason, { now })),
  );
}

// --- D202 point 6: the history reader --------------------------------------------------------------------

export interface SettingsHistoryInput {
  key?: unknown;
  area?: unknown;
  limit?: unknown;
  /** The `nextBefore` of the previous page: the id of the last row it answered. */
  before?: unknown;
}

/** One change as `settings_history` answers it. */
export interface SettingChangeView {
  id: string;
  key: string;
  kind: 'set' | 'reset';
  /** The value before and after (null: the default was in force, or the reset removed the override). */
  oldValue: SettingValue | null;
  newValue: SettingValue | null;
  actor: string;
  /** Null on a row written before D202 (unknown, never claimed). */
  seat: ChangeProvenance['seat'] | null;
  via: ChangeProvenance['via'] | null;
  approvedBy: string | null;
  /** Who drafted the Vorschlag a person approved (`via: vorschlag`). */
  proposedBy: string | null;
  draftedActionId: string | null;
  capability: string | null;
  /** The reason as written; null when none was given. */
  reason: string | null;
  at: string;
}

export type SettingsHistoryOk = { changes: SettingChangeView[]; nextBefore: string | null };

export const SETTINGS_HISTORY_DEFAULT_LIMIT = 50;
export const SETTINGS_HISTORY_MAX_LIMIT = 200;

function parsedValue(json: string | null): SettingValue | null {
  if (json === null) return null;
  try {
    const v = JSON.parse(json) as unknown;
    return typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string' ? v : null;
  } catch {
    return null;
  }
}

interface ChangeRow {
  id: string;
  key: string;
  kind: 'set' | 'reset';
  old_value_json: string | null;
  new_value_json: string | null;
  reason: string;
  actor: string;
  at: string;
  seat: ChangeProvenance['seat'] | null;
  via: ChangeProvenance['via'] | null;
  approved_by: string | null;
  drafted_action_id: string | null;
  capability: string | null;
  proposed_by: string | null;
}

/**
 * Who changed which setting, from what to what, when, how and under which permission: the append-only
 * `workspace_setting_change` rows, newest first, for one key, one area or the whole workspace. Paged by the
 * row before which to continue (`before`, the previous page's `nextBefore`). A pure read, tenant-scoped
 * (§H-TENANT): every statement names `ctx.workspaceId`, the Vorschlag join included.
 */
export function settingsHistory(ctx: WorkspaceContext, input: SettingsHistoryInput): Result<SettingsHistoryOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  let keys: string[] | null = null;
  if (input.key !== undefined && input.key !== null) {
    if (typeof input.key !== 'string' || input.key.length === 0) return err('invalid_input', { field: 'key' });
    if (settingDef(input.key) === undefined) return err('unknown_setting', { key: input.key });
    keys = [input.key];
  }
  if (input.area !== undefined && input.area !== null) {
    if (typeof input.area !== 'string' || !SETTINGS_AREA_DEFS.some((a) => a.id === input.area)) {
      return err('invalid_input', { field: 'area', allowed: SETTINGS_AREA_DEFS.map((a) => a.id) });
    }
    const inArea = SETTINGS.filter((d) => presentationOf(d.key, d.label).area === input.area).map((d) => d.key);
    keys = keys === null ? inArea : keys.filter((k) => inArea.includes(k));
  }
  let limit = SETTINGS_HISTORY_DEFAULT_LIMIT;
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > SETTINGS_HISTORY_MAX_LIMIT) {
      return err('invalid_input', { field: 'limit', min: 1, max: SETTINGS_HISTORY_MAX_LIMIT });
    }
    limit = input.limit;
  }
  const where: string[] = ['c.workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (input.before !== undefined && input.before !== null) {
    if (typeof input.before !== 'string' || input.before.length === 0) return err('invalid_input', { field: 'before' });
    const anchor = ctx.store.db
      .prepare('SELECT at, id FROM workspace_setting_change WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.before) as { at: string; id: string } | undefined;
    if (anchor === undefined) return err('invalid_input', { field: 'before', reason: 'not a change of this workspace' });
    where.push('(c.at < ? OR (c.at = ? AND c.id < ?))');
    params.push(anchor.at, anchor.at, anchor.id);
  }
  if (keys !== null && keys.length === 0) return ok<SettingsHistoryOk>({ changes: [], nextBefore: null });
  if (keys !== null) {
    where.push(`c.key IN (${keys.map(() => '?').join(', ')})`);
    params.push(...keys);
  }
  const rows = ctx.store.db
    .prepare(
      `SELECT c.id, c.key, c.kind, c.old_value_json, c.new_value_json, c.reason, c.actor, c.at,
              c.seat, c.via, c.approved_by, c.drafted_action_id, c.capability, a.actor AS proposed_by
         FROM workspace_setting_change c
         LEFT JOIN agent_action a ON a.workspace_id = c.workspace_id AND a.id = c.drafted_action_id
        WHERE ${where.join(' AND ')}
        ORDER BY c.at DESC, c.id DESC
        LIMIT ?`,
    )
    .all(...params, limit + 1) as ChangeRow[];
  const page = rows.slice(0, limit);
  const changes: SettingChangeView[] = page.map((r) => ({
    id: r.id,
    key: r.key,
    kind: r.kind,
    oldValue: parsedValue(r.old_value_json),
    newValue: parsedValue(r.new_value_json),
    actor: r.actor,
    seat: r.seat,
    via: r.via,
    approvedBy: r.approved_by,
    proposedBy: r.proposed_by,
    draftedActionId: r.drafted_action_id,
    capability: r.capability,
    reason: r.reason.length > 0 ? r.reason : null,
    at: r.at,
  }));
  return ok<SettingsHistoryOk>({ changes, nextBefore: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null });
}
