// D361, docs/planning/security-search-cost-design.md: what a search costs. Accents that stand apart and a long search
// word each had a text that made one comparison take hundreds of milliseconds, so a list of
// 300 rows stood still for a minute. Each is proved twice here: the answer is the one the plain way gives, and the
// hostile text is quick.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { normalizeText } from '../../dist/core/text/normalize.js';
import { finderOf, foldLetters, joinUmlauts, wordPlaces } from '../../dist/core/search/fold.js';

const random = (start) => {
  let seed = start;
  return (n) => (seed = (seed * 48271) % 2147483647) % n;
};
const wordOf = (next, letters, n) => Array.from({ length: n }, () => letters[next(letters.length)]).join('');
const took = (run) => {
  const from = performance.now();
  run();
  return Math.round(performance.now() - from);
};
const MARKS = '\u0301\u0316'.repeat(10_000);

test('normalize: the same answer up to 30 marks on a letter, and a run of 20,000 is quick', () => {
  const next = random(3);
  for (let i = 0; i < 3000; i += 1) {
    const text = wordOf(next, ['e', 'A', '\u0308', '\u0301', '\u0327', 'ﬁ', '한', '\u1100', '\u1161', '😀', 'é', '²', ' '], next(28));
    for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD']) assert.equal(normalizeText(text, form), text.normalize(form));
  }
  // The letter and what composes with it stay together, on both sides of a run that is cut.
  const cut = normalizeText(`Zoe\u0308 a${'\u0301'.repeat(95)} Mu\u0308ller`, 'NFC');
  assert.ok(cut.startsWith('Zoë á') && cut.endsWith(' Müller'));
  assert.equal(foldLetters(`Zoe\u0308 a${'\u0301'.repeat(95)} Mu\u0308ller`), 'zoe a muller');
  // Every sign that is read as a mark, in any form, counts as one: `ﾞ` is no mark itself.
  const readAsMarks = [];
  for (let code = 0; code < 0x110000; code += 1) {
    if (code >= 0xd800 && code < 0xe000) continue;
    const sign = String.fromCodePoint(code);
    if (!/\p{M}/u.test(sign) && /^\p{M}/u.test(sign.normalize('NFKD'))) readAsMarks.push(sign);
  }
  assert.deepEqual(readAsMarks, ['\u0e33', '\u0eb3', 'ﾞ', 'ﾟ']);
  for (const run of [MARKS, '\u0301ﾞ'.repeat(10_000), 'ﾟ\u0316'.repeat(10_000)]) {
    const ms = took(() => { for (const form of ['NFC', 'NFD', 'NFKC', 'NFKD']) for (let i = 0; i < 10; i += 1) normalizeText(`a${run}`, form); });
    assert.ok(ms < 2_000, `40 texts took ${ms} ms`);
  }
});

test('the engine composes a text nowhere else', () => {
  const src = fileURLToPath(new URL('../../src/', import.meta.url));
  const at = readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith('.ts'))
    .map((f) => join(f.parentPath, f.name))
    .filter((file) => /\.normalize\(\s*(?:['"`)]|form\b)/.test(readFileSync(file, 'utf8')))
    .map((file) => relative(src, file));
  assert.deepEqual(at, ['core/text/normalize.ts'], 'Use `normalizeText` (src/core/text/normalize.ts).');
});

/** The word compared place by place, as every word was before and the short ones are now. */
function slowPlaces(typed) {
  const letters = foldLetters(typed);
  const joined = joinUmlauts(letters);
  const literal = joined.length === 1 && letters.length > 1;
  const word = literal ? letters : joined;
  const endAt = (text, from) => {
    let at = from;
    for (const sign of word) {
      if (text[at] !== sign) return -1;
      at += 1;
      if (!literal && 'aou'.includes(sign)) while (text[at] === 'e') at += 1;
    }
    return at;
  };
  return (text) => {
    const places = [];
    for (let at = 0; at < text.length; ) {
      const end = endAt(text, at);
      if (end >= 0) places.push([at, end]);
      at = end >= 0 ? end : at + 1;
    }
    return places;
  };
}

test('a search word of any length finds and marks what it did, with every e after an a, o or u optional', () => {
  const next = random(11);
  let found = 0;
  for (let i = 0; i < 20_000; i += 1) {
    const letters = ['ae', 'aeb', 'eo', 'e', 'abe', 'eax'][next(6)];
    const text = wordOf(next, letters, next(90));
    const start = next(30);
    // Often a piece of the text, with an e put in or taken out, so that long words are found too.
    let typed = next(4) === 0 ? wordOf(next, letters, 1 + next(40)) : text.slice(start, start + 1 + next(50));
    if (next(2) === 0) typed = typed.replace(/a/g, () => (next(3) === 0 ? 'ae' : 'a'));
    if (typed === '') continue;
    const want = slowPlaces(typed)(text);
    assert.deepEqual(wordPlaces(typed)(text), want, `${typed} in ${text}`);
    assert.equal(finderOf(typed)(text), want.length > 0, `${typed} in ${text}`);
    if (want.length > 0 && joinUmlauts(typed).length > 16) found += 1;
  }
  assert.ok(found > 1000, `long words were found: ${found}`);
  assert.equal(finderOf('ero\u0065ffnungsbuchungen')(foldLetters('Kontoeröffnungsbuchungen 2026')), true);
});

test('300 texts of 20,000 signs: a word of 200, and accents', () => {
  const rows = (text, run) => took(() => { for (let i = 0; i < 300; i += 1) run(`${text}${i % 10}`); });
  const a = 'a'.repeat(20_000);
  const near = `${'a'.repeat(199)}b`;
  const cases = {
    word: rows(a, finderOf(near)),
    'word with other letters': rows('ab'.repeat(10_000), finderOf(`${'ab'.repeat(99)}ac`)),
    'word without a vowel': rows('x'.repeat(20_000), finderOf(`${'x'.repeat(199)}y`)),
    accents: rows(`a${MARKS}`, (text) => finderOf('b')(foldLetters(text))),
  };
  console.log(`# ${JSON.stringify(cases)}`);
  for (const [name, ms] of Object.entries(cases)) assert.ok(ms < 6_000, `${name}: ${ms} ms`);
});
