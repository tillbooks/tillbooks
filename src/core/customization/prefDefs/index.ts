/**
 * D178 point 7, THE PER-PERSON PREFERENCE REGISTRY: every preference a person can set for themselves.
 *
 * The owner's rule (D178, 21.10.2026): every option presented is a setting, pure looks included.
 * Workspace behaviour lives in D172's registry (`core/settings/registry.ts`); a choice that belongs to ONE
 * PERSON lives here. The verbs (`prefs_list`, `prefs_get`, `prefs_set`, `prefs_reset`, `../prefs.ts`), the
 * Studio's `usePref` hook and the Meine Einstellungen page all derive from a def; nothing else is edited.
 *
 * ONE FILE PER AREA, ONE LINE HERE. An area (`appearance`, and later the rail and the bank columns) keeps
 * its defs in `prefDefs/<area>.ts` and joins the aggregate below with one spread line, so concurrent
 * capability branches collide over a line rather than inside each other's lists.
 *
 * PURE, AND THAT IS LOAD-BEARING. This module and everything it imports is data plus pure checks, with no
 * Node dependency: the Studio imports it AT RUNTIME for the defaults it renders before the first
 * `prefs_list` answers (the `entities.ts` precedent), so the default on screen and the default the engine
 * answers are one implementation and never a mirror. `test/style/studio-sees-payloads.test.mjs` fails the
 * build if anything the Studio pulls in reaches a Node builtin.
 *
 * Module load ASSERTS the registry, the D172 idiom: a malformed def is a crash on import, not a runtime
 * surprise on somebody's settings page.
 */

import { valueFitsSchema } from '../../settings/registry.js';
import { APPEARANCE_PREFS } from './appearance.js';
import { ATTENTION_PREFS } from './attention.js';
import { NAV_PREFS } from './nav.js';
import { BANK_PREFS } from './bank.js';
import { PRICES_PREFS } from './prices.js';
import { MOTION_PREFS, OVERVIEW_PREFS } from './overview.js';
import { AREA_PREFS } from './area.js';
import { PAYMENTS_PREFS } from './payments.js';
import { BANK_COLUMN_PREFS } from './bankColumns.js';
import { FIELD_PREFS } from './fields.js';
import { FORM_PREFS } from './forms.js';
import { SETTINGS_PREFS } from './settings.js';
import { AGENT_MAY_SET_PREFS, AGENT_WRITES_THROUGH } from './agentAccess.js';
import { LINES_PREFS } from './lines.js';
import { MONEY_PREFS } from './money.js';
import { FEEDBACK_PREFS } from './feedback.js';
import { ITEMS_PREFS } from './items.js';
import { DOCUMENTS_PREFS } from './documents.js';
import { SALES_ORDERS_PREFS } from './salesOrders.js';
import { DEALS_PREFS } from './deals.js';
import { RECURRING_PREFS } from './recurring.js';
import { PAYROLL_PREFS } from './payroll.js';
import { ASSETS_PREFS } from './assets.js';
import { ACCOUNTS_PREFS } from './accounts.js';
import { INVENTORY_PREFS } from './inventory.js';
import { CONTAINERS_PREFS } from './containers.js';
import { CASH_PREFS } from './cash.js';
import { PURCHASING_PREFS, EINKAUF_LIST_PREFS } from './purchasing.js';
import { PROJECTS_PREFS } from './projects.js';
import { PAYABLES_PREFS } from './payables.js';
import { SPESEN_PREFS } from './spesen.js';
import { SETUP_PREFS } from './setup.js';
import { BACKUPS_PREFS } from './backups.js';
import { TABLES_PREFS } from './tables.js';
import { ACCESS_PREFS, ADMIN_PREFS } from './admin.js';
import { VAT_PREFS } from './vat.js';
import { KONZERN_PREFS } from './konzern.js';
import { CLOSING_PREFS } from './closing.js';
import { RELEASES_PREFS } from './releases.js';
import { REVIEW_PREFS } from './review.js';
import { TURNOVER_PREFS } from './turnover.js';
import { INSIGHTS_PREFS } from './insights.js';
import { REPORTS_PREFS } from './reports.js';
import { JOURNAL_PREFS } from './journal.js';
import { OPEN_ITEMS_PREFS } from './openItems.js';
import { AGENT_PANEL_PREFS } from './agent.js';
import type { LocalisedText, PrefArea, PrefDef, PrefJsonSchema, PrefSchema, PrefScope, PrefValue } from './types.js';

