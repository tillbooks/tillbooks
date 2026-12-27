/**
 * G23 (D227 §5, D230): THE CONFIGURATION PACKAGE. A workspace's setup as one canonical JSON file: the portable
 * settings (layer 1), the form layouts (layer 3) and the custom field definitions (layer 4), the saved views and the
 * automation rules (`looks.ts`), plus the plugin list as information. Never a record value, never a secret.
 *
 * THE THREE PRINCIPLES (spec §4 head):
 *  1. A package adds no governance of its own. Only a PERSON applies a whole package (`configApply` refuses
 *     every governed seat). An agent sets a package up through the per-item `calls` the diff lists
 *     (`settings_set`, `forms_set`, `define_field`), each governed as by hand.
 *  2. A package carries configuration, never a book's own state: a non-portable key (`portable` on its registry
 *     row) is dropped and listed as not applied, so the preview is a PURE check and the apply writes rows only.
 *  3. What this build cannot take is decided by what it DECLARED (retirements, portability). Every other misfit
 *     refuses the whole package.
 *
 * OVERLAY: a package sets what it names and keeps what it does not name. ALL OR NOTHING: one transaction. The
 * apply recomputes the preview inside that transaction and refuses when its digest differs (`preview_stale`).
 */

import type { WorkspaceContext } from '../../context.js';
import { ok, err, type Err, type Result } from '../../result.js';
import { isGovernedSeat } from '../../access/capability.js';
import { TILL_PACKAGE_VERSION } from '../../version.js';
import {
  RETIRED_SETTINGS,
  RETIRED_VALUES,
  SETTINGS,
  settingDef,
  valueFitsSchema,
  type SettingDef,
  type SettingValue,
} from '../../settings/registry.js';
import { settingInForce, settingRuleProblem, writeSettingFromPackage, type ChangeProvenance } from '../../settings/settings.js';
import { isMoneyPathSetting } from '../../settings/moneyPath.js';
import { isPersonOnlyQuestionKey } from '../../onboarding/setupCatalog.js';
import { presentationOf } from '../../settings/presentation.js';
import { defineField, MAX_FIELDS_PER_KIND } from '../fields.js';
import { textNames } from '../fieldNames.js';
import { FORM_DEFS, formDef } from '../forms/defs.js';
import { admissibleStoredLayout, canonicalLayout, EMPTY_LAYOUT, isDefaultLayout, layoutJson, writeFormLayoutFromPackage, type FormLayout } from '../forms/layouts.js';
import { canonicalJson, canonicalize, sha256Hex } from './canonical.js';
import { idempotencyKeyConflict } from '../../store/idempotencyArgs.js';
import { withConfigChangeSet } from './ledger.js';
import { readCapabilityForKind } from '../../access/actionCapabilities.js';
import { viewNameProblem, viewProblem } from '../views.js';
import { ruleProblem } from '../../automation/rules.js';
import {
  exportLooks,
  heldRules,
  heldViews,
  readRules,
  readViews,
  ruleInput,
  ruleMeaning,
  rulePatch,
  rulePath,
  viewInput,
  viewPatch,
  viewPath,
  viewsClash,
  writeRule,
  writeView,
  type RuleSpec,
  type ViewSpec,
} from './looks.js';

export const PACKAGE_FORMAT = 'till.config';
/** 2: the layers `views` and `automations`. A package without them is still written as 1, so an older build reads it. */
export const CURRENT_FORMAT_VERSION = 2;
/** The layers a package of this format carries (§H-ENUM, single point). */
export const PACKAGE_LAYERS = ['settings', 'forms', 'fields', 'views', 'automations', 'plugins'] as const;

type Text = { en: string; 'de-CH': string };

export interface FieldSpec {
  labelI18n: Record<string, string>;
  type: string;
  options?: string[];
  required: boolean;
  defaultValue?: unknown;
  sort: number;
}

export interface ConfigPackage {
  format: typeof PACKAGE_FORMAT;
  formatVersion: number;
  source?: { tillVersion?: string; commit?: string | null };
  meta?: { id?: string; label?: Text };
  layers: {
    settings?: Record<string, SettingValue>;
    forms?: Record<string, FormLayout>;
    fields?: Record<string, Record<string, FieldSpec>>;
    /** Format 2, present only when there are any. */
    views?: ViewSpec[];
    automations?: RuleSpec[];
    plugins?: { name: string; version: string }[];
  };
}

/**
 * FORMAT STEPS: one pure function per earlier format, `from` -> `from + 1`. Never edited once shipped; an old
 * package is upgraded in memory before anything else reads it. 1 to 2 added two layers and changed none.
 */
export const FORMAT_STEPS: ReadonlyArray<{ from: number; up(pkg: Record<string, unknown>): Record<string, unknown> }> = [{ from: 1, up: (pkg) => pkg }];

// --- reading a package -------------------------------------------------------------------------------------

export interface Refusal {
  path: string;
  code: string;
  detail?: Record<string, unknown>;
}

