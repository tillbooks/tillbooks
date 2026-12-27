/**
 * D202 point 3, D216 W1, R8 of the MCP-first audit: THE SETTINGS INDEX the one matcher (`./matcher.ts`) searches,
 * built from the shapes `settings_list` and `prefs_list` answer. The Studio builds it from those answers (through
 * `app/src/lib/settings-index.ts`, which re-exports this file) and `get_api_catalog { query }` builds it from the
 * registries the verbs read, so a person and an agent search the same entries with the same words.
 *
 * PURE AND BROWSER-SAFE: types, text and the builders, no Node import, no store, no context.
 */

import type { SettingsIndexEntry } from './matcher.js';
import { fixedPattern } from '../text/pattern.js';

export type Localised = { en: string; 'de-CH': string };
export type Locale = 'en' | 'de-CH';
export type SettingValue = number | boolean | string;
export type SettingSchema =
  | { type: 'integer'; min: number; max: number; unit?: 'days' | 'items' | 'percent' }
  | { type: 'number'; min: number; max: number }
  | { type: 'boolean' }
  | { type: 'string'; maxLength: number }
  | { type: 'enum'; values: string[] };

export interface SettingEntryView {
  key: string;
  value: SettingValue;
  default: SettingValue;
  overridden: boolean;
  schema: SettingSchema;
  owningCapability: string;
  dialCapability: string;
  label: Localised;
  description: Localised;
  humanOnly: boolean;
  askFirst: boolean;
  answered: boolean;
  updatedAt: string | null;
  updatedBy: string | null;
  stale?: boolean;
  ignoredStoredValue?: string | null;
  /**
   * A value the settings SHOW and no verb changes (`hostBackupEntry`): the row has no reset, no history and a
   * control that cannot be moved. `settings_list` never answers one; the Studio adds it to the catalog it read.
   */
  fixed?: boolean;
  section: string;
  presentation: {
    subgroup: Localised;
    label: Localised;
    valueLabels?: Record<string, Localised>;
    keywords: { en: string[]; 'de-CH': string[] };
    widensAgent?: boolean;
  };
}

export interface SettingsAreaEntry {
  id: string;
  label: Localised;
  icon: string;
  keywords: { en: string[]; 'de-CH': string[] };
  pages: { id: string; route: string; label: Localised; keywords: { en: string[]; 'de-CH': string[] } }[];
  agentMayChange: boolean;
}

export interface SettingsCatalog {
  settings: SettingEntryView[];
  unanswered: string[];
  areas: SettingsAreaEntry[];
}

export function textOf(text: Localised | undefined, locale: Locale): string {
  if (text === undefined) return '';
  return locale === 'en' ? text.en : text['de-CH'];
}

/** The value a list of named values stores when nothing is chosen (the settings verbs refuse an empty value). */
export const SET_NONE = 'none';

/**
 * A value in words: the enum's own label, Ein/Aus for a boolean, the number with its unit, and for the
 * agent's areas (`agent.settings_sections`) the areas' names, never their ids (pass the catalog's areas).
 */
export function valueWords(
  s: Pick<SettingEntryView, 'schema' | 'presentation'> & { key?: string },
  value: SettingValue,
  locale: Locale,
  areas: readonly Pick<SettingsAreaEntry, 'id' | 'label'>[] = [],
): string {
  if (s.key === 'agent.settings_sections' && typeof value === 'string') {
    const ids = value.split(',').map((x) => x.trim()).filter((x) => x.length > 0);
    if (ids.length === 0) return locale === 'en' ? 'None' : 'Keine';
    return ids.map((id) => textOf(areas.find((a) => a.id === id)?.label, locale) || id).join(', ');
  }
  // Pairs of rights and action ids: how many hold, never the ids (the Einstellungen name each pair in words).
  if (s.key === 'access.sod_rules' && typeof value === 'string') {
    const n = value.split(',').filter((x) => x.trim() !== '').length;
    if (n === 0) return locale === 'en' ? 'None' : 'Keine';
    if (n === 1) return locale === 'en' ? '1 pair' : '1 Paar';
    return locale === 'en' ? `${n} pairs` : `${n} Paare`;
  }
  if (s.schema.type === 'enum' && typeof value === 'string') return textOf(s.presentation.valueLabels?.[value], locale) || value;
  // A list whose values have words (`agent.owner_word_excluded`): each name in words.
  if (s.schema.type === 'string' && typeof value === 'string' && s.presentation.valueLabels !== undefined) {
    const ids = value.split(',').map((x) => x.trim()).filter((x) => x.length > 0 && x !== SET_NONE);
    if (ids.length === 0) return locale === 'en' ? 'None' : 'Keine';
    return ids.map((id) => textOf(s.presentation.valueLabels?.[id], locale) || id).join(', ');
  }
  if (s.schema.type === 'boolean') return value === true ? (locale === 'en' ? 'On' : 'Ein') : locale === 'en' ? 'Off' : 'Aus';
  if (s.schema.type === 'integer' && s.schema.unit !== undefined && typeof value === 'number') {
    // D216 E3: one day is "1 Tag", never "1 Tage".
    const days = value === 1 ? (locale === 'en' ? 'day' : 'Tag') : locale === 'en' ? 'days' : 'Tage';
    const unit = { days, items: '', percent: '%' }[s.schema.unit];
    return unit === '' ? String(value) : `${value} ${unit}`;
  }
  if (s.schema.type === 'string' && value === '') return locale === 'en' ? 'None' : 'Keine';
  return String(value);
}