export type {
  LocalisedText,
  PrefArea,
  PrefDef,
  PrefJsonSchema,
  PrefJsonValue,
  PrefSchema,
  PrefScope,
  PrefValue,
} from './types.js';

/** The largest `json` preference a def may declare, in UTF-8 bytes of its serialised value. */
export const MAX_PREF_JSON_BYTES = 16384;

/** How deep a `json` value may nest. Deeper is refused rather than walked: no def needs it. */
export const MAX_PREF_JSON_DEPTH = 16;

/** The two scopes (§H-ENUM, owned here). */
export const PREF_SCOPES: readonly PrefScope[] = ['person', 'workspace'];

/**
 * THE REGISTRY. One spread line per area file; append, never reorder (Meine Einstellungen shows the areas
 * and the defs inside each in this order).
 */
export const PREF_DEFS: readonly PrefDef[] = [
  // D178 point 7: the colour scheme and the density (E0).
  ...APPEARANCE_PREFS,
  // D178 point 11: how Pendenzen is cut, by area or by kind (N4).
  ...ATTENTION_PREFS,
  // D178 points 6, 7 and 15 to 17: the rail's looks and its per-workspace arrangement (N6).
  ...NAV_PREFS,
  // D178 point 10: where the /bank detail area sits and how big it is (N2).
  ...BANK_PREFS,
  // D178 point 14: the motion level, shown in the Darstellung area (N5).
  ...MOTION_PREFS,
  // D178 points 12 and 13: the Übersicht's bank action, content and widget arrangement (N5).
  ...OVERVIEW_PREFS,
  // D211 point 4: the arrangement of the area overview pages.
  ...AREA_PREFS,
  // D213 (R19): the payment confirmation, out of localStorage.
  ...PAYMENTS_PREFS,
  // D213 (R19): the bank table's column widths, out of localStorage (the Bank area, listed after its other prefs).
  ...BANK_COLUMN_PREFS,
  // D215 points 1, 4 and 5: the one transaction line on Bank, Pendenzen and the Übersicht.
  ...LINES_PREFS,
  // D214 point 8: setting choices as icons where one icon carries the meaning.
  ...SETTINGS_PREFS,
  // D216 points 7 and 15: how a signed amount reads in the lists (the currency code, the plus on money in).
  ...MONEY_PREFS,
  // D217: where the feedback dialog hands a report off (GitHub by default, or email).
  ...FEEDBACK_PREFS,
  // G23 (D230): a person's own hidden field groups of a form, on top of the workspace's form layout.
  ...FORM_PREFS,
  ...FIELD_PREFS,
  // D00 Artikel U1 (D228 point 8): how the Artikel page opens, lists and counts for one person.
  ...ITEMS_PREFS,
  // D03 Aufträge (D235 layout A): the to-do counts above the order list.
  ...DOCUMENTS_PREFS,
  ...SALES_ORDERS_PREFS,
  // C01 Pipeline (D235 W3): the next activity on the card, board or table, the table's columns.
  ...DEALS_PREFS,
  // D234 W3 (A12 §6b): the Wiederkehrend page's layout, columns and monthly total for one person.
  ...RECURRING_PREFS,
  // The Lohn page (owner pick 25.11.2026): A months with rows, C months left and month right.
  ...PAYROLL_PREFS,
  // D241 Anlagen (an-list-columns): the register's columns for one person.
  ...ASSETS_PREFS,
  // D243 Kasse (area 13, the owner's pick of 25.11.2026): the page layout and the closed days for one person.
  ...CASH_PREFS,
  // D236 Einkauf (slice D, ek-list-columns): the Bestellungen list's columns for one person.
  ...PURCHASING_PREFS,
  // D236 Einkauf (slice E): the Wareneingänge and Anforderungen columns, the person's Einkauf tab strip.
  ...EINKAUF_LIST_PREFS,
  // UI pass 25.11.2026 (Projekte und Zeit): the page layout (list or flow), the list columns, the Zeit view, the capacity bar, the unbilled grouping.
  ...PROJECTS_PREFS,
  // Lager (area 8, layout pick of 25.11.2026): the page layout, the stock list's columns and zero rows for one person.
  ...INVENTORY_PREFS,
  ...CONTAINERS_PREFS,
  // UI pass 25.11.2026 area 7: the Kreditoren page's layout (A list, C side by side), columns and aging tiles.
  ...PAYABLES_PREFS,
  // E02 Spesen und Personal (area 10, pick of 25.11.2026): the page layout, the line columns and the line VAT.
  ...SPESEN_PREFS,
  // The Einrichten hub (owner pick 02.12.2026): the layout, the steps shown, the Übersicht row, the menu row, the next step.
  ...SETUP_PREFS,
  // The page «Sicherungen» (owner pick 23.12.2026, C «Zeitlinie»).
  ...BACKUPS_PREFS,
  // D262 (area 4 of the 03.12 picker, pick B): every list sorts and filters through its column heads.
  ...TABLES_PREFS,
  ...ADMIN_PREFS,
  // The MWST-Abrechnung screen (owner's pick, 12.12.2026): layout, form rows and look, steps, checks, receipt.
  ...VAT_PREFS,
  // Konten (audit point accounts-2): what a click on an account opens for one person.
  ...ACCOUNTS_PREFS,
  ...CLOSING_PREFS,
  // O01 small notice (owner, 15.12.2026): the version a person skipped on the update card.
  ...RELEASES_PREFS,
  // The page Prüfung (A25 §11): what happens after an entry is approved.
  ...REVIEW_PREFS,
  // G23 US-G23.20 (D278.3): the person closed the notice pointing to the Team profile in this workspace.
  ...ACCESS_PREFS,
  // The group check (owner's picks, 22.12.2026): the group account column and the empty date's words.
  ...KONZERN_PREFS,
  // turnover-2 (22.12.2026): whether the Umsatz page shows a figure that is zero.
  ...TURNOVER_PREFS,
  // D303 Insights (owner, 20.12.2026): the board per person and book, the agent's cadence, the picked looks.
  ...INSIGHTS_PREFS,
  ...REPORTS_PREFS,
  ...JOURNAL_PREFS,
  // D324 (V1): the boxes, fields and views of the page «Preise» for one person.
  ...PRICES_PREFS,
  // A16 US-A16.21 (the owner's answer of 22.12.2026): the views of Offene Posten and what belongs to them.
  ...OPEN_ITEMS_PREFS,
  // Round 2412-3 (owner, 24.12.2026): the agent button of every page, and where a page's explanations live.
  ...AGENT_PANEL_PREFS,
];