export interface Normalised {
  settings: Map<string, SettingValue>;
  forms: Map<string, FormLayout>;
  fields: Map<string, Map<string, FieldSpec>>;
  views: ViewSpec[];
  automations: RuleSpec[];
  plugins: { name: string; version: string }[];
  retired: { path: string; successor: string | null }[];
  notApplied: { path: string; why: string }[];
  refusals: Refusal[];
  formatVersion: number;
  meta: ConfigPackage['meta'] | null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** The structural check and the format upgrade. Answers the package as this build's format, or the refusal. */
function readFormat(raw: unknown): { pkg: Record<string, unknown>; formatVersion: number } | { refusal: Err } {
  if (!isObject(raw) || raw.format !== PACKAGE_FORMAT) {
    return { refusal: err('invalid_package', { reason: `a package is an object with format "${PACKAGE_FORMAT}"` }) as Err };
  }
  const v = raw.formatVersion;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return { refusal: err('invalid_package', { reason: 'formatVersion is a whole number from 1' }) as Err };
  if (v > CURRENT_FORMAT_VERSION) return { refusal: err('package_too_new', { formatVersion: v, supported: CURRENT_FORMAT_VERSION }) as Err };
  let pkg: Record<string, unknown> = raw;
  for (let from = v; from < CURRENT_FORMAT_VERSION; from += 1) {
    const step = FORMAT_STEPS.find((s) => s.from === from);
    if (step === undefined) return { refusal: err('invalid_package', { reason: `no format step from ${from}` }) as Err };
    pkg = step.up(pkg);
  }
  if (!isObject(pkg.layers)) return { refusal: err('invalid_package', { reason: 'layers is an object' }) as Err };
  for (const k of Object.keys(pkg.layers)) {
    if (!(PACKAGE_LAYERS as readonly string[]).includes(k)) return { refusal: err('invalid_package', { reason: `unknown layer ${k}`, layers: [...PACKAGE_LAYERS] }) as Err };
  }
  return { pkg, formatVersion: v };
}

/**
 * NORMALISE (spec §4.5), pure over this build's registries: the format, the declared retirements (U2), the
 * non-portable keys, and the structural refusals. What is left is compared by `planPackage`.
 */
export function normalisePackage(raw: unknown): { normalised: Normalised } | { refusal: Err } {
  const read = readFormat(raw);
  if ('refusal' in read) return read;
  const layers = read.pkg.layers as Record<string, unknown>;
  const n: Normalised = {
    settings: new Map(),
    forms: new Map(),
    fields: new Map(),
    views: [],
    automations: [],
    plugins: [],
    retired: [],
    notApplied: [],
    refusals: [],
    formatVersion: read.formatVersion,
    meta: isObject(read.pkg.meta) ? (read.pkg.meta as ConfigPackage['meta']) : null,
  };
  // settings: successors win over their retired names, so the retired ones are mapped first, then overwritten.
  const settings = layers.settings ?? {};
  if (!isObject(settings)) return { refusal: err('invalid_package', { reason: 'layers.settings is an object of key to value' }) as Err };
  const explicit = new Set(Object.keys(settings).filter((k) => settingDef(k) !== undefined));
  for (const [key, value] of Object.entries(settings)) {
    const path = `settings.${key}`;
    if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string') {
      n.refusals.push({ path, code: 'invalid_setting_value', detail: { key } });
      continue;
    }
    const live = settingDef(key);
    if (live === undefined) {
      const retired = RETIRED_SETTINGS.find((r) => r.key === key);
      if (retired === undefined) {
        n.refusals.push({ path, code: 'unknown_setting', detail: { key } });
        continue;
      }
      n.retired.push({ path, successor: retired.successor === null ? null : `settings.${retired.successor}` });
      if (retired.successor === null || explicit.has(retired.successor)) continue;
      const next = settingDef(retired.successor) as SettingDef;
      const mapped = typeof value === 'string' && retired.mapValue !== undefined && value in retired.mapValue ? (retired.mapValue[value] as SettingValue) : value;
      if (next.portable !== undefined) n.notApplied.push({ path: `settings.${next.key}`, why: next.portable });
      else n.settings.set(next.key, mapped);
      continue;
    }
    if (live.portable !== undefined) {
      n.notApplied.push({ path, why: live.portable });
      continue;
    }
    const retiredValue = RETIRED_VALUES.find((r) => r.key === key && r.value === value);
    if (retiredValue !== undefined) {
      n.retired.push({ path: `${path}=${String(value)}`, successor: `${path}=${String(retiredValue.successor)}` });
      n.settings.set(key, retiredValue.successor);
      continue;
    }
    n.settings.set(key, value);
  }
  // forms
  const forms = layers.forms ?? {};
  if (!isObject(forms)) return { refusal: err('invalid_package', { reason: 'layers.forms is an object of entity kind to layout' }) as Err };
  for (const [kind, layout] of Object.entries(forms)) {
    const path = `forms.${kind}`;
    const def = formDef(kind);
    if (def === undefined) {
      n.refusals.push({ path, code: 'unknown_form', detail: { entityKind: kind } });
      continue;
    }
    const res = canonicalLayout(def, layout, 'package');
    if ('problem' in res) {
      n.refusals.push({ path, code: res.problem.code, detail: { ...res.problem } });
      continue;
    }
    for (const m of res.retired) n.retired.push({ path: `${path}.${m}`, successor: null });
    n.forms.set(kind, res.layout);
  }
  // fields
  const fields = layers.fields ?? {};
  if (!isObject(fields)) return { refusal: err('invalid_package', { reason: 'layers.fields is an object of entity kind to field defs' }) as Err };
  for (const [kind, defs] of Object.entries(fields)) {
    if (!isObject(defs)) return { refusal: err('invalid_package', { reason: `layers.fields.${kind} is an object of key to field def` }) as Err };
    const m = new Map<string, FieldSpec>();
    for (const [key, spec] of Object.entries(defs)) {
      if (!isObject(spec) || typeof spec.type !== 'string' || !isObject(spec.labelI18n)) {
        n.refusals.push({ path: `fields.${kind}.${key}`, code: 'invalid_package', detail: { reason: 'a field def has labelI18n and type' } });
        continue;
      }
      m.set(key, {
        labelI18n: spec.labelI18n as Record<string, string>,
        type: spec.type,
        ...(Array.isArray(spec.options) ? { options: spec.options as string[] } : {}),
        required: spec.required === true,
        ...(spec.defaultValue !== undefined && spec.defaultValue !== null ? { defaultValue: spec.defaultValue } : {}),
        sort: Number.isInteger(spec.sort) ? (spec.sort as number) : 0,
      });
    }
    n.fields.set(kind, m);
  }
  // views and automation rules: their shape here, their meaning in the plan, as by hand
  const views = readViews(layers.views ?? []);
  if (views === null) return { refusal: err('invalid_package', { reason: 'layers.views is a list of { entityKind, name, filters, sort, columns, layout }' }) as Err };
  n.views = views;
  const automations = readRules(layers.automations ?? []);
  if (automations === null) return { refusal: err('invalid_package', { reason: 'layers.automations is a list of { name, trigger: { event }, condition, action: { tool, inputTemplate } }' }) as Err };
  n.automations = automations;
  // plugins: information
  const plugins = layers.plugins ?? [];
  if (!Array.isArray(plugins) || !plugins.every((p) => isObject(p) && typeof p.name === 'string' && typeof p.version === 'string')) {
    return { refusal: err('invalid_package', { reason: 'layers.plugins is a list of { name, version }' }) as Err };
  }
  n.plugins = (plugins as { name: string; version: string }[]).map((p) => ({ name: p.name, version: p.version }));
  return { normalised: n };
}

