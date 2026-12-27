// The matcher keeps each entry's words by number (src/core/search/matcher.ts, 23.12.2026): a speed-up only. These pin
// that it never answers from texts an entry no longer has, that the same question keeps the same answer, and that the
// scores are those of the rules read word by word.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldText, oneEditApart, queryTokens, searchSettings, tokenScore, wordsOf } from '../../dist/core/search/matcher.js';
import { registrySettingsIndex } from '../../dist/core/search/catalogSearch.js';

/** @returns {import('../../dist/core/search/matcher.js').SettingsIndexEntry} */
function entry(over = {}) {
  return {
    kind: 'setting', id: 'demo.key', area: 'demo', areaLabel: 'Demo', subgroup: 'Teil', label: 'Zahlungsfenster',
    current: '', valueLabels: [], keywords: [], areaKeywords: [], otherLabel: 'Payment window', descriptions: [],
    keyWords: ['demo', 'key'], route: '/settings/demo', ...over,
  };
}

test('the same question gets the same score, typo tolerance kept apart', () => {
  const e = entry();
  assert.equal(tokenScore('zahlungs', e, true), 100);
  assert.equal(tokenScore('zahlungs', e, true), 100);
  assert.equal(tokenScore('zahlnugs', e, false), 0, 'no typo tolerance: no hit');
  assert.equal(tokenScore('zahlnugs', e, true), 12, 'typo tolerance: the start of the label word, two letters swapped');
  assert.equal(tokenScore('zahlnugs', e, false), 0, 'and the cached typo answer does not leak into the other mode');
});

test('a field given new texts is scored on the new texts, never from the memo', () => {
  const e = entry();
  assert.equal(tokenScore('skonto', e, true), 0);
  e.keywords = ['Skonto'];
  assert.equal(tokenScore('skonto', e, true), 60, 'a keyword now');
  e.label = 'Skontofrist';
  assert.equal(tokenScore('skonto', e, true), 100, 'the label start now');
  e.label = 'Zahlungsfenster';
  e.keywords = [];
  assert.equal(tokenScore('skonto', e, true), 0, 'and gone again');
});

test('many entries and tokens past the cap still answer exactly', () => {
  const entries = Array.from({ length: 300 }, (_, i) => entry({ id: `k${i}`, label: `Feld ${i} Zahlung` }));
  for (let round = 0; round < 3; round += 1) {
    for (let t = 0; t < 250; t += 1) {
      const hits = searchSettings(entries, `zahlung ${t}`, { typos: true });
      assert.ok(hits.every((h) => h.entry.label.includes(String(t))), `query ${t}`);
    }
  }
});

/** The tiers of the matcher's header, read the slow way: every word of every field, no number and nothing kept. */
function byTheRules(token, e, typos) {
  const starts = (texts) => texts.some((t) => wordsOf(t).some((w) => w.startsWith(token)));
  const label = foldText(e.label);
  if (label.startsWith(token)) return 100;
  if (starts([e.label])) return 80;
  if (starts(e.keywords)) return 60;
  if (starts(e.valueLabels)) return 50;
  if (starts([e.areaLabel, e.subgroup, ...e.areaKeywords])) return 40;
  if (starts([e.otherLabel])) return 35;
  if (label.includes(token)) return 30;
  if (starts(e.descriptions) || e.keyWords.some((w) => foldText(w).startsWith(token))) return 20;
  const all = [e.label, ...e.keywords, ...e.valueLabels, e.areaLabel, e.subgroup, ...e.areaKeywords, e.otherLabel, ...e.descriptions, ...e.keyWords].flatMap((t) => [...wordsOf(t)]);
  if (all.some((w) => w.includes(token))) return 15;
  if (!typos || token.length < 5) return 0;
  const near = (w) => oneEditApart(token, w) || oneEditApart(token, w.slice(0, token.length));
  if (wordsOf(e.label).some(near)) return 12;
  return all.some(near) ? 10 : 0;
}

test('the scores on the live index are the ones of the rules, both locales, for whole words, starts, middles and typos', () => {
  const reached = new Set();
  for (const locale of /** @type {const} */ (['de-CH', 'en'])) {
    const index = registrySettingsIndex(locale);
    const words = [...new Set(index.flatMap((e) => [...wordsOf(e.label)]))].filter((w) => w.length > 5);
    const step = Math.ceil(words.length / 12);
    for (const w of words.filter((_, i) => i % step === 0)) {
      for (const query of [w, w.slice(0, 3), w.slice(1, 5), `${w[0]}${w[2]}${w[1]}${w.slice(3)}`]) {
        for (const typos of [true, false]) {
          const hits = new Map(searchSettings(index, query, { typos }).map((h) => [h.entry, h.score]));
          for (const e of index) {
            const rule = Math.min(...queryTokens(query).map((t) => byTheRules(t, e, typos)));
            reached.add(rule);
            assert.equal(hits.get(e) ?? 0, rule, `${locale} "${query}" typos ${typos} on ${e.id}`);
          }
        }
      }
    }
  }
  for (const tier of [100, 80, 60, 50, 40, 35, 30, 20, 15, 12, 10, 0]) assert.ok(reached.has(tier), `the sample reaches tier ${tier}`);
});

test('a bracket before the first word of the label, and a part of a key that starts with a sign', () => {
  const e = entry({ label: '(alt) Konto', keyWords: ['-konto', 'saldo'] });
  assert.equal(tokenScore('alt', e, true), 80);
  assert.equal(tokenScore('saldo', e, true), 20);
  assert.equal(byTheRules('alt', e, true), 80);
  for (const t of ['konto', 'kont', 'onto', 'payment']) assert.equal(tokenScore(t, e, true), byTheRules(t, e, true), t);
});
