// @ts-check
/**
 * R8 of the MCP-first audit, with the agent half of R6: `get_api_catalog { query }` finds verbs, workspace settings
 * and person preferences with the Studio's own matcher, ranked, in both locales.
 *
 * 1. The Studio's findability cases (Tier 1, D216 W1) run against the ENGINE matcher and index, and through the
 *    verb's REST twin: the agent finds a setting by the words a person types, first. The case list is the shared
 *    probe `src/core/search/findability.ts`, derived from the live registries (no label is copied into a test).
 * 2. Proof 5c of the audit: "details sit" (the audit's own query, not a label) found nothing; it now finds the
 *    person preference whose words they are, first.
 * 3. The answer shape: tool rows ranked in `openapi.paths`, `hits` only under a query, `kind`, `names`, and the
 *    D172 per-call choices `match` (`ranked` | `all_words`) and `typos` (`one` | `off`).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { searchSettings, queryTokens, wordsOf } from '../../dist/core/search/matcher.js';
import { plainDescription, textOf } from '../../dist/core/search/settingsIndex.js';
import { registryPrefSources, registrySettingsCatalog, registrySettingsIndex, searchSettingsCatalog } from '../../dist/core/search/catalogSearch.js';
import { PREF_DEFS } from '../../dist/core/customization/prefDefs/index.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { freshDeps } from '../api/support.mjs';
import { derivedQueries, firstVerdict, oneTypo, spellsWhole, tier1Cases } from '../../dist/core/search/findability.js';

/** @type {readonly ('de-CH' | 'en')[]} */
const LOCALES = ['de-CH', 'en'];

/** @param {Record<string, unknown>} input */
const catalog = (input) => /** @type {any} */ (handleRest('get_api_catalog', input, freshDepsOnce()).body);

/** @type {ReturnType<typeof freshDeps> | undefined} */
let shared;
function freshDepsOnce() {
  shared ??= freshDeps();
  return shared;
}

test.after(() => shared?.store.close());

/** The cases for a locale, from the live registries. */
function casesFor(/** @type {'de-CH' | 'en'} */ locale) {
  return tier1Cases({ catalog: registrySettingsCatalog(), prefs: registryPrefSources(), locale, textOf, plainDescription, queryTokens });
}

test('Tier 1 on the engine matcher: every label, description and value label, typed verbatim, returns its entry first', () => {
  for (const locale of LOCALES) {
    const index = registrySettingsIndex(locale);
    const cases = casesFor(locale);
    assert.ok(cases.length > 400, `${locale}: the case list is real (${cases.length})`);
    const failed = [];
    for (const c of cases) {
      const { at, ahead } = firstVerdict(searchSettings(index, c.query), c.query, c);
      if (at < 0 || ahead.length > 0) failed.push(`${c.what} "${c.query}" -> ${c.id}: at ${at}, ahead ${ahead.join(',')}`);
    }
    assert.deepEqual(failed, [], locale);
  }
});

test('Tier 1 through get_api_catalog (REST twin): every setting and preference label finds its entry first among the settings hits', () => {
  // Both locales' entries, so a hit ranked ahead may spell the query whole in either.
  const entries = new Map();
  for (const locale of LOCALES) for (const e of registrySettingsIndex(locale)) if (e.kind === 'setting') entries.set(`${locale}|${e.scope === 'person' ? 'pref' : 'setting'}:${e.id}`, e);
  const spells = (/** @type {string} */ id, /** @type {string} */ typed) => LOCALES.some((l) => {
    const e = entries.get(`${l}|${id}`);
    return e !== undefined && spellsWhole(e, typed);
  });
  const failed = [];
  let ran = 0;
  for (const locale of LOCALES) {
    for (const c of casesFor(locale).filter((x) => x.what === 'label')) {
      const kind = c.scope === 'person' ? 'pref' : 'setting';
      const body = catalog({ query: c.query, kind });
      ran += 1;
      assert.equal(body.ok, true, JSON.stringify(body).slice(0, 300));
      assert.equal(body.toolCount, 0, 'kind setting | pref lists no tools');
      const hits = /** @type {{ kind: string, key: string }[]} */ (body.hits);
      const at = hits.findIndex((h) => h.kind === kind && h.key === c.id);
      const ahead = at < 0 ? [] : hits.slice(0, at).filter((h) => !spells(`${h.kind}:${h.key}`, c.query)).map((h) => h.key);
      if (at < 0 || ahead.length > 0) failed.push(`${locale} "${c.query}" -> ${c.id}: at ${at}, ahead ${ahead.join(',')}`);
    }
  }
  assert.ok(ran > 300, `the verb ran on the real label list (${ran})`);
  assert.deepEqual(failed, []);
});