// --- comparing ----------------------------------------------------------------------------------------------

export interface DiffItem {
  layer: 'settings' | 'forms' | 'fields' | 'views' | 'automations';
  path: string;
  change: 'add' | 'change' | 'pin';
  from: unknown;
  to: unknown;
  words: Text;
  moneyPath: boolean;
  humanOnly: boolean;
  askFirst: boolean;
  widensAgent: boolean;
  /**
   * K0 critic L4: a field change that drops select options records still hold RETIRES them (`define_field`, K0
   * fix-field-options): the records keep their value, no new value may pick it. Present only when there are any.
   */
  retiresOptions?: string[];
}

export interface PlannedCall {
  tool: 'settings_set' | 'forms_set' | 'define_field' | 'create_saved_view' | 'update_saved_view' | 'create_automation_rule' | 'update_automation_rule' | 'disable_automation_rule';
  args: Record<string, unknown>;
  path: string;
  route: Text;
}

export interface Plan {
  items: DiffItem[];
  refusals: Refusal[];
  retired: { path: string; successor: string | null }[];
  notApplied: { path: string; why: string }[];
  removed: { path: string }[];
  same: number;
  kept: number;
  calls: PlannedCall[];
  previewSha256: string;
  formatVersion: number;
  /** The view or the rule of this book that a `views` or `automations` item changes, by the item's place. Not in the answer. */
  targets: Map<DiffItem, string>;
}

/** A per-item call's idempotency key: derived from the path and the value, so one key keeps one meaning (N01). */
function callKey(path: string, value: unknown): string {
  return `cfg-${sha256Hex(`${path}=${canonicalJson(value)}`).slice(0, 24)}`;
}

function words(de: string, en: string): Text {
  return { 'de-CH': de, en };
}

function valueWords(def: SettingDef, v: unknown): Text {
  const labels = presentationOf(def.key, def.label).valueLabels;
  if (typeof v === 'string' && labels?.[v] !== undefined) return labels[v] as Text;
  if (typeof v === 'boolean') return v ? words('ein', 'on') : words('aus', 'off');
  return words(String(v === '' ? '(leer)' : v), String(v === '' ? '(empty)' : v));
}

const NOT_APPLIED_WHY: Record<string, Text> = {
  computer: words('gilt für einen anderen Computer', 'describes another computer'),
  book: words('gehört zur eigenen Buchhaltung', 'belongs to its own book'),
  plugin: words('Erweiterung nicht in dieser Version installiert', 'plugin not installed at this version'),
};

interface FieldRow {
  entity_kind: string;
  key: string;
  label_i18n: string;
  type: string;
  options: string | null;
  required: number;
  default_value: string | null;
  sort: number;
  archived: number;
  draft: number;
}

function specOfRow(r: FieldRow): FieldSpec {
  return {
    labelI18n: textNames(JSON.parse(r.label_i18n)),
    type: r.type,
    ...(r.options !== null ? { options: JSON.parse(r.options) as string[] } : {}),
    required: r.required === 1,
    ...(r.default_value !== null && JSON.parse(r.default_value) !== null ? { defaultValue: JSON.parse(r.default_value) as unknown } : {}),
    sort: r.sort,
  };
}

function fieldRows(ctx: WorkspaceContext): FieldRow[] {
  return ctx.store.db
    .prepare('SELECT entity_kind, key, label_i18n, type, options, required, default_value, sort, archived, draft FROM custom_field_def WHERE workspace_id = ? ORDER BY entity_kind, key')
    .all(ctx.workspaceId) as FieldRow[];
}

function installedPlugins(ctx: WorkspaceContext): { name: string; version: string }[] {
  return (
    ctx.store.db
      .prepare("SELECT name, version FROM plugin_manifests WHERE workspace_id = ? AND status = 'installed' ORDER BY name, version")
      .all(ctx.workspaceId) as { name: string; version: string }[]
  ).map((r) => ({ name: r.name, version: r.version }));
}

