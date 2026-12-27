// A typed word is compared letter by letter, never turned into a pattern (D361). Until 26.12.2026 the word became a
// regular expression with an optional `e*` after every a, o and u: 5,000 letters against one stored text of 20,000
// held the whole process for two seconds, and every search of every list went through it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEARCH_WORD_MAX, finderOf, foldLetters, textHolds, wordPlaces } from '../../dist/core/search/fold.js';
import { markSpans } from '../../dist/core/search/marks.js';
import { parseRecordQuery } from '../../dist/core/search/recordQuery.js';

/** The rule as the pattern spelled it, on short texts only: the reference the one-pass reader is held against. */
function byPattern(typed) {
  const letters = foldLetters(typed);
  const joined = letters.replace(/([aou])e+/g, '$1');
  const literal = joined.length === 1 && letters.length > 1;
  const source = (literal ? letters : joined).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(literal ? source : source.replace(/[aou]/g, '$&e*'), 'g');
}

const SIGNS = ['a', 'o', 'u', 'e', 'e', 'e', 'l', 'm', 'r', ' ', '-', '1'];
function texts(seed) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 0x100000000;
  return (min, max) => {
    let out = '';
    for (let k = min + Math.floor(next() * (max - min)); k > 0; k -= 1) out += SIGNS[Math.floor(next() * SIGNS.length)];
    return out;
  };
}

test('the spellings of an umlaut find each other, and a word that starts with such an e is still found', () => {
  for (const [typed, text] of [['Mueller', 'Müller AG'], ['Müller', 'Mueller AG'], ['Muller', 'Müller AG'], ['Rüegg', 'Rueegg'], ['Ruegg', 'Rüegg'], ['Eröffnung', 'Kontoeröffnung'], ['E-100', 'AE-100'], ['strasse', 'Bahnhofstraße 7']]) {
    assert.equal(textHolds(text, typed), true, `${typed} in ${text}`);
  }
  assert.equal(textHolds('Mahler', 'ae'), false, '«ae» alone means itself');
  assert.equal(textHolds('Maeder', 'ae'), true);
  assert.equal(textHolds('Muster', 'Meier'), false);
});

test('found and marked exactly where the old pattern found it, on 120,000 random words and texts', () => {
  const make = texts(7);
  for (let i = 0; i < 120000; i += 1) {
    const typed = make(1, 6);
    if (foldLetters(typed) === '') continue;
    const text = make(0, 24);
    const pattern = byPattern(typed);
    const expected = [...text.matchAll(pattern)].filter((m) => m[0] !== '').map((m) => [m.index, m.index + m[0].length]);
    assert.equal(finderOf(typed)(text), new RegExp(pattern.source).test(text), `${JSON.stringify(typed)} in ${JSON.stringify(text)}`);
    assert.deepEqual(wordPlaces(typed)(text), expected, `places of ${JSON.stringify(typed)} in ${JSON.stringify(text)}`);
  }
});

test(`a word of ${SEARCH_WORD_MAX} letters is still looked for, a longer one finds nothing`, () => {
  const word = 'ao'.repeat(SEARCH_WORD_MAX / 2);
  assert.equal(finderOf(word)(`x${word}x`), true);
  assert.equal(finderOf(`${word}a`)(`x${word}ax`), false);
  assert.equal(wordPlaces(`${word}a`), null);
  assert.deepEqual(markSpans(`x${word}ax`, `${word}a`), []);
  assert.equal(textHolds(`x${word}ax`, `${word}a`), false);
  const [token] = parseRecordQuery(`${word}a`);
  assert.equal(token.near, null, 'and it is not compared word by word for a typing slip either');
});

test('the texts that held the old pattern for seconds are read in a moment', () => {
  const stored = ['a'.repeat(20000), `${'a'.repeat(10000)}${'e'.repeat(10000)}`, `${'ae'.repeat(9999)}x`, `${'a'.repeat(199)}${'e'.repeat(100)}`.repeat(66), 'oeu'.repeat(6666)];
  const typed = ['a'.repeat(SEARCH_WORD_MAX), `${'a'.repeat(SEARCH_WORD_MAX - 1)}x`, 'ao'.repeat(SEARCH_WORD_MAX / 2), 'a'.repeat(5000), 'ä'.repeat(5000), `${'oeu'.repeat(66)}x`];
  for (const word of typed) {
    const started = process.hrtime.bigint();
    const find = finderOf(word);
    const places = wordPlaces(word);
    for (const text of stored) {
      find(text);
      places?.(text);
    }
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 1500, `${word.slice(0, 6)}… of ${word.length} letters took ${ms.toFixed(0)} ms over five texts of 20,000`);
  }
});
