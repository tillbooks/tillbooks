/**
 * D216 W1 (D212 phase A), TIER 1: A SETTING IS FOUND BY ITS OWN WORDS.
 *
 * The owner typed a preference's label into the settings field and found nothing ("Wo die Details stehen": person
 * preferences were outside every search, and the matcher wanted each word as a word start). This suite builds the
 * index the way the Studio does, from the engine's own registries (every workspace setting with its presentation,
 * every person preference), and types EVERY label, description and value label verbatim, in both locales. Each
 * must return its entry first; "first" admits only entries that spell the same words whole (two settings that
 * share a value label like "Aus" tie, and either may lead).
 */
import { describe, expect, it } from 'vitest';

import { SETTINGS } from '../../../src/core/settings/registry.js';
import { SETTINGS_AREA_DEFS } from '../../../src/core/settings/areas.js';
import { presentationOf } from '../../../src/core/settings/presentation.js';
import { PREF_DEFS } from '../../../src/core/customization/prefDefs/index.js';
import {
  MINE_LABEL,
  buildPrefsIndex,
  buildSettingsIndex,
  oneEditApart,
  plainDescription,
  queryTokens,
  searchSettings,
  textOf,
  type Locale,
  type SettingEntryView,
  type SettingsCatalog,
  type SettingsIndexEntry,
} from './settings-index';

const LOCALES: readonly Locale[] = ['de-CH', 'en'];

/** The catalog `settings_list` answers for a fresh workspace (every value its default). */
function catalog(): SettingsCatalog {
  const settings: SettingEntryView[] = SETTINGS.map((def) => {
    const shown = presentationOf(def.key, def.label);
    return {
      key: def.key,
      value: def.default,
      default: def.default,
      overridden: false,
      schema: def.schema as SettingEntryView['schema'],
      owningCapability: def.owningCapability,
      dialCapability: def.dialCapability,
      label: def.label,
      description: def.description,
      humanOnly: def.humanOnly === true,
      askFirst: def.askFirst === true,
      answered: true,
      updatedAt: null,
      updatedBy: null,
      section: shown.area,
      presentation: {
        subgroup: shown.subgroup,
        label: shown.label,
        ...(shown.valueLabels !== undefined ? { valueLabels: shown.valueLabels as Record<string, { en: string; 'de-CH': string }> } : {}),
        keywords: { en: [...shown.keywords.en], 'de-CH': [...shown.keywords['de-CH']] },
      },
    };
  });
  const areas = SETTINGS_AREA_DEFS.map((a) => ({
    id: a.id,
    label: a.label,
    icon: a.icon,
    keywords: { en: [...a.keywords.en], 'de-CH': [...a.keywords['de-CH']] },
    pages: a.pages.map((p) => ({ id: p.id, route: p.route, label: p.label, keywords: { en: [...p.keywords.en], 'de-CH': [...p.keywords['de-CH']] } })),
    agentMayChange: false,
  }));
  return { settings, unanswered: [], areas };
}

function index(locale: Locale): SettingsIndexEntry[] {
  const prefs = PREF_DEFS.map((d) => ({ key: d.key, value: d.default, schema: d.schema, label: d.label, description: d.description, area: d.area, valueLabels: d.valueLabels ?? null }));
  return [...buildSettingsIndex(catalog(), locale), ...buildPrefsIndex(prefs, locale, MINE_LABEL)];
}

const words = (text: string) => queryTokens(text).join(' ');

/** Does `e` spell `typed` whole (its label, the other locale's label, a description or a value label)? */
function spellsWhole(e: SettingsIndexEntry, typed: string): boolean {
  const all = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(' ');
  const q = all(typed);
  return [e.label, e.otherLabel, ...e.descriptions, ...e.valueLabels].some((x) => all(x) === q);
}

/** `typed` returns `target` first: every hit ranked above it spells the same words whole. */
function expectFirst(idx: readonly SettingsIndexEntry[], typed: string, target: SettingsIndexEntry, what: string): void {
  const hits = searchSettings(idx, typed);
  const at = hits.findIndex((h) => h.entry.id === target.id && h.entry.kind === target.kind && h.entry.scope === target.scope);
  expect(at, `${what} "${typed}" finds ${target.id}`).toBeGreaterThanOrEqual(0);
  const ahead = hits.slice(0, at).filter((h) => !spellsWhole(h.entry, typed));
  expect(
    ahead.map((h) => h.entry.id),
    `${what} "${typed}": nothing that does not spell it whole ranks above ${target.id}`,
  ).toEqual([]);
}

// The three sweeps type every label, description and value label of the registry into the search: seconds on a
// quiet machine, 21 s inside a full gate running beside another one (the background gate of 08.12.2026 went red on
// the suite's 20 s default for exactly that). They get their own limit; the short tests keep the default.
const SWEEP_MS = 120_000;