/** The workspace as a normalised package (what `config_export` writes, as maps). */
function workspaceAsNormalised(ctx: WorkspaceContext): { settings: Map<string, SettingValue>; forms: Map<string, FormLayout>; fields: Map<string, Map<string, FieldSpec>>; skipped: { path: string; why: string }[] } {
  const settings = new Map<string, SettingValue>();
  const skipped: { path: string; why: string }[] = [];
  const rows = ctx.store.db.prepare('SELECT key, value_json FROM workspace_setting WHERE workspace_id = ? ORDER BY key').all(ctx.workspaceId) as { key: string; value_json: string }[];
  for (const row of rows) {
    const def = settingDef(row.key);
    if (def === undefined) {
      // A value still stored under a retired name (U2: the row is kept, no build reads it). The file
      // cannot carry the value, so the export names it instead of leaving it out in silence. This holds
      // for every retired key, with or without a successor: today the only one has none, and a rename
      // (`renameSetting`, which no migration calls yet) would have moved the row before we get here.
      if (RETIRED_SETTINGS.some((r) => r.key === row.key)) skipped.push({ path: `settings.${row.key}`, why: 'retired' });
      continue;
    }
    if (def.portable !== undefined) continue;
    let v: unknown;
    try {
      v = JSON.parse(row.value_json);
    } catch {
      v = undefined;
    }
    if (!valueFitsSchema(def.schema, v)) {
      skipped.push({ path: `settings.${row.key}`, why: 'value_no_longer_fits' });
      continue;
    }
    if (settingRuleProblem(ctx, def.key, v) !== null) {
      skipped.push({ path: `settings.${row.key}`, why: 'rule' });
      continue;
    }
    settings.set(def.key, v);
  }
  const forms = new Map<string, FormLayout>();
  for (const def of FORM_DEFS) {
    const stored = admissibleStoredLayout(ctx, def);
    if (stored === null) continue;
    for (const s of stored.stale) skipped.push({ path: `forms.${def.entityKind}.${s}`, why: 'stale' });
    if (!isDefaultLayout(stored.layout)) forms.set(def.entityKind, stored.layout);
  }
  const fields = new Map<string, Map<string, FieldSpec>>();
  for (const r of fieldRows(ctx)) {
    if (r.archived === 1 || r.draft === 1) continue;
    const m = fields.get(r.entity_kind) ?? new Map<string, FieldSpec>();
    m.set(r.key, specOfRow(r));
    fields.set(r.entity_kind, m);
  }
  return { settings, forms, fields, skipped };
}

function layoutWords(def: ReturnType<typeof formDef> & object, from: FormLayout, to: FormLayout): Text {
  const label = (k: string, de: boolean) => {
    const g = def.groups.find((x) => x.key === k);
    if (g !== undefined) return de ? g.label['de-CH'] : g.label.en;
    for (const gg of def.groups) {
      const f = gg.fields.find((x) => x.key === k);
      if (f !== undefined) return de ? f.label['de-CH'] : f.label.en;
    }
    return k;
  };
  const de: string[] = [];
  const en: string[] = [];
  for (const k of to.hidden.filter((x) => !from.hidden.includes(x))) {
    de.push(`${label(k, true)} ausgeblendet`);
    en.push(`${label(k, false)} hidden`);
  }
  for (const k of from.hidden.filter((x) => !to.hidden.includes(x))) {
    de.push(`${label(k, true)} eingeblendet`);
    en.push(`${label(k, false)} shown`);
  }
  for (const k of to.required.filter((x) => !from.required.includes(x))) {
    de.push(`${label(k, true)} Pflicht`);
    en.push(`${label(k, false)} required`);
  }
  for (const k of from.required.filter((x) => !to.required.includes(x))) {
    de.push(`${label(k, true)} freiwillig`);
    en.push(`${label(k, false)} optional`);
  }
  for (const [k, v] of Object.entries(to.prefill)) {
    if (from.prefill[k] !== v) {
      de.push(`${label(k, true)} vorbelegt mit ${v}`);
      en.push(`${label(k, false)} prefilled with ${v}`);
    }
  }
  for (const k of Object.keys(from.prefill).filter((x) => !(x in to.prefill))) {
    de.push(`${label(k, true)} ohne Vorbelegung`);
    en.push(`${label(k, false)} not prefilled`);
  }
  for (const k of (to.shown ?? []).filter((x) => !(from.shown ?? []).includes(x))) {
    de.push(`${label(k, true)} eingeblendet`);
    en.push(`${label(k, false)} shown`);
  }
  for (const k of (from.shown ?? []).filter((x) => !(to.shown ?? []).includes(x))) {
    de.push(`${label(k, true)} ausgeblendet`);
    en.push(`${label(k, false)} hidden`);
  }
  if (canonicalJson(from.order) !== canonicalJson(to.order)) {
    de.push('Reihenfolge der Gruppen geändert');
    en.push('group order changed');
  }
  return { 'de-CH': `${def.label['de-CH']}: ${de.join(', ')}`, en: `${def.label.en}: ${en.join(', ')}` };
}

/**
 * THE PLAN (spec §4.6): what applying `n` to this workspace would change, what it refuses, and the per-item
 * calls an agent makes instead. PURE: reads only. `base` compares against a second package instead of the
 * workspace (information: no refusal is computed, `removed` lists what only the base names).
 */
