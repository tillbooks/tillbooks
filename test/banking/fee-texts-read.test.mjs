// `bank.fee_texts` is read part by part, never turned into a pattern (D361). Until 26.12.2026 each fee text became a
// regular expression: `<bank>` six times in a row, which the setting accepts, held every read of the bank inbox for
// three seconds, ten times for hours. The text is 37 characters long, so no length limit could repair that.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BANK_FEE_TEXTS_DEFAULT, feePatternsOf, matchesFeeText } from '../../dist/core/banking/derivedCounterparty.js';

/** The rule as the pattern spelled it, for short texts only: the reference the reader is held against. */
const MASKED = String.raw`(?:\b\d{4,6}(?: \d{2})?[ ]?[xX*]{2,}(?: [xX*]{2,})*[ ]?\d{4}\b|(?:\b[xX]{2,}|\*{2,})(?: [xX*]{2,})*[ -]?\d{4}\b)`;
const SPELLED = { 'ä': 'ae', 'ö': 'oe', 'ü': 'ue' };
const fold = (text, spell) => {
  const t = text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim().replace(/\.$/u, '');
  return spell ? t.replace(/[äöü]/gu, (c) => SPELLED[c]) : t;
};
function byPattern(text, setting) {
  if (text.trim() === '') return false;
  for (const raw of setting.split(';')) {
    if (raw.trim() === '') continue;
    for (const spell of [false, true]) {
      const source = fold(raw, spell)
        .split(/(<bank>|<card>)/u)
        .map((part) => (part === '<bank>' ? '[^,;]{1,40}?' : part === '<card>' ? MASKED : part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/ /gu, '\\s+')))
        .join('');
      const pattern = new RegExp(`^${source}$`, 'iu');
      if (pattern.test(fold(text, false)) || pattern.test(fold(text, true))) return true;
    }
  }
  return false;
}

function maker(seed) {
  let state = seed;
  const next = () => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 0x100000000;
  const pick = (from) => from[Math.floor(next() * from.length)];
  return { pick, some: (from, max) => Array.from({ length: Math.floor(next() * max) }, () => pick(from)).join('') };
}
const IN_SETTING = ['<bank>', '<bank>', '<card>', 'fee', ' ', ' ', 'a', 'Ü', 'ue', 'x', ',', '.', 'no.', '1', '<', '(', '*', 'é', '😀', '  '];
const IN_TEXT = ['fee', ' ', ' ', 'a', 'ü', 'ue', 'x', 'XXXX', '****', '1234', '5', ',', ';', '.', 'no.', 'zkb', '-', '(', 'é', '😀', '\t', '<bank>'];
const NAMES = ['zkb', 'a', ' ', 'ü', 'x', 'Bank AG', ',', '1'];
const CARDS = ['xxxx 1234', 'XXXX5870', '****5870', '**** 5870', '4567XXXXXXXX1234', '4567 12XX XXXX 1234', 'xx 12345', 'xxxx-1234', '1234 xx xx 1234', 'x 1234'];

test('a fee text is told from another text exactly as the old pattern told it, on 80,000 random settings and texts', () => {
  const { pick, some } = maker(99);
  let matching = 0;
  for (let i = 0; i < 20000; i += 1) {
    const texts = [some(IN_SETTING, 5), some(IN_SETTING, 4)];
    const setting = texts.join('; ');
    const patterns = feePatternsOf(setting);
    for (let k = 0; k < 4; k += 1) {
      // Half the texts are written from a fee text of the setting, so that many are fee lines.
      const text = k % 2 === 1 ? some(IN_TEXT, 9) : texts[k / 2].replace(/<bank>/g, () => some(NAMES, 4)).replace(/<card>/g, () => pick(CARDS)) + pick(['', '', '.', ' ', 'x']);
      const expected = byPattern(text, setting);
      if (expected) matching += 1;
      assert.equal(matchesFeeText(text, patterns), expected, `${JSON.stringify(text)} under ${JSON.stringify(setting)}`);
    }
  }
  assert.ok(matching > 10000, `only ${matching} of the texts were fee lines: the comparison would prove little`);
});

test('capitals are read as their small letters, also the Greek sigma that has two', () => {
  const patterns = feePatternsOf('Τέλος; KONTOSPESEN');
  for (const text of ['Τέλος', 'ΤΈΛΟΣ', 'τέλοσ', 'Kontospesen', 'kontospesen.']) assert.equal(matchesFeeText(text, patterns), true, text);
  assert.equal(matchesFeeText('Τέλη', patterns), false);
});

test('the shipped fee texts still read their lines', () => {
  const patterns = feePatternsOf(BANK_FEE_TEXTS_DEFAULT);
  for (const text of ['Kontoführung', `KONTOF${'U'}EHRUNG.`, 'Fee for ZKB Visa Debit Card no. xxxx 1234', 'Gebühr für Musterbank Debitkarte Nr. **** 5870', `Jahresgeb${'u'}ehr Musterbank Debitkarte Nr. 4567XXXXXXXX1234`]) {
    assert.equal(matchesFeeText(text, patterns), true, text);
  }
  for (const text of ['Kontoführung Juli', 'Preis für Konzertkarte', 'Fee for A, B Visa Debit Card no. xxxx 1234', `Fee for ${'a'.repeat(41)} Debit Card no. xxxx 1234`, 'Fee for ZKB Visa Debit Card no. 1234']) {
    assert.equal(matchesFeeText(text, patterns), false, text);
  }
  assert.equal(matchesFeeText(`Fee for ${'a'.repeat(40)} Debit Card no. xxxx 1234`, patterns), true, 'a bank name of 40 characters is still one');
});

test('no setting the registry accepts (2,000 characters) makes a line slow to read', () => {
  const line = ['x'.repeat(500), 'x y'.repeat(166), `${'x'.repeat(249)},${'x'.repeat(250)}`, 'xxxx 1234 '.repeat(50)];
  const settings = {
    six: `${'<bank>'.repeat(6)}!`,
    ten: `${'<bank>'.repeat(10)}!`,
    full: `${'<bank>'.repeat(333)}!`,
    with_letter: `${'<bank>x'.repeat(280)}!`,
    with_blank: `${'<bank> '.repeat(280)}!`,
    cards: `${'<card> '.repeat(280)}!`,
    mixed: `${'<bank><card>'.repeat(160)}!`,
    many: Array.from({ length: 200 }, (_, i) => `<bank>${i}`).join(';'),
  };
  for (const [name, setting] of Object.entries(settings)) {
    assert.ok(setting.length <= 2000, name);
    const started = process.hrtime.bigint();
    const patterns = feePatternsOf(setting);
    for (const text of line) matchesFeeText(text, patterns);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 500, `${name}: ${ms.toFixed(0)} ms for four lines`);
  }
});
