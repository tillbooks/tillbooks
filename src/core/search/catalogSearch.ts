/**
 * R8 of the MCP-first audit, with the agent half of R6: `get_api_catalog { query }` searches verbs, workspace
 * settings and person preferences with THE ONE MATCHER (`./matcher.ts`) the Studio's settings field, Cmd K and
 * /search use, over THE SAME INDEX (`./settingsIndex.ts`), so an agent finds a setting by the words a person types.
 * Proof 5c of the audit ("details sit" found nothing) is the case this closes: the words are the label of the
 * person preference `bank.detail_position`.
 *
 * WHERE THE WORDS COME FROM. The engine owns every one of them: the settings registry (`../settings/registry.ts`),
 * the presentation (`../settings/presentation.ts`), the areas (`../settings/areas.ts`) and the preference
 * registry (`../customization/prefDefs`). This module walks them the way `settings_list` and `prefs_list` answer
 * a workspace that changed nothing; a value in force never feeds a match (the matcher reads no `current`), so
 * the index needs no workspace and the verb stays pre-workspace.
 *
 * BOTH LOCALES. The index is built once per locale (label, the other locale's label, descriptions, keywords and
 * value labels in both) and an entry keeps the better of its two scores.
 *
 * D172: the matching is a per-call choice. `match: 'ranked'` (default) is the one matcher; `'all_words'` keeps
 * the rule `get_api_catalog` had before (every query word a substring of the text, case-insensitive, `_` as a
 * space), over the same fields. `typos` carries `search.typo_tolerance` (`one` default | `off`) per call, since
 * the verb has no workspace to read a person's preference from. `synonyms` (F11 of the AEO audit, `on` default | `off`)
 * is the same kind of per-call choice: the words of the trade in de-CH, fr-CH and it-CH ("QR-Rechnung", "relevé bancaire") also find the verbs named in English (`./catalogSynonyms.ts`). It
 * widens the TOOL ranking only (settings and preferences carry both locales' words already) and leaves the
 * `all_words` rule as it was.
 */

import { SETTINGS } from '../settings/registry.js';
import { presentationOf } from '../settings/presentation.js';
import { SETTINGS_AREA_DEFS } from '../settings/areas.js';
import { PREF_DEFS } from '../customization/prefDefs/index.js';
import { searchSettings, type SettingsIndexEntry } from './matcher.js';
import { DEFAULT_CATALOG_SYNONYMS } from './catalogSynonyms.js';
import {
  MINE_LABEL,
  buildPrefsIndex,
  buildSettingsIndex,
  type Locale,
  type Localised,
  type PrefIndexSource,
  type SettingEntryView,
  type SettingsCatalog,
} from './settingsIndex.js';

/** D172: how `get_api_catalog` matches a query (a per-call choice, `ranked` default). */
export const CATALOG_MATCH_MODES = ['ranked', 'all_words'] as const;
export type CatalogMatchMode = (typeof CATALOG_MATCH_MODES)[number];

/** `search.typo_tolerance`'s values, as the per-call `typos` of `get_api_catalog`. */
export const CATALOG_TYPO_MODES = ['one', 'off'] as const;
export type CatalogTypoMode = (typeof CATALOG_TYPO_MODES)[number];

/** The per-call `synonyms` of `get_api_catalog` (F11, `./catalogSynonyms.ts`). */
export const CATALOG_SYNONYM_MODES = ['on', 'off'] as const;
export type CatalogSynonymMode = (typeof CATALOG_SYNONYM_MODES)[number];

/** D172: the default of `synonyms` when a call names none. */
export const CATALOG_SYNONYM_DEFAULT: CatalogSynonymMode = 'on';

export interface CatalogSearchOptions {
  match: CatalogMatchMode;
  typos: CatalogTypoMode;
  /** F11: widen the de-CH, fr-CH and it-CH words of the trade to the verbs' English words (tools only, ranked only). Absent: off. */
  synonyms?: CatalogSynonymMode;
}

const LOCALES: readonly Locale[] = ['de-CH', 'en'];

function copy(text: { readonly en: string; readonly 'de-CH': string }): Localised {
  return { en: text.en, 'de-CH': text['de-CH'] };
}

function words(list: { readonly en: readonly string[]; readonly 'de-CH': readonly string[] }): { en: string[]; 'de-CH': string[] } {
  return { en: [...list.en], 'de-CH': [...list['de-CH']] };
}