export function planPackage(ctx: WorkspaceContext, n: Normalised, base: Normalised | null = null): Plan {
  const governed = isGovernedSeat(ctx.store, ctx.actor) || ctx.actor === 'system';
  const items: DiffItem[] = [];
  const refusals: Refusal[] = [...n.refusals];
  const calls: PlannedCall[] = [];
  const notApplied = [...n.notApplied];
  let same = 0;
  const ws = base === null ? workspaceAsNormalised(ctx) : null;
  const fromSettings = base?.settings ?? ws?.settings ?? new Map<string, SettingValue>();
  const fromForms = base?.forms ?? ws?.forms ?? new Map<string, FormLayout>();
  const fromFields = base?.fields ?? ws?.fields ?? new Map<string, Map<string, FieldSpec>>();
  const capable = (cap: Parameters<WorkspaceContext['capabilities']['assert']>[0]) => governed || base !== null || ctx.capabilities.assert(cap).ok;

  // settings
  for (const key of [...n.settings.keys()].sort()) {
    const def = settingDef(key) as SettingDef;
    const to = n.settings.get(key) as SettingValue;
    const path = `settings.${key}`;
    let change: DiffItem['change'];
    let from: unknown;
    if (base === null) {
      const inForce = settingInForce(ctx, key);
      if (inForce.overridden) {
        if (inForce.value === to) {
          same += 1;
          continue;
        }
        change = 'change';
      } else {
        change = to === def.default ? 'pin' : 'add';
      }
      from = inForce.value;
    } else {
      if (fromSettings.has(key)) {
        if (fromSettings.get(key) === to) {
          same += 1;
          continue;
        }
        change = 'change';
        from = fromSettings.get(key);
      } else {
        change = to === def.default ? 'pin' : 'add';
        from = def.default;
      }
    }
    if (base === null) {
      if (!valueFitsSchema(def.schema, to)) refusals.push({ path, code: 'invalid_setting_value', detail: { key, value: to } });
      else {
        const rule = settingRuleProblem(ctx, key, to);
        if (rule !== null) refusals.push({ path, code: rule.error, detail: { key } });
      }
      if (!capable(def.owningCapability)) refusals.push({ path, code: 'permission_denied', detail: { capability: def.owningCapability } });
    }
    const shown = presentationOf(def.key, def.label);
    const fw = valueWords(def, from);
    const tw = valueWords(def, to);
    items.push({
      layer: 'settings',
      path,
      change,
      from,
      to,
      words:
        change === 'pin'
          ? { 'de-CH': `${shown.label['de-CH']}: bleibt fest bei ${tw['de-CH']}`, en: `${shown.label.en}: stays at ${tw.en}` }
          : { 'de-CH': `${shown.label['de-CH']}: von ${fw['de-CH']} auf ${tw['de-CH']}`, en: `${shown.label.en}: from ${fw.en} to ${tw.en}` },
      moneyPath: isMoneyPathSetting(def),
      humanOnly: def.humanOnly === true,
      askFirst: def.askFirst === true,
      widensAgent: shown.widensAgent === true,
    });
    const route: Text =
      def.askFirst === true || isPersonOnlyQuestionKey(def.key)
        ? words('eine Person beantwortet diese Frage', 'a person answers this question')
        : def.humanOnly === true
          ? words('Vorschlag, den eine Person freigibt', 'a Vorschlag a person approves')
          : isMoneyPathSetting(def)
            ? words(`nach deiner Stufe für ${def.dialCapability}`, `by your ${def.dialCapability} dial`)
            : words('nach deiner Stufe für Anpassungen', 'by your customize dial');
    calls.push({
      tool: 'settings_set',
      path,
      args: { key, value: to, idempotencyKey: callKey(path, to) },
      route: change === 'pin' ? { 'de-CH': `${route['de-CH']}; ohne gespeicherten Wert ändert das nichts`, en: `${route.en}; with no stored value this changes nothing` } : route,
    });
  }

  // forms
  for (const kind of [...n.forms.keys()].sort()) {
    const def = formDef(kind);
    if (def === undefined) continue;
    const to = n.forms.get(kind) as FormLayout;
    const from = fromForms.get(kind) ?? { ...EMPTY_LAYOUT };
    if (layoutJson(from) === layoutJson(to)) {
      same += 1;
      continue;
    }
    const path = `forms.${kind}`;
    if (base === null && !capable('manage_settings')) refusals.push({ path, code: 'permission_denied', detail: { capability: 'manage_settings' } });
    items.push({
      layer: 'forms',
      path,
      change: fromForms.has(kind) ? 'change' : 'add',
      from: fromForms.has(kind) ? from : null,
      to,
      words: layoutWords(def, from, to),
      moneyPath: false,
      humanOnly: false,
      askFirst: false,
      widensAgent: false,
    });
    calls.push({ tool: 'forms_set', path, args: { entityKind: kind, layout: to, idempotencyKey: callKey(path, to) }, route: words('nach deiner Stufe für Anpassungen', 'by your customize dial') });
  }

  // fields
  const rows = base === null ? fieldRows(ctx) : [];
  const liveCount = new Map<string, number>();
  for (const r of rows) if (r.archived === 0) liveCount.set(r.entity_kind, (liveCount.get(r.entity_kind) ?? 0) + 1);
  for (const kind of [...n.fields.keys()].sort()) {
    const specs = n.fields.get(kind) as Map<string, FieldSpec>;
    let adds = 0;
    for (const key of [...specs.keys()].sort()) {
      const spec = specs.get(key) as FieldSpec;
      const path = `fields.${kind}.${key}`;
      const existingRow = rows.find((r) => r.entity_kind === kind && r.key === key);
      let retiresOptions: string[] = [];
      const fromSpec = base !== null ? fromFields.get(kind)?.get(key) : existingRow !== undefined && existingRow.archived === 0 && existingRow.draft === 0 ? specOfRow(existingRow) : undefined;
      if (fromSpec !== undefined && canonicalJson(fromSpec) === canonicalJson(spec)) {
        same += 1;
        continue;
      }
      if (base === null) {
        if (existingRow?.archived === 1) refusals.push({ path, code: 'field_archived', detail: { entityKind: kind, key } });
        else if (existingRow?.draft === 1) refusals.push({ path, code: 'field_draft', detail: { entityKind: kind, key } });
        else {
          const screened = defineField(ctx, { entityKind: kind, key, ...spec } as Parameters<typeof defineField>[1], 'screen');
          if (!screened.ok) refusals.push({ path, code: screened.error, detail: { entityKind: kind, key } });
          else if (Array.isArray(screened.retiresOptions)) retiresOptions = screened.retiresOptions as string[];
        }
        if (!capable('manage_custom_fields')) refusals.push({ path, code: 'permission_denied', detail: { capability: 'manage_custom_fields' } });
        if (existingRow === undefined) adds += 1;
      }
      const label = spec.labelI18n['de-CH'] ?? key;
      const labelEn = spec.labelI18n.en ?? key;
      items.push({
        layer: 'fields',
        path,
        change: fromSpec === undefined ? 'add' : 'change',
        from: fromSpec ?? null,
        to: spec,
        words:
          fromSpec === undefined
            ? words(`Neues Feld ${label} (${spec.type})`, `New field ${labelEn} (${spec.type})`)
            : retiresOptions.length > 0
              ? words(
                  `Feld ${label} geändert; stillgelegt, weil sie noch verwendet werden: ${retiresOptions.join(', ')}`,
                  `Field ${labelEn} changed; retired because they are still used: ${retiresOptions.join(', ')}`,
                )
              : words(`Feld ${label} geändert`, `Field ${labelEn} changed`),
        moneyPath: false,
        humanOnly: false,
        askFirst: false,
        widensAgent: false,
        ...(retiresOptions.length > 0 ? { retiresOptions } : {}),
      });
      calls.push({
        tool: 'define_field',
        path,
        args: { entityKind: kind, key, ...spec, idempotencyKey: callKey(path, spec) },
        route: words('nach deiner Stufe für Anpassungen; ein neues Feld ist ein Entwurf, bis eine Person es freigibt', 'by your customize dial; a new field is a draft until a person confirms it'),
      });
    }
    if (base === null && (liveCount.get(kind) ?? 0) + adds > MAX_FIELDS_PER_KIND) {
      refusals.push({ path: `fields.${kind}`, code: 'too_many_fields', detail: { entityKind: kind, max: MAX_FIELDS_PER_KIND } });
    }
  }

  const targets = new Map<DiffItem, string>();
  const quiet = { moneyPath: false, humanOnly: false, askFirst: false, widensAgent: false } as const;
  const whyNot = (path: string, res: Result | undefined): void => {
    if (res !== undefined && !res.ok) refusals.push({ path, code: res.error });
  };

  // views: one of the same name on the same table is changed, shared and personal apart
  const myViews = base === null ? heldViews(ctx) : base.views.map((spec) => ({ id: '', spec }));
  for (const to of n.views) {
    const path = viewPath(to);
    const there = myViews.find((v) => viewPath(v.spec) === path);
    if (there !== undefined && canonicalJson(there.spec) === canonicalJson(to)) {
      same += 1;
      continue;
    }
    if (base === null) {
      // The kind decides who may read a view, and so who may make one (`create_saved_view`). Without that right the
      // name is not asked: `view_name_taken` would confirm a view the caller may not see.
      const right = readCapabilityForKind(to.entityKind);
      const wrong = viewProblem(to);
      whyNot(path, wrong ?? (there === undefined && ctx.capabilities.assert(right).ok ? viewNameProblem(ctx, viewInput(to)) : undefined));
      if (wrong === undefined && n.views.slice(0, n.views.indexOf(to)).some((v) => viewsClash(v, to))) refusals.push({ path, code: 'view_name_taken' });
      if (!capable(right)) refusals.push({ path, code: 'permission_denied', detail: { capability: right } });
      if (to.personal !== true && !capable('manage_saved_views')) refusals.push({ path, code: 'permission_denied', detail: { capability: 'manage_saved_views' } });
    }
    const item: DiffItem = {
      layer: 'views',
      path,
      change: there === undefined ? 'add' : 'change',
      from: there?.spec ?? null,
      to,
      words: there === undefined ? words(`Neue Ansicht «${to.name}»`, `New view “${to.name}”`) : words(`Ansicht «${to.name}» geändert`, `View “${to.name}” changed`),
      ...quiet,
    };
    items.push(item);
    if (there !== undefined) targets.set(item, there.id);
    const args = there === undefined ? { ...viewInput(to) } : { viewId: there.id, patch: viewPatch(to) };
    calls.push({ tool: there === undefined ? 'create_saved_view' : 'update_saved_view', path, args: { ...args, idempotencyKey: callKey(path, to) }, route: words('nach deiner Stufe für Anpassungen', 'by your customize dial') });
  }

  // automation rules: what does the same is there already, one of the same name is changed; every one ends up switched off.
  // Only what this person may read is compared: a preview must not tell anybody what a rule sends by saying «same».
  // The rules TILL ships are compared too: the company holds them, a package cannot change them.
  const shipped = base === null ? heldRules(ctx, true).held : [];
  const myRules = base === null ? heldRules(ctx).held : base.automations.map((spec) => ({ id: '', enabled: false, spec }));
  for (const to of n.automations) {
    const path = rulePath(to);
    if ([...myRules, ...shipped].some((r) => ruleMeaning(r.spec) === ruleMeaning(to))) {
      same += 1;
      continue;
    }
    const named = myRules.filter((r) => r.spec.name === to.name);
    const there = named.length === 1 && n.automations.filter((r) => r.name === to.name).length === 1 ? named[0] : undefined;
    if (base === null) {
      whyNot(path, ruleProblem(ctx, to));
      if (!capable('manage_automations')) refusals.push({ path, code: 'permission_denied', detail: { capability: 'manage_automations' } });
    }
    const item: DiffItem = {
      layer: 'automations',
      path,
      change: there === undefined ? 'add' : 'change',
      from: there?.spec ?? null,
      to,
      words:
        there === undefined
          ? words(`Neue Regel «${to.name}», ausgeschaltet`, `New rule “${to.name}”, switched off`)
          : words(`Regel «${to.name}» geändert${there.enabled ? ' und ausgeschaltet' : ''}`, `Rule “${to.name}” changed${there.enabled ? ' and switched off' : ''}`),
      ...quiet,
    };
    items.push(item);
    const route = words('nach deiner Stufe; die Regel bleibt ausgeschaltet, bis eine Person sie einschaltet', 'by your dial; the rule stays off until a person switches it on');
    if (there === undefined) calls.push({ tool: 'create_automation_rule', path, args: { ...ruleInput(to), idempotencyKey: callKey(path, to) }, route });
    else {
      targets.set(item, there.id);
      if (there.enabled) calls.push({ tool: 'disable_automation_rule', path, args: { ruleId: there.id }, route });
      calls.push({ tool: 'update_automation_rule', path, args: { ruleId: there.id, patch: rulePatch(to), idempotencyKey: callKey(path, to) }, route });
    }
  }

  // plugins: information
  const installed = base === null ? installedPlugins(ctx) : [];
  if (base === null) {
    for (const p of n.plugins) {
      if (!installed.some((i) => i.name === p.name && i.version === p.version)) notApplied.push({ path: `plugins.${p.name}@${p.version}`, why: 'plugin' });
    }
  }

  // kept / removed
  let kept = 0;
  const removed: { path: string }[] = [];
  for (const k of fromSettings.keys()) if (!n.settings.has(k)) (base === null ? (kept += 1) : removed.push({ path: `settings.${k}` }));
  for (const k of fromForms.keys()) if (!n.forms.has(k)) (base === null ? (kept += 1) : removed.push({ path: `forms.${k}` }));
  for (const [kind, m] of fromFields) for (const k of m.keys()) if (!n.fields.get(kind)?.has(k)) (base === null ? (kept += 1) : removed.push({ path: `fields.${kind}.${k}` }));

  if (base !== null) {
    for (const v of base.views) if (!n.views.some((x) => viewPath(x) === viewPath(v))) removed.push({ path: viewPath(v) });
    for (const r of base.automations) if (!n.automations.some((x) => ruleMeaning(x) === ruleMeaning(r) || x.name === r.name)) removed.push({ path: rulePath(r) });
  }

  const previewSha256 = sha256Hex(canonicalJson({ items, refusals, retired: n.retired, notApplied }));
  return { items, refusals, retired: n.retired, notApplied, removed, same, kept, calls, previewSha256, formatVersion: n.formatVersion, targets };
}