describe('D216 W1, Tier 1: every setting and preference is found by its own words, in both locales', () => {
  for (const locale of LOCALES) {
    const idx = index(locale);
    const settingsCatalog = catalog();

    it(`${locale}: every label, typed verbatim, returns its entry first`, () => {
      for (const e of idx) if (e.kind === 'setting') expectFirst(idx, e.label, e, 'label');
    }, SWEEP_MS);

    it(`${locale}: every description, typed verbatim, returns its entry first`, () => {
      for (const s of settingsCatalog.settings) {
        const e = idx.find((x) => x.id === s.key && x.scope !== 'person') as SettingsIndexEntry;
        const shown = plainDescription(s, locale);
        if (shown !== '') expectFirst(idx, shown, e, 'description');
      }
      for (const d of PREF_DEFS) {
        const e = idx.find((x) => x.id === d.key && x.scope === 'person') as SettingsIndexEntry;
        expectFirst(idx, textOf(d.description, locale), e, 'description');
      }
    }, SWEEP_MS);

    it(`${locale}: every value label, typed verbatim, returns an entry that offers it first`, () => {
      for (const s of settingsCatalog.settings) {
        const e = idx.find((x) => x.id === s.key && x.scope !== 'person') as SettingsIndexEntry;
        for (const v of Object.values(s.presentation.valueLabels ?? {})) {
          const typed = textOf(v, locale);
          if (words(typed) !== '') expectFirst(idx, typed, e, 'value label');
        }
      }
      for (const d of PREF_DEFS) {
        const e = idx.find((x) => x.id === d.key && x.scope === 'person') as SettingsIndexEntry;
        for (const v of Object.values(d.valueLabels ?? {})) {
          const typed = textOf(v, locale);
          if (words(typed) !== '') expectFirst(idx, typed, e, 'value label');
        }
      }
    }, SWEEP_MS);
  }

  it('the owner\'s cases: "Wo die Details stehen" and "wo die details" find where the bank details sit, first', () => {
    const idx = index('de-CH');
    for (const typed of ['Wo die Details stehen', 'wo die details', 'Details stehen wo', 'detail']) {
      expect(searchSettings(idx, typed)[0]?.entry.id, typed).toBe('bank.detail_position');
    }
    // The hit opens the row on Meine Einstellungen.
    expect(searchSettings(idx, 'wo die details')[0]?.entry.route).toBe('/my-settings?focus=bank.detail_position');
  });

  it('D261: "Geöffnete Bankzeile" (and "Opened bank line") finds the open line\'s layout first', () => {
    expect(searchSettings(index('de-CH'), 'Geöffnete Bankzeile')[0]?.entry.id).toBe('lines.open_layout');
    expect(searchSettings(index('en'), 'Opened bank line')[0]?.entry.id).toBe('lines.open_layout');
    expect(searchSettings(index('de-CH'), 'Geöffnete Bankzeile')[0]?.entry.route).toBe('/my-settings?focus=lines.open_layout');
  });

  it('token-AND in any order, a part of a word, umlauts folded, one typo from five letters (search.typo_tolerance)', () => {
    const idx = index('de-CH');
    const first = (q: string, typos = true) => searchSettings(idx, q, { typos })[0]?.entry.id;
    expect(first('Ecken Karte')).toBe('appearance.card_radius');
    expect(first('Kartenecken')).toBe('appearance.card_radius');
    expect(first('ecken')).toBe('appearance.card_radius');
    expect(first('Grosse')).toBe(first('Grösse'));
    expect(first('Farbschmea')).toBe('appearance.theme');
    expect(first('Farbschmea', false)).toBeUndefined();
    // Four letters are too short for a typo: "Dihte" is not "Dichte".
    expect(searchSettings(idx, 'Dicht')[0]?.entry.id).toBe('appearance.density');
    expect(searchSettings(idx, 'Dxch')).toEqual([]);
  });

  it('the stop words of both locales leave the AND, unless the query is only stop words', () => {
    expect(queryTokens('wo die Details')).toEqual(['details']);
    expect(queryTokens('where the details sit')).toEqual(['details', 'sit']);
    expect(queryTokens('die')).toEqual(['die']);
  });

  it('one edit apart: insert, delete, replace, swap', () => {
    expect(oneEditApart('details', 'detials')).toBe(true);
    expect(oneEditApart('details', 'detail')).toBe(true);
    expect(oneEditApart('details', 'detailss')).toBe(true);
    expect(oneEditApart('details', 'debails')).toBe(true);
    expect(oneEditApart('details', 'dtails')).toBe(true);
    expect(oneEditApart('details', 'dxtxils')).toBe(false);
  });
});

describe('the owner’s ask of 21.12.2026: resizable columns are found by their own words', () => {
  it('«Spaltenbreiten anpassen» and «Resize columns» find tables.column_resize first; «Spaltenbreiten» finds the widths row', () => {
    for (const [locale, typed] of [['de-CH', 'Spaltenbreiten anpassen'], ['en', 'Resize columns']] as const) {
      const idx = index(locale);
      const target = idx.find((x) => x.id === 'tables.column_resize' && x.scope === 'person') as SettingsIndexEntry;
      expect(target).toBeDefined();
      expect(searchSettings(idx, typed)[0]?.entry.id).toBe('tables.column_resize');
      expectFirst(idx, typed, target, 'label');
    }
    const de = index('de-CH');
    expect(searchSettings(de, 'Spaltenbreiten').map((h) => h.entry.id)).toContain('tables.column_widths');
  });
});
