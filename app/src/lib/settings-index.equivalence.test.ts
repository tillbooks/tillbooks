/**
 * R8 of the MCP-first audit (with the agent half of R6): THE STUDIO AND THE AGENT FIND THE SAME SETTING BY THE SAME
 * WORDS. The Studio searches its index, built from the `settings_list` and `prefs_list` answers, with
 * `searchSettings`; the agent's `get_api_catalog { query }` searches the index the engine builds from its registries
 * (`src/core/search/catalogSearch.ts`). This suite holds the second against the first, in the Studio's direction:
 *
 *  - the two indexes are equal, entry for entry, in both locales;
 *  - every query of the shared case list (`src/core/search/findability.ts`, derived at test time from the live
 *    labels: no label is copied here) ranks the same entries with the same scores on both;
 *  - the engine's settings and preference hits are the Studio's hits of either locale, each at its better score.
 *
 * The engine's own direction (the Studio's Tier 1 cases on the engine matcher and through the verb) is
 * `test/search/catalog-search.test.mjs`.
 */
import { describe, expect, it } from 'vitest';

import { PREF_DEFS } from '../../../src/core/customization/prefDefs/index.js';
import { registrySettingsIndex, searchSettingsCatalog } from '../../../src/core/search/catalogSearch.js';
import { wordsOf } from '../../../src/core/search/matcher.js';
import { derivedQueries, firstVerdict, tier1Cases } from '../../../src/core/search/findability.js';
import {
  MINE_LABEL,
  buildPrefsIndex,
  buildSettingsIndex,
  plainDescription,
  queryTokens,
  searchSettings,
  textOf,
  type Locale,
  type PrefIndexSource,
  type SettingsIndexEntry,
} from './settings-index';
import { realSettingsListBody } from './settings-test-kit';

const LOCALES: readonly Locale[] = ['de-CH', 'en'];

/** The `prefs_list` answer of a person who changed nothing. */
function prefsBody(): PrefIndexSource[] {
  return PREF_DEFS.map((d) => ({ key: d.key, value: d.default, schema: d.schema, label: d.label, description: d.description, area: d.area, valueLabels: d.valueLabels ?? null }));
}

/** The index the Studio searches: from the two answers it holds, as `useSettingsIndex` builds it. */
function studioIndex(locale: Locale): SettingsIndexEntry[] {
  return [...buildSettingsIndex(realSettingsListBody(), locale), ...buildPrefsIndex(prefsBody(), locale, MINE_LABEL)];
}

const idOf = (e: SettingsIndexEntry) => `${e.scope === 'person' ? 'pref' : e.kind}:${e.id}`;

describe('R8: the agent finds what the Studio finds, by the same words', () => {
  const studio = { 'de-CH': studioIndex('de-CH'), en: studioIndex('en') };
  const engine = { 'de-CH': registrySettingsIndex('de-CH'), en: registrySettingsIndex('en') };

  it('the engine builds the Studio index, entry for entry, in both locales', () => {
    for (const locale of LOCALES) {
      expect(studio[locale].length).toBeGreaterThan(100);
      expect(engine[locale]).toEqual(studio[locale]);
    }
  });

  const queries = [...new Map([...derivedQueries(studio.en, wordsOf), ...derivedQueries(studio['de-CH'], wordsOf)].map((q) => [q.query, q])).values()];

  it('every derived query ranks the same entries with the same scores on both indexes', () => {
    expect(queries.length).toBeGreaterThan(300);
    for (const locale of LOCALES) {
      for (const { query, typo } of queries) {
        for (const typos of typo ? [true, false] : [true]) {
          const fromStudio = searchSettings(studio[locale], query, { typos }).map((h) => [idOf(h.entry), h.score, h.bonus]);
          const fromEngine = searchSettings(engine[locale], query, { typos }).map((h) => [idOf(h.entry), h.score, h.bonus]);
          expect(fromEngine, `${locale} "${query}" typos ${typos}`).toEqual(fromStudio);
        }
      }
    }
    // Hundreds of derived queries, both locales, both typo modes, on two indexes: about 5 s alone and over 20 s under a
    // loaded full gate (21.7 s on 21.11.2026), so it carries its own ceiling rather than the suite's 20 s.
  }, 600_000);

  it("get_api_catalog's settings and preference hits are the Studio's hits of either locale, each at its better score", () => {
    for (const { query, typo } of queries) {
      for (const typos of typo ? (['one', 'off'] as const) : (['one'] as const)) {
        const best = new Map<string, number>();
        for (const locale of LOCALES) {
          for (const h of searchSettings(studio[locale], query, { typos: typos === 'one' })) {
            if (h.entry.kind !== 'setting') continue;
            best.set(idOf(h.entry), Math.max(best.get(idOf(h.entry)) ?? 0, h.score + h.bonus));
          }
        }
        const agent = searchSettingsCatalog(query, { match: 'ranked', typos });
        expect(new Map(agent.map((h) => [`${h.kind}:${h.key}`, h.score])), `"${query}" typos ${typos}`).toEqual(best);
      }
    }
    // The same query set through the agent's catalog read: about 12 s on a loaded box, so the same ceiling.
  }, 600_000);

  it("the agent's first settings hit for each Tier 1 label is the Studio's: the entry the label belongs to", () => {
    for (const locale of LOCALES) {
      const cases = tier1Cases({ catalog: realSettingsListBody(), prefs: prefsBody(), locale, textOf, plainDescription, queryTokens }).filter((c) => c.what === 'label');
      expect(cases.length).toBeGreaterThan(150);
      for (const c of cases) {
        const studioVerdict = firstVerdict(searchSettings(studio[locale], c.query), c.query, c);
        expect(studioVerdict.at, `${locale} "${c.query}" in the Studio`).toBeGreaterThanOrEqual(0);
        const agentKeys = searchSettingsCatalog(c.query, { match: 'ranked', typos: 'one' }).map((h) => `${h.kind}:${h.key}`);
        expect(agentKeys, `${locale} "${c.query}" for the agent`).toContain(`${c.scope === 'person' ? 'pref' : 'setting'}:${c.id}`);
      }
    }
  }, 600_000);
});
