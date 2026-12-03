/**
 * D253 rebuild: THE COLUMN SWEEP. For every text column of every TILL table of the schema, the masked copy's cell
 * function (`ShapeMasker.cell`, the one every value of a copy goes through) is fed attack values a client's data
 * could put there: a name with a space, a lowercase name, a capitalised code, an e-mail, an IBAN, an AHV number, a
 * phone number, a content "hash" that is a plain join, a counterparty key, a JSON document. No output may contain
 * the attack's personal part.
 *
 * The exemptions are BY DESIGN and named here, not hidden: a digit run is kept where the column declares an amount,
 * a rate, a quantity or an account number (`decimal`, `account_no`), and a word is kept where the engine wrote it (a
 * word of the engine vocabulary; the attack words below are not in it, which the test asserts first).
 * Synthetic by construction.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { tillTables } from '../../dist/core/store/schemaShape.js';
import { ShapeMasker, tableClasses } from '../../dist/core/landscape/maskShape.js';
import { copyVocabulary, engineIdentifiers } from '../../dist/core/landscape/engineVocabulary.js';
import { Pseudonyms } from '../../dist/core/landscape/pseudonyms.js';

const IBAN = 'CH9300762011623852957';
const ATTACKS = [
  { value: 'Qwerzina Hugentobler', needles: ['qwerz', 'hugentobler'] },
  { value: 'qwerzfrau', needles: ['qwerz'] },
  { value: 'QWERZLK', needles: ['qwerz'] },
  { value: 'qwerz.leak@example.com', needles: ['qwerz'] },
  { value: IBAN, needles: [IBAN.toLowerCase()] },
  { value: 'CH93 0076 2011 6238 5295 7', needles: [IBAN.toLowerCase(), '0076 2011'] },
  { value: '756.1234.5678.97', needles: ['756.1234.5678.97', '7561234567897'] },
  { value: '7561234567897', needles: ['7561234567897'], digits: true },
  { value: '0791234567', needles: ['0791234567'], digits: true },
  // Security review: a phone or AHV number in small digit groups.
  { value: '079 123 45 67', needles: ['079 123 45 67', '123 45 67'] },
  { value: '079/123/45/67', needles: ['079/123/45/67', '123/45/67'] },
  { value: '756/1234/5678/97', needles: ['756/1234/5678/97', '1234/5678'] },
  { value: 'tel:079 123 45 67', needles: ['123 45 67'] },
  { value: 'h1:camt053|2026-06-01|9876543|CHF|nr:QWERZREF1:9876543:CHF:CRDT::Qwerzzahler Hugentobler:', needles: ['qwerz', 'hugentobler'] },
  { value: 'name:qwerzina hugentobler', needles: ['qwerz', 'hugentobler'] },
  { value: `iban:${IBAN}`, needles: [IBAN.toLowerCase()] },
  { value: 'asr:QWERZREF1', needles: ['qwerz'] },
  { value: 'Rechnung-Qwerz-2026', needles: ['qwerz'] },
  { value: JSON.stringify({ note: 'Qwerzina Hugentobler', iban: IBAN, payer: 'qwerzfrau', nested: { k: 'QWERZLK' }, list: ['qwerz.leak@example.com'] }), needles: ['qwerz', 'hugentobler', IBAN.toLowerCase()] },
  { value: JSON.stringify('Qwerz Einkaufsbedingungen'), needles: ['qwerz'] },
  // Code critic r1 MAJOR 2: sentences of words the engine's code also holds (demo names, towns, streets).
  { value: 'Max Frei Bahnhofstrasse 12 Bern', needles: ['max frei', 'bahnhofstrasse 12', 'frei bahnhofstrasse'] },
  { value: 'Lohn Max Frei Juni', needles: ['max frei'] },
  { value: JSON.stringify({ x: 'Max Frei', y: 'Ada Frei' }), needles: ['max frei', 'ada frei'] },
  // Security review: a key a client typed, a number under a personal key, a long number under any key.
  { value: JSON.stringify({ qwerzfrau: 1, phone: 791234567, personnelNumber: 4242, other: 7561234567897 }), needles: ['qwerz', '791234567', '4242', '7561234567897'] },
];

test('the attack words are not engine words (else the sweep would prove nothing)', () => {
  const store = new SqliteStore({ location: ':memory:' });
  try {
    const vocab = copyVocabulary(store.db);
    assert.ok(vocab.size > 5000, `the vocabulary is the engine's (${vocab.size} words)`);
    assert.ok(vocab.has('open') && vocab.has('UST81'), 'control: engine words are in it');
    for (const w of ['qwerzfrau', 'QWERZLK', 'Qwerzina', 'Hugentobler', 'hugentobler', 'qwerz']) assert.ok(!vocab.has(w), `${w} is not an engine word`);
    // JSON keys: property names of the code, never a word of a description string (security review).
    const keys = engineIdentifiers();
    assert.ok(keys.has('debtorEmail') && keys.has('tariffCode'), 'control: the engine property names are keys');
    for (const w of ['qwerzfrau', 'hugentobler', 'frei']) assert.ok(!keys.has(w), `${w} is not a property name of the engine`);
  } finally {
    store.close();
  }
});

test('dist is not older than src for the masking modules (the vocabulary is read from dist)', () => {
  for (const m of ['maskShape', 'engineVocabulary', 'pseudonyms', 'sanitize']) {
    const src = statSync(new URL(`../../src/core/landscape/${m}.ts`, import.meta.url)).mtimeMs;
    const dist = statSync(new URL(`../../dist/core/landscape/${m}.js`, import.meta.url)).mtimeMs;
    assert.ok(dist >= src, `dist/core/landscape/${m}.js is older than its source: run npm run build`);
  }
});

for (const factor of [1, 7]) {
  test(`every text column of the schema masks every attack value (amount factor ${factor})`, () => {
    const store = new SqliteStore({ location: ':memory:' });
    try {
      const db = store.db;
      const masker = new ShapeMasker({
        level: factor === 1 ? 'pseudonymize' : 'structure_synthetic',
        workspaceIds: [],
        pseudonyms: new Pseudonyms({ mode: 'value', salt: 'a'.repeat(64), ahvMode: 'blank' }),
        storedFiles: 'drop',
        amountFactor: factor,
        vocabulary: copyVocabulary(db),
        keyVocabulary: new Set([...copyVocabulary(db), ...engineIdentifiers()]),
        scopeOf: () => ({ clause: '1 = 1', params: [] }),
      });
      const leaks = [];
      let cells = 0;
      for (const table of tillTables(db)) {
        for (const col of tableClasses(db, table)) {
          if (col.cls.kind === 'file' || col.cls.kind === 'number') continue;
          for (const a of ATTACKS) {
            // By design: an amount, rate, quantity or account-number column keeps a digit run.
            if (a.digits === true && (col.cls.kind === 'decimal' || col.cls.kind === 'account_no')) continue;
            // By design: an audit hash and a row-paired name (account, tax-code label) are written with their row.
            if (col.cls.kind === 'derived' && ['audit_hash', 'account_name', 'tax_code_label'].includes(col.cls.handler)) continue;
            const out = masker.cell(col.cls, `${table}.${col.name}`, { rowKey: `${table}.${col.name}:1`, value: a.value }, col.name === 'value_json' ? 'some.setting' : null);
            cells += 1;
            const text = String(out ?? '').toLowerCase();
            for (const n of a.needles) if (text.includes(n)) leaks.push(`${table}.${col.name} (${col.cls.kind}) keeps ${n} of ${a.value.slice(0, 40)}`);
          }
        }
      }
      assert.ok(cells > 30000, `the sweep fed ${cells} cells`);
      assert.deepEqual(leaks, [], 'a column keeps an attack value');
    } finally {
      store.close();
    }
  });
}