test('the engine search keeps each entry at the better of its two locale scores, equal to the matcher on each index', () => {
  const indexes = { 'de-CH': registrySettingsIndex('de-CH'), en: registrySettingsIndex('en') };
  const queries = derivedQueries(indexes.en, wordsOf).concat(derivedQueries(indexes['de-CH'], wordsOf));
  assert.ok(queries.length > 300, `derived from the live labels (${queries.length})`);
  for (const { query, typo } of queries) {
    for (const typos of typo ? /** @type {const} */ (['one', 'off']) : /** @type {const} */ (['one'])) {
      /** @type {Map<string, number>} */
      const best = new Map();
      for (const locale of LOCALES) {
        for (const h of searchSettings(indexes[locale], query, { typos: typos === 'one' })) {
          if (h.entry.kind !== 'setting') continue;
          const id = `${h.entry.scope === 'person' ? 'pref' : 'setting'}:${h.entry.id}`;
          best.set(id, Math.max(best.get(id) ?? 0, h.score + h.bonus));
        }
      }
      const engine = searchSettingsCatalog(query, { match: 'ranked', typos });
      assert.deepEqual(
        new Map(engine.map((h) => [`${h.kind}:${h.key}`, h.score])),
        best,
        `"${query}" typos ${typos}`,
      );
      for (let i = 1; i < engine.length; i += 1) assert.ok(/** @type {any} */ (engine[i - 1]).score >= /** @type {any} */ (engine[i]).score, `"${query}": best first`);
    }
  }
});

test('proof 5c: "details sit" (the audit\'s query) finds the person preference whose words they are, first, with the verb that sets it', () => {
  const body = catalog({ query: 'details sit' });
  assert.equal(body.ok, true);
  const first = body.hits[0];
  assert.equal(first.kind, 'pref');
  assert.equal(first.key, 'bank.detail_position');
  assert.equal(first.verb, 'prefs_set');
  const def = PREF_DEFS.find((d) => d.key === 'bank.detail_position');
  assert.deepEqual(first.label, { en: def?.label.en, 'de-CH': def?.label['de-CH'] }, 'the label in both locales, as the engine holds it');
  assert.ok(first.score > (body.hits[1]?.score ?? 0), 'ahead of everything else');
  // Before R8 the every-word rule over tools found nothing: still so under match all_words, now the per-call choice.
  const before = catalog({ query: 'details sit', match: 'all_words' });
  assert.equal(before.toolCount, 0);
});

test('the MCP door answers the same as the REST twin', async () => {
  const deps = freshDeps();
  try {
    const mcp = /** @type {any} */ (await callTool(deps, 'get_api_catalog', { query: 'details sit' }));
    const text = mcp.content?.[0]?.text ?? '';
    const body = JSON.parse(text);
    assert.equal(body.hits[0].key, 'bank.detail_position', text.slice(0, 300));
    assert.deepEqual(body.hits, catalog({ query: 'details sit' }).hits);
  } finally {
    deps.store.close();
  }
});