// --- the verbs -------------------------------------------------------------------------------------------

export type ConfigDiffOk = Omit<Plan, 'calls' | 'targets'> & { calls: PlannedCall[]; notAppliedWords: Record<string, Text> };

export function configDiff(ctx: WorkspaceContext, input: { package?: unknown; base?: unknown }): Result<ConfigDiffOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const read = normalisePackage(input.package);
  if ('refusal' in read) return read.refusal;
  let base: Normalised | null = null;
  if (input.base !== undefined && input.base !== null) {
    const b = normalisePackage(input.base);
    if ('refusal' in b) return err(b.refusal.error, { ...b.refusal, field: 'base' });
    base = b.normalised;
  }
  const { targets: _targets, ...plan } = planPackage(ctx, read.normalised, base);
  return ok<ConfigDiffOk>({ ...plan, notAppliedWords: NOT_APPLIED_WHY });
}

export type ConfigExportOk = { package: ConfigPackage; packageSha256: string; skipped: { path: string; why: string }[] };

/** The layers' canonical digest (what names a package: `source` and `meta` take no part). */
export function layersSha256(pkg: { layers: unknown }): string {
  return sha256Hex(canonicalJson(pkg.layers));
}

/** The digest of a package as sent, or null when it carries no layers to digest (never the stored one). */
function incomingLayersSha256(pkg: unknown): string | null {
  if (!isObject(pkg) || !('layers' in pkg) || pkg.layers === undefined) return null;
  try {
    return layersSha256(pkg as { layers: unknown });
  } catch {
    return null;
  }
}