/** The `settings_list` answer of a workspace that changed nothing, built from the registries. */
export function registrySettingsCatalog(): SettingsCatalog {
  const settings: SettingEntryView[] = SETTINGS.map((def) => {
    const shown = presentationOf(def.key, def.label);
    const valueLabels = shown.valueLabels === undefined ? undefined : Object.fromEntries(Object.entries(shown.valueLabels).map(([k, v]) => [k, copy(v)]));
    return {
      key: def.key,
      value: def.default,
      default: def.default,
      overridden: false,
      schema: def.schema.type === 'enum' ? { type: 'enum', values: [...def.schema.values] } : { ...def.schema },
      owningCapability: def.owningCapability,
      dialCapability: def.dialCapability,
      label: copy(def.label),
      description: copy(def.description),
      humanOnly: def.humanOnly === true,
      askFirst: def.askFirst === true,
      answered: def.askFirst !== true,
      updatedAt: null,
      updatedBy: null,
      section: shown.area,
      presentation: {
        subgroup: copy(shown.subgroup),
        label: copy(shown.label),
        ...(valueLabels === undefined ? {} : { valueLabels }),
        keywords: words(shown.keywords),
      },
    };
  });
  const areas = SETTINGS_AREA_DEFS.map((a) => ({
    id: a.id,
    label: copy(a.label),
    icon: a.icon,
    keywords: words(a.keywords),
    pages: a.pages.map((p) => ({ id: p.id, route: p.route, label: copy(p.label), keywords: words(p.keywords) })),
    agentMayChange: false,
  }));
  return { settings, unanswered: settings.filter((s) => !s.answered).map((s) => s.key), areas };
}

/** The `prefs_list` answer of a person who changed nothing, as the index reads it. */
export function registryPrefSources(): PrefIndexSource[] {
  return PREF_DEFS.map((d) => ({
    key: d.key,
    value: d.default,
    schema: { type: d.schema.type },
    label: copy(d.label),
    description: copy(d.description),
    area: { id: d.area.id, label: copy(d.area.label) },
    valueLabels: d.valueLabels === undefined ? null : Object.fromEntries(Object.entries(d.valueLabels).map(([k, v]) => [k, copy(v as Localised)])),
  }));
}

/** The settings and preferences index of one locale, exactly as the Studio builds it (pages included). */
export function registrySettingsIndex(locale: Locale): SettingsIndexEntry[] {
  return [...buildSettingsIndex(registrySettingsCatalog(), locale), ...buildPrefsIndex(registryPrefSources(), locale, MINE_LABEL)];
}

/** The registries are fixed for the life of the process, so each locale's index is built once. */
const INDEX_CACHE = new Map<Locale, readonly SettingsIndexEntry[]>();

function cachedIndex(locale: Locale): readonly SettingsIndexEntry[] {
  let index = INDEX_CACHE.get(locale);
  if (index === undefined) {
    index = registrySettingsIndex(locale);
    INDEX_CACHE.set(locale, index);
  }
  return index;
}

/** One setting or preference `get_api_catalog { query }` found. */
export interface SettingCatalogHit {
  kind: 'setting' | 'pref';
  key: string;
  label: Localised;
  /** The verb that changes it: `settings_set` (a person-only Vorschlag when `humanOnly`) or `prefs_set`. */
  verb: 'settings_set' | 'prefs_set';
  humanOnly?: true;
  score: number;
}

/** One tool `get_api_catalog { query }` found. */
export interface ToolCatalogHit {
  kind: 'tool';
  name: string;
  score: number;
}

export type CatalogHit = ToolCatalogHit | SettingCatalogHit;

/** The rule `get_api_catalog` had before R8: every query word is a substring of the text (`_` as a space). */
function allWords(query: string, texts: readonly string[]): boolean {
  const qs = query.toLowerCase().replace(/_/g, ' ').split(/\s+/).filter((w) => w.length > 0);
  if (qs.length === 0) return false;
  const text = texts.join(' ').toLowerCase().replace(/_/g, ' ');
  return qs.every((w) => text.includes(w));
}

/** A tool as an index entry: its name with `_` as a space is the label, its summary the description. */
function toolEntry(row: { name: string; summary: string }): SettingsIndexEntry {
  return {
    kind: 'setting',
    id: row.name,
    area: '',
    areaLabel: '',
    subgroup: '',
    label: row.name.replace(/_/g, ' '),
    current: '',
    valueLabels: [],
    keywords: [],
    areaKeywords: [],
    otherLabel: '',
    descriptions: [row.summary],
    keyWords: row.name.split('_').filter((w) => w.length > 0),
    route: '',
  };
}

/** Each tool's entry, kept by name while its summary is the same: the matcher keeps the words of an entry it knows. */
const TOOL_ENTRIES = new Map<string, SettingsIndexEntry>();

function keptToolEntry(row: { name: string; summary: string }): SettingsIndexEntry {
  const kept = TOOL_ENTRIES.get(row.name);
  if (kept !== undefined && kept.descriptions[0] === row.summary) return kept;
  const made = toolEntry(row);
  TOOL_ENTRIES.set(row.name, made);
  return made;
}