/**
 * The registry description as a person reads it on the label's tooltip. The registry writes it for an agent
 * too, so it names enum values by their ids ("off (Standard): ...", "propose_split: ..."): each id becomes
 * its value label where it stands as a value (before a colon, before "(Standard)", inside parentheses, or
 * anywhere when it carries an underscore), so no English enum value reaches the screen (DESIGN.md "Plain
 * German"). The registry's own "Only a person can change this." goes: the row says it in its own words.
 */
export function plainDescription(s: Pick<SettingEntryView, 'schema' | 'presentation' | 'description'>, locale: Locale): string {
  let text = textOf(s.description, locale);
  text = text.replace(/\s*(Nur eine Person kann das ändern\.|Only a person can change this\.)/g, '').trim();
  if (s.schema.type !== 'enum') return text;
  const ids = [...s.schema.values].sort((a, b) => b.length - a.length);
  for (const id of ids) {
    const words = textOf(s.presentation.valueLabels?.[id], locale);
    if (words === '' || words === id) continue;
    const esc = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const edge = '(?<![\\p{L}\\p{N}_])';
    const end = '(?![\\p{L}\\p{N}_])';
    const where = id.includes('_') ? `${edge}${esc}${end}` : `${edge}${esc}(?=\\s*(?::|\\((?:Standard|default)\\)))|(?<=\\()${esc}(?=\\))`;
    text = text.replace(fixedPattern(where, 'gu'), words);
  }
  return text;
}

function other(locale: Locale): Locale {
  return locale === 'en' ? 'de-CH' : 'en';
}

export function buildSettingsIndex(catalog: SettingsCatalog, locale: Locale): SettingsIndexEntry[] {
  const out: SettingsIndexEntry[] = [];
  for (const area of catalog.areas) {
    const areaLabel = textOf(area.label, locale);
    const areaKeywords = [...area.keywords[locale], ...(locale === 'en' ? [] : area.keywords.en)];
    for (const s of catalog.settings.filter((x) => x.section === area.id)) {
      out.push({
        kind: 'setting',
        id: s.key,
        area: area.id,
        areaLabel,
        subgroup: textOf(s.presentation.subgroup, locale),
        label: textOf(s.presentation.label, locale),
        current: valueWords(s, s.value, locale, catalog.areas),
        valueLabels: Object.values(s.presentation.valueLabels ?? {}).map((l) => textOf(l, locale)),
        keywords: [...(s.presentation.keywords[locale] ?? []), ...(s.presentation.keywords[other(locale)] ?? [])],
        areaKeywords,
        otherLabel: textOf(s.presentation.label, other(locale)),
        descriptions: [textOf(s.description, locale), textOf(s.description, other(locale)), plainDescription(s, locale), plainDescription(s, other(locale))].filter(
          (d, i, all) => d !== '' && all.indexOf(d) === i,
        ),
        keyWords: s.key.split(/[._-]+/).filter((w) => w.length > 0),
        route: `/settings/${area.id}?focus=${encodeURIComponent(s.key)}`,
      });
    }
    for (const p of area.pages) {
      out.push({
        kind: 'page',
        id: p.id,
        area: area.id,
        areaLabel,
        subgroup: '',
        label: textOf(p.label, locale),
        current: '',
        valueLabels: [],
        keywords: [...(p.keywords[locale] ?? []), ...(p.keywords[other(locale)] ?? [])],
        areaKeywords,
        otherLabel: textOf(p.label, other(locale)),
        descriptions: [],
        keyWords: [],
        route: p.route,
      });
    }
  }
  return out;
}

/** The key of the one row no verb changes: what TILL does before a database upgrade. */
export const HOST_BACKUP_KEY = 'host.pre_upgrade_backup';

/** The settings area that row stands in. */
export const HOST_BACKUP_AREA = 'daten';

/**
 * WHAT TILL DOES BEFORE A DATABASE UPGRADE, as a row of the Einstellungen (owner, 12.12.2026). The choice is the
 * environment variable the TILL process was started with (`TILL_PRE_UPGRADE_BACKUP`, see
 * `src/core/store/pre-upgrade-backup.ts`): it cannot live in the book, because the moment it matters is the
 * moment the book does not open. So no settings verb reads or writes it; `list_restorable_backups` answers it
 * (`beforeUpgrade`), and this builds the row from that answer so a person finds it where every other choice is,
 * by the same search. Null when the answer carries no such facts (a served instance refuses that read: the
 * server's own upgrade takes the copy there).
 */