const KEY_SHAPE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const AREA_SHAPE = /^[a-z][a-z0-9_]*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** True for a value the JSON wire can carry unchanged: no `undefined`, no NaN, no class instance. */
function isJsonSafe(value: unknown, depth = 0): boolean {
  if (depth > MAX_PREF_JSON_DEPTH) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((v) => isJsonSafe(v, depth + 1));
  if (isPlainObject(value)) return Object.values(value).every((v) => isJsonSafe(v, depth + 1));
  return false;
}

/** The serialised size of a value, in UTF-8 bytes. `TextEncoder` exists in Node and in every browser. */
export function prefJsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** Why a value does not fit a `json` schema, or undefined when it does. */
export function prefJsonProblem(schema: PrefJsonSchema, value: unknown): 'wrong_root' | 'not_json' | 'too_large' | undefined {
  if (schema.root === 'array' ? !Array.isArray(value) : !isPlainObject(value)) return 'wrong_root';
  if (!isJsonSafe(value)) return 'not_json';
  if (prefJsonBytes(value) > schema.maxBytes) return 'too_large';
  return undefined;
}

/** Whether `value` satisfies `schema` exactly (no coercion: `'1'` is not the integer 1). */
export function prefValueFits(schema: PrefSchema, value: unknown): value is PrefValue {
  if (schema.type === 'json') return prefJsonProblem(schema, value) === undefined;
  return valueFitsSchema(schema, value);
}

function hasBothTexts(text: LocalisedText | undefined): boolean {
  return text !== undefined && typeof text.en === 'string' && typeof text['de-CH'] === 'string' && text.en.trim() !== '' && text['de-CH'].trim() !== '';
}

function sameText(a: LocalisedText, b: LocalisedText): boolean {
  return a.en === b.en && a['de-CH'] === b['de-CH'];
}