/** The tools that match `query`, best first, each with its score (the catalog order breaks ties). */
export function rankTools<T extends { name: string; summary: string }>(rows: readonly T[], query: string, options: CatalogSearchOptions): { row: T; score: number }[] {
  if (options.match === 'all_words') {
    return rows.filter((row) => allWords(query, [row.name, row.summary])).map((row) => ({ row, score: 1 }));
  }
  const rowOf = new Map(rows.map((row) => [keptToolEntry(row), row]));
  const order = new Map(rows.map((row, i) => [row, i]));
  const synonyms = options.synonyms === 'on' ? { synonyms: DEFAULT_CATALOG_SYNONYMS } : {};
  return searchSettings([...rowOf.keys()], query, { typos: options.typos === 'one', ...synonyms })
    .map((h) => ({ row: rowOf.get(h.entry) as T, score: h.score + h.bonus }))
    .sort((a, b) => b.score - a.score || (order.get(a.row) ?? 0) - (order.get(b.row) ?? 0));
}

type SettingSource = { kind: 'setting' | 'pref'; key: string; label: Localised; humanOnly: boolean; texts: string[] };

function settingSources(): SettingSource[] {
  const catalog = registrySettingsCatalog();
  const out: SettingSource[] = catalog.settings.map((s) => ({
    kind: 'setting',
    key: s.key,
    label: s.presentation.label,
    humanOnly: s.humanOnly,
    texts: [
      s.key.replace(/\./g, ' '),
      s.presentation.label.en,
      s.presentation.label['de-CH'],
      s.description.en,
      s.description['de-CH'],
      ...s.presentation.keywords.en,
      ...s.presentation.keywords['de-CH'],
      ...Object.values(s.presentation.valueLabels ?? {}).flatMap((v) => [v.en, v['de-CH']]),
    ],
  }));
  for (const p of registryPrefSources()) {
    out.push({
      kind: 'pref',
      key: p.key,
      label: p.label,
      humanOnly: false,
      texts: [p.key.replace(/\./g, ' '), p.label.en, p.label['de-CH'], p.description.en, p.description['de-CH'], ...Object.values(p.valueLabels ?? {}).flatMap((v) => [v.en, v['de-CH']])],
    });
  }
  return out;
}

function hitOf(s: { kind: 'setting' | 'pref'; key: string; label: Localised; humanOnly: boolean }, score: number): SettingCatalogHit {
  return {
    kind: s.kind,
    key: s.key,
    label: s.label,
    verb: s.kind === 'pref' ? 'prefs_set' : 'settings_set',
    ...(s.humanOnly ? { humanOnly: true as const } : {}),
    score,
  };
}

/**
 * The workspace settings and person preferences that match `query`, best first. Ranked: the one matcher over the
 * Studio's index in both locales, each entry at the better of its two scores (pages are Studio routes, not
 * settings, and are left out). `all_words`: the pre-R8 substring rule over the same words.
 */
export function searchSettingsCatalog(query: string, options: CatalogSearchOptions): SettingCatalogHit[] {
  if (options.match === 'all_words') {
    return settingSources()
      .filter((s) => allWords(query, s.texts))
      .map((s) => hitOf(s, 1));
  }
  const humanOnly = new Set(SETTINGS.filter((d) => d.humanOnly === true).map((d) => d.key));
  const best = new Map<string, { hit: SettingCatalogHit; order: number }>();
  let order = 0;
  for (const locale of LOCALES) {
    for (const h of searchSettings(cachedIndex(locale), query, { typos: options.typos === 'one' })) {
      if (h.entry.kind !== 'setting') continue;
      const kind = h.entry.scope === 'person' ? 'pref' : 'setting';
      const id = `${kind}:${h.entry.id}`;
      const score = h.score + h.bonus;
      const seen = best.get(id);
      if (seen !== undefined && seen.hit.score >= score) continue;
      const label = labelOf(kind, h.entry.id);
      best.set(id, { hit: hitOf({ kind, key: h.entry.id, label, humanOnly: kind === 'setting' && humanOnly.has(h.entry.id) }, score), order: seen?.order ?? (order += 1) });
    }
  }
  return [...best.values()].sort((a, b) => b.hit.score - a.hit.score || a.order - b.order).map((x) => x.hit);
}

function labelOf(kind: 'setting' | 'pref', key: string): Localised {
  if (kind === 'pref') {
    const def = PREF_DEFS.find((d) => d.key === key);
    return def === undefined ? { en: key, 'de-CH': key } : copy(def.label);
  }
  const def = SETTINGS.find((d) => d.key === key);
  return def === undefined ? { en: key, 'de-CH': key } : copy(presentationOf(def.key, def.label).label);
}