export function configExport(ctx: WorkspaceContext, input: { meta?: unknown; ownViews?: unknown } = {}): Result<ConfigExportOk> {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const ws = workspaceAsNormalised(ctx);
  const looks = exportLooks(ctx, input.ownViews === true);
  const fields: Record<string, Record<string, FieldSpec>> = {};
  for (const [kind, m] of ws.fields) fields[kind] = Object.fromEntries(m);
  const pkg: ConfigPackage = {
    format: PACKAGE_FORMAT,
    formatVersion: looks.views.length + looks.automations.length > 0 ? CURRENT_FORMAT_VERSION : 1,
    source: { tillVersion: TILL_PACKAGE_VERSION, commit: process.env.TILL_COMMIT ?? null },
    ...(isObject(input.meta) ? { meta: input.meta as NonNullable<ConfigPackage["meta"]> } : {}),
    layers: {
      settings: Object.fromEntries(ws.settings),
      forms: Object.fromEntries(ws.forms),
      fields,
      ...(looks.views.length > 0 ? { views: looks.views } : {}),
      ...(looks.automations.length > 0 ? { automations: looks.automations } : {}),
      plugins: installedPlugins(ctx),
    },
  };
  const canonical = canonicalize(pkg) as ConfigPackage;
  return ok<ConfigExportOk>({ package: canonical, packageSha256: layersSha256(canonical), skipped: [...ws.skipped, ...looks.skipped] });
}

export type ConfigApplyOk = {
  packageSha256: string;
  applied: number;
  changes: { layer: string; path: string; change: string }[];
  same: number;
  kept: number;
  retired: Plan['retired'];
  notApplied: Plan['notApplied'];
  /** G24 K1: the configuration ledger's change set holding every row of this apply (null when nothing changed). */
  changeSet: string | null;
};

class Refused {
  constructor(readonly result: Err) {}
}

/**
 * Apply a whole package: PERSON ONLY (principle 1). Preview first: `expectPreviewSha256` must be the digest of
 * the preview computed again inside this call's transaction. All or nothing, idempotent on rows.
 */