/** Throws on a malformed registry; runs at module load and is exported for the guard suite. */
export function assertPrefDefs(rows: readonly PrefDef[]): void {
  const seen = new Set<string>();
  const areaLabels = new Map<string, LocalisedText>();
  for (const d of rows) {
    const where = `preference registry: '${d.key}'`;
    if (!KEY_SHAPE.test(d.key)) throw new Error(`${where} is not <area>.<name> in lower case`);
    if (seen.has(d.key)) throw new Error(`${where} is registered twice`);
    seen.add(d.key);
    if (!AREA_SHAPE.test(d.area.id)) throw new Error(`${where} names the malformed area id '${d.area.id}'`);
    if (!d.key.startsWith(`${d.area.id}.`)) throw new Error(`${where} does not start with its area id '${d.area.id}.'`);
    if (!(PREF_SCOPES as readonly string[]).includes(d.scope)) throw new Error(`${where} names the unknown scope '${String(d.scope)}'`);
    const schema = d.schema;
    if (schema.type === 'json') {
      if (schema.root !== 'array' && schema.root !== 'object') throw new Error(`${where}: a json root is 'array' or 'object'`);
      if (!Number.isInteger(schema.maxBytes) || schema.maxBytes < 2 || schema.maxBytes > MAX_PREF_JSON_BYTES) {
        throw new Error(`${where}: maxBytes must be an integer from 2 to ${MAX_PREF_JSON_BYTES}`);
      }
    }
    if ((schema.type === 'integer' || schema.type === 'number') && !(schema.min <= schema.max)) {
      throw new Error(`${where}: min is above max`);
    }
    if (schema.type === 'string' && (!Number.isInteger(schema.maxLength) || schema.maxLength < 1)) {
      throw new Error(`${where}: maxLength must be a positive integer`);
    }
    if (schema.type === 'enum') {
      if (schema.values.length < 2) throw new Error(`${where}: an enum needs at least two values (one value is not a choice)`);
      if (new Set(schema.values).size !== schema.values.length) throw new Error(`${where}: an enum value is listed twice`);
      const labels = d.valueLabels;
      if (labels === undefined) throw new Error(`${where}: an enum needs a valueLabels entry for every value`);
      for (const v of schema.values) {
        if (!hasBothTexts(labels[v])) throw new Error(`${where}: the enum value '${v}' lacks an en or de-CH label`);
      }
      for (const k of Object.keys(labels)) {
        if (!schema.values.includes(k)) throw new Error(`${where}: valueLabels names '${k}', which is not one of its values`);
      }
    } else if (d.valueLabels !== undefined) {
      throw new Error(`${where}: valueLabels is for an enum only`);
    }
    if (!prefValueFits(schema, d.default)) {
      throw new Error(`${where}: the default ${JSON.stringify(d.default)} does not fit its schema`);
    }
    for (const text of [d.label, d.description, d.area.label]) {
      if (!hasBothTexts(text)) throw new Error(`${where} lacks an en or de-CH text`);
    }
    const known = areaLabels.get(d.area.id);
    if (known === undefined) areaLabels.set(d.area.id, d.area.label);
    else if (!sameText(known, d.area.label)) throw new Error(`${where}: the area '${d.area.id}' carries two different labels`);
  }
}

assertPrefDefs(PREF_DEFS);

// D213 (R5): every key an agent may set for a person names a registered preference.
for (const key of AGENT_MAY_SET_PREFS) {
  if (!PREF_DEFS.some((d) => d.key === key)) throw new Error(`preference registry: AGENT_MAY_SET_PREFS names '${key}', which is not a preference`);
}

for (const key of AGENT_WRITES_THROUGH.keys()) {
  if (!PREF_DEFS.some((d) => d.key === key)) throw new Error(`preference registry: AGENT_WRITES_THROUGH names '${key}', which is not a preference`);
  if (AGENT_MAY_SET_PREFS.has(key)) throw new Error(`preference registry: '${key}' is written through its own verbs, never through prefs_set`);
}
export { AGENT_MAY_SET_PREFS, AGENT_WRITES_THROUGH } from './agentAccess.js';

const BY_KEY: ReadonlyMap<string, PrefDef> = new Map(PREF_DEFS.map((d) => [d.key, d]));

/** The def for `key`, or undefined for a key this build does not know. */
export function prefDef(key: unknown): PrefDef | undefined {
  return typeof key === 'string' ? BY_KEY.get(key) : undefined;
}

/** The areas, each once, in registry order. */
export const PREF_AREAS: readonly PrefArea[] = (() => {
  const out: PrefArea[] = [];
  for (const d of PREF_DEFS) if (!out.some((a) => a.id === d.area.id)) out.push(d.area);
  return out;
})();

/** The default of `key` in this build, or undefined for an unknown key. */
export function prefDefault(key: string): PrefValue | undefined {
  return BY_KEY.get(key)?.default;
}