export function hostBackupEntry(body: unknown): SettingEntryView | null {
  const facts = (body as { beforeUpgrade?: { mode?: unknown; variable?: unknown; folder?: unknown } } | null)?.beforeUpgrade;
  if (facts === undefined || facts === null || typeof facts !== 'object') return null;
  const { mode, variable, folder } = facts;
  if ((mode !== 'required' && mode !== 'try' && mode !== 'off') || typeof variable !== 'string' || typeof folder !== 'string') return null;
  const label: Localised = { 'de-CH': 'Sicherung vor einem Upgrade', en: 'Backup before an upgrade' };
  return {
    key: HOST_BACKUP_KEY,
    value: mode,
    default: 'required',
    overridden: false,
    schema: { type: 'enum', values: ['required', 'try', 'off'] },
    owningCapability: '',
    dialCapability: '',
    label,
    description: {
      'de-CH': `Öffnet TILL ein Buch aus einer älteren Version, speichert es zuerst eine Kopie in ${folder}. Pflicht (Standard): ohne Kopie kein Upgrade. Versuchen: Upgrade auch, wenn die Kopie misslingt. Aus: keine Kopie. Das legst du beim Start von TILL fest, mit der Umgebungsvariable ${variable} (required, try oder off).`,
      en: `When TILL opens a book that an older version wrote, it first saves a copy to ${folder}. Required (default): no copy, no upgrade. Try: upgrade even when the copy fails. Off: no copy. You set this when TILL starts, with the environment variable ${variable} (required, try or off).`,
    },
    humanOnly: false,
    askFirst: false,
    answered: true,
    updatedAt: null,
    updatedBy: null,
    fixed: true,
    section: HOST_BACKUP_AREA,
    presentation: {
      subgroup: { 'de-CH': 'Sicherung', en: 'Backup' },
      label,
      valueLabels: {
        required: { 'de-CH': 'Pflicht', en: 'Required' },
        try: { 'de-CH': 'Versuchen', en: 'Try' },
        off: { 'de-CH': 'Aus', en: 'Off' },
      },
      keywords: {
        'de-CH': ['Backup', 'Sicherungskopie', 'Kopie', 'Datenbank', 'Datenbank-Upgrade', 'Update', 'Migration', variable],
        en: ['backup', 'copy', 'database', 'database upgrade', 'update', 'migration', variable],
      },
    },
  };
}

/** D216 W1: a person preference as the index reads it (the shape `prefs_list` answers, `PrefView`). */
export interface PrefIndexSource {
  key: string;
  value: unknown;
  schema: { type: string };
  label: Localised;
  description: Localised;
  area: { id: string; label: Localised };
  valueLabels?: Record<string, Localised> | null;
}

/** The pseudo-area the person's preferences sit in, first in the Einstellungen rail. */
export const MINE_AREA = 'mine';

/** D216 W1: the name of the person's own area, first in the Einstellungen rail. */
export const MINE_LABEL: Localised = { en: 'My settings', 'de-CH': 'Meine Einstellungen' };

/**
 * D216 W1 (D212 phase A, diagnosis row 3): the person's preferences as index entries, under the area
 * "Meine Einstellungen" (`mine`), each opening its own row there (`/my-settings?focus=<key>`).
 */
export function buildPrefsIndex(prefs: readonly PrefIndexSource[], locale: Locale, mine: Localised): SettingsIndexEntry[] {
  return prefs.map((p) => {
    const labels = p.valueLabels ?? {};
    const current = typeof p.value === 'string' && labels[p.value] !== undefined ? textOf(labels[p.value], locale) : typeof p.value === 'boolean' ? (p.value ? (locale === 'en' ? 'On' : 'Ein') : locale === 'en' ? 'Off' : 'Aus') : p.schema.type === 'json' ? '' : String(p.value ?? '');
    return {
      kind: 'setting' as const,
      id: p.key,
      area: MINE_AREA,
      areaLabel: textOf(mine, locale),
      subgroup: textOf(p.area.label, locale),
      label: textOf(p.label, locale),
      current,
      valueLabels: [...Object.values(labels).map((l) => textOf(l, locale)), ...Object.values(labels).map((l) => textOf(l, other(locale)))].filter(
        (v, i, all) => v !== '' && all.indexOf(v) === i,
      ),
      keywords: [],
      areaKeywords: [textOf(p.area.label, other(locale)), textOf(mine, other(locale))],
      otherLabel: textOf(p.label, other(locale)),
      descriptions: [textOf(p.description, locale), textOf(p.description, other(locale))].filter((d) => d !== ''),
      keyWords: p.key.split(/[._-]+/).filter((w) => w.length > 0),
      route: `/my-settings?focus=${encodeURIComponent(p.key)}`,
      scope: 'person' as const,
    };
  });
}