export function configApply(ctx: WorkspaceContext, input: { package?: unknown; expectPreviewSha256?: unknown; idempotencyKey?: unknown; reason?: unknown }): Result<ConfigApplyOk> {
  if (isGovernedSeat(ctx.store, ctx.actor) || ctx.actor === 'system') {
    return err('human_only', {
      reason: 'person_only',
      message: 'only a person applies a whole package (Einstellungen > Konfiguration); an agent makes the calls config_diff lists, each governed as by hand',
    });
  }
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) return err('invalid_input', { field: 'idempotencyKey' });
  if (typeof input.expectPreviewSha256 !== 'string' || input.expectPreviewSha256.length === 0) {
    return err('invalid_input', { field: 'expectPreviewSha256', reason: 'apply the digest of the preview (config_diff previewSha256)' });
  }
  if (input.reason !== undefined && input.reason !== null && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason' });
  const capable = ctx.capabilities.assert('manage_settings');
  if (!capable.ok) return capable;
  const key = input.idempotencyKey;
  // A replay answers the stored result first, before a later build re-reads the package (spec §4.6 step 2).
  // The key names ONE package (K0 fix-apply-key): the identical package replays, another one under the spent
  // key is refused and applies nothing (the registry's N01 record misses keys spent before it existed).
  const replayed = ctx.store.recallIdempotent<Result<ConfigApplyOk>>(ctx.workspaceId, key, 'config_apply');
  if (replayed !== undefined) {
    if (replayed.ok && incomingLayersSha256(input.package) !== replayed.packageSha256) {
      return idempotencyKeyConflict(key, 'config_apply', ['package'], { packageSha256: replayed.packageSha256 });
    }
    return replayed;
  }
  const read = normalisePackage(input.package);
  if ('refusal' in read) return read.refusal;
  const packageSha256 = layersSha256(input.package as { layers: unknown });
  const why = `package ${packageSha256.slice(0, 12)}${typeof input.reason === 'string' && input.reason.trim() !== '' ? `: ${input.reason.trim()}` : ''}`;
  const expect = input.expectPreviewSha256;
  try {
    return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'config_apply', () => {
      // Recomputed INSIDE the transaction: a workspace that moved since the preview is never applied blind.
      const plan = planPackage(ctx, read.normalised);
      if (plan.previewSha256 !== expect) throw new Refused(err('preview_stale', { previewSha256: plan.previewSha256 }) as Err);
      if (plan.refusals.length > 0) throw new Refused(err('package_refused', { refusals: plan.refusals }) as Err);
      const how: ChangeProvenance = { seat: 'person', via: 'direct', approvedBy: null, draftedActionId: null, capability: 'config_apply' };
      // G24 K1 (US-G24.3): every row this apply writes lands in ONE change set of source `package`.
      const metaId = typeof read.normalised.meta?.id === 'string' ? read.normalised.meta.id : null;
      const { changeSet } = withConfigChangeSet(ctx, { source: 'package', sourceRef: packageSha256, packageName: metaId, reason: why }, () =>
        ctx.store.innerWrite('config_apply', () => {
          for (const item of plan.items) {
            if (item.layer === 'settings') {
              const def = settingDef(item.path.slice('settings.'.length)) as SettingDef;
              writeSettingFromPackage(ctx, def, item.to as SettingValue, item.change === 'pin' ? 'pin' : 'set', how, why);
            } else if (item.layer === 'forms') {
              const def = formDef(item.path.slice('forms.'.length));
              if (def !== undefined) writeFormLayoutFromPackage(ctx, def, item.to as FormLayout, why);
            } else if (item.layer === 'views' || item.layer === 'automations') {
              const id = plan.targets.get(item) ?? null;
              const res = item.layer === 'views' ? writeView(ctx, item.to as ViewSpec, id) : writeRule(ctx, item.to as RuleSpec, id);
              if (!res.ok) throw new Refused(err('package_refused', { refusals: [{ path: item.path, code: res.error }] }) as Err);
            } else {
              const [, kind, fieldKey] = item.path.split('.');
              const res = defineField(ctx, { entityKind: kind as string, key: fieldKey as string, ...(item.to as FieldSpec) } as Parameters<typeof defineField>[1]);
              if (!res.ok) throw new Refused(err('package_refused', { refusals: [{ path: item.path, code: res.error }] }) as Err);
            }
          }
        }),
      );
      if (plan.items.length > 0) {
        const now = ctx.clock.now();
        ctx.store.db
          .prepare(
            `INSERT INTO config_apply_log (id, workspace_id, package_sha256, preview_sha256, meta_id, applied, counts_json, reason, actor, at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            ctx.ids.next('cal'),
            ctx.workspaceId,
            packageSha256,
            plan.previewSha256,
            typeof read.normalised.meta?.id === 'string' ? read.normalised.meta.id : null,
            plan.items.length,
            canonicalJson({ same: plan.same, kept: plan.kept, retired: plan.retired.length, notApplied: plan.notApplied.length }),
            why,
            ctx.actor,
            now,
          );
        ctx.audit.record({ entityKind: 'workspace_setting', entityId: `config_package:${packageSha256.slice(0, 12)}`, action: 'update', actor: ctx.actor, at: now });
      }
      return ok<ConfigApplyOk>({
        packageSha256,
        applied: plan.items.length,
        changes: plan.items.map((i) => ({ layer: i.layer, path: i.path, change: i.change })),
        same: plan.same,
        kept: plan.kept,
        retired: plan.retired,
        notApplied: plan.notApplied,
        changeSet,
      });
    });
  } catch (e) {
    if (e instanceof Refused) return e.result;
    throw e;
  }
}

/** Every portable registry key (the corpus guard's population). */
export function portableSettingKeys(): string[] {
  return SETTINGS.filter((s) => s.portable === undefined).map((s) => s.key);
}