test('the answer shape: no query lists every tool with no hits; tools come back ranked; a setting hit names its verb', () => {
  const all = catalog({});
  assert.equal(all.toolCount, Object.keys(all.openapi.paths).length);
  assert.ok(all.toolCount > 100, 'every tool');
  assert.equal(all.hits, undefined, 'no query, no hits: the answer is the one it always was');

  const human = SETTINGS.find((d) => d.humanOnly === true);
  assert.ok(human);
  const byLabel = catalog({ query: human.label.en, kind: 'setting' });
  const hit = byLabel.hits.find((/** @type {any} */ h) => h.key === human.key);
  assert.ok(hit, human.key);
  assert.equal(hit.verb, 'settings_set');
  assert.equal(hit.humanOnly, true, 'the agent learns its settings_set becomes a person-only Vorschlag');

  // A tool's own name, typed with spaces, is the first path and the first hit.
  const name = 'list_cost_centers';
  const found = catalog({ query: name.replace(/_/g, ' ') });
  assert.equal(Object.keys(found.openapi.paths)[0], `/api/${name}`);
  assert.deepEqual(found.hits[0], { kind: 'tool', name, score: found.hits[0].score });
  assert.equal(found.toolCount, Object.keys(found.openapi.paths).length);
  const order = found.hits.filter((/** @type {any} */ h) => h.kind === 'tool').map((/** @type {any} */ h) => `/api/${h.name}`);
  assert.deepEqual(Object.keys(found.openapi.paths), order, 'paths in the order of the tool hits');
});

test('kind and names filter tools, settings and prefs; a bad match or typos is refused', () => {
  const pref = PREF_DEFS.find((d) => d.key === 'bank.detail_position');
  assert.ok(pref);
  const q = pref.label.en;
  const reads = catalog({ query: 'list', kind: 'read' });
  assert.ok(reads.toolCount > 0);
  assert.ok(Object.values(reads.openapi.paths).every((/** @type {any} */ p) => p.post['x-till-kind'] === 'read'));
  assert.ok(reads.hits.every((/** @type {any} */ h) => h.kind === 'tool'), 'read | write keeps tools only');
  const prefs = catalog({ query: q, kind: 'pref' });
  assert.equal(prefs.toolCount, 0);
  assert.ok(prefs.hits.length > 0 && prefs.hits.every((/** @type {any} */ h) => h.kind === 'pref'));
  const named = catalog({ query: q, names: [pref.key] });
  assert.deepEqual(named.hits.map((/** @type {any} */ h) => h.key), [pref.key]);
  assert.equal(named.toolCount, 0);
  for (const bad of [{ match: 'fuzzy' }, { typos: 'two' }]) {
    const r = catalog({ query: q, ...bad });
    assert.equal(r.ok, false);
    assert.equal(r.error, 'invalid_input');
    assert.equal(r.field, Object.keys(bad)[0]);
  }
});

test('D172: typos one (default) tolerates one edit from five letters, typos off and all_words do not', () => {
  // A one-edit variant of the longest word of a live preference label (the def is the source, not a copy).
  const pref = PREF_DEFS.find((d) => d.key === 'bank.detail_position');
  assert.ok(pref);
  const word = [...wordsOf(pref.label.en)].sort((a, b) => b.length - a.length)[0] ?? '';
  const typo = oneTypo(word);
  assert.ok(typo !== null && typo !== word, `a typo of "${word}"`);
  const keys = (/** @type {any} */ b) => b.hits.map((/** @type {any} */ h) => h.key);
  assert.ok(keys(catalog({ query: typo, kind: 'pref' })).includes(pref.key), 'one typo allowed by default');
  assert.ok(!keys(catalog({ query: typo, kind: 'pref', typos: 'off' })).includes(pref.key), 'typos off: exact only');
  assert.ok(!keys(catalog({ query: typo, kind: 'pref', match: 'all_words' })).includes(pref.key), 'all_words: substrings only');
  // all_words keeps the pre-R8 rule: every word a substring of the text, every hit scored 1.
  const exact = catalog({ query: word, match: 'all_words', kind: 'pref' });
  assert.ok(keys(exact).includes(pref.key));
  assert.ok(exact.hits.every((/** @type {any} */ h) => h.score === 1));
});
