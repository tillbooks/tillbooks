// Lots, the record «Akte» (US-J01.16, US-J01.17): the small repairs of the independent check of 26.12.2026. The counter
// with letters outside A to Z, the pattern of a counted number checked when it is stored, a number of another type on
// lot_update, the days from the item that would lie after the last day, and the days of an item that has no lots.
// Invented data only (Atelier Feldmann GmbH, Kräutersalbe, Holzregal). The book's day is 16.07.2026.

import test from 'node:test';
import assert from 'node:assert/strict';

import { lotBook } from './lot-defects-support.mjs';
import { stockItem } from '../sales/so-w0-support.mjs';
import { buildLotNumber, foldNumber, lotNumberPatternProblem, storedPatternProblem } from '../../dist/core/inventory/lotNumberPattern.js';

const KEY = 'inventory.lot.number_pattern';
const set = (w, key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
/** A pattern as a build before the check could have stored it. */
function storePattern(w, pattern) {
  set(w, KEY, 'X{n}');
  assert.equal(w.store.db.prepare('UPDATE workspace_setting SET value_json = ? WHERE workspace_id = ? AND key = ?').run(JSON.stringify(pattern), w.workspaceId, KEY).changes, 1);
}
const typed = (w, s, number) => w.must('lot_create', { itemId: s.itemId, number, idempotencyKey: w.key('lot') }).lot.number;
const counted = (w, s) => w.run('lot_create', { itemId: s.itemId, idempotencyKey: w.key('auto') });

test('the counter folds a number as the book does (A to Z only) and goes on past a taken one', () => {
  const { w, ...s } = lotBook();
  set(w, 'inventory.lot.numbering', 'counter');
  set(w, KEY, 'Ä{n}');
  // Two lots by hand, the second under the number the counter would give next (the third lot of the item).
  typed(w, s, 'Erste');
  typed(w, s, 'Ä3');
  const next = counted(w, s);
  assert.equal(next.ok && next.lot.number, 'Ä4', `the taken «Ä3» is skipped, not offered and refused for good: ${JSON.stringify(next)}`);
  assert.equal(counted(w, s).lot.number, 'Ä5', 'and the counter runs on');
  // «ä6» and «Ä6» are two numbers to the book (its index folds A to Z only), so the counter gives «Ä6» beside a typed «ä6».
  typed(w, s, 'ä6');
  assert.equal(counted(w, s).lot.number, 'Ä6');
  assert.equal(w.run('lot_create', { itemId: s.itemId, number: 'Ä6', idempotencyKey: w.key('bad') }).error, 'lot_number_taken', 'the same letters are taken');
  // Inside A to Z the two cases are one number: the counter sees a typed «c8» as its «C8».
  set(w, KEY, 'C{n}');
  typed(w, s, 'c8');
  assert.equal(counted(w, s).lot.number, 'C9');
  // The day as a number: a taken day goes on to -2, typed in another case of A to Z or not.
  assert.deepEqual([foldNumber('Ä-Öl-ABC'), foldNumber('abc')], ['Ä-Öl-abc', 'abc']);
});

test('the pattern of a counted number is checked when the setting is stored, and the refusal names the setting', () => {
  const { w } = lotBook();
  const bad = [
    ['RS-', 'no_counter'],
    ['{yy}-{mm}', 'no_counter'],
    ['{n:}', 'unknown_token'],
    ['{N}', 'unknown_token'],
    ['{n:abc}', 'unknown_token'],
    ['C{jahr}-{n}', 'unknown_token'],
    ['{}{n}', 'unknown_token'],
    ['{n:0}', 'counter_width'],
    ['{n:21}', 'counter_width'],
    ['{n', 'unbalanced_braces'],
    ['C{n}}', 'unbalanced_braces'],
    ['C{{n}', 'unbalanced_braces'],
    [' C{n}', 'blank_at_an_end'],
    ['C{n} ', 'blank_at_an_end'],
    ['C\t{n}', 'control_character'],
    ['{n:20}{n:20}{n:20}{n:20}', 'too_long'],
  ];
  for (const [value, reason] of bad) {
    const r = w.run('settings_set', { key: KEY, value, idempotencyKey: w.key('bad') });
    assert.deepEqual([r.error, r.key, r.reason], ['invalid_setting_value', KEY, reason], JSON.stringify(value));
    assert.equal(typeof r.expected, 'string');
    assert.equal(lotNumberPatternProblem(value)?.reason, reason);
  }
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.workspaceId, KEY).n, 0, 'a refused pattern is not stored');
  for (const value of ['{n}', '{n:5}', 'C{yy}-{n:4}', 'Öl {yyyy}/{mm}/{dd} Nr. {n:3}', '{n:20}', 'A'.repeat(34) + '{n:20}']) {
    assert.equal(lotNumberPatternProblem(value), null, value);
    assert.equal(w.must('settings_set', { key: KEY, value, idempotencyKey: w.key('set') }).value, value);
  }
  assert.deepEqual([lotNumberPatternProblem(7)?.reason, lotNumberPatternProblem('')?.reason], ['not_text', 'blank_at_an_end']);
  assert.equal(w.run('settings_set', { key: KEY, value: '', idempotencyKey: w.key('bad') }).ok, false, 'an empty pattern is refused before the rule is asked');
  // What is accepted is what is built: at most 60 characters with a counter of six digits.
  assert.equal(buildLotNumber('A'.repeat(34) + '{n:20}', 999_999, '2026-07-16').length, 54);
  assert.equal(buildLotNumber('C{yy}-{n:4}', 7, '2026-07-16'), 'C26-0007');
});

test('a generated number is trimmed, also from a pattern stored before the check', () => {
  const { w, ...s } = lotBook();
  set(w, 'inventory.lot.numbering', 'counter');
  storePattern(w, '  RS {n} ');
  assert.equal(counted(w, s).lot.number, 'RS 1');
  storePattern(w, ' RS-');
  assert.equal(counted(w, s).lot.number, 'RS-00002', 'a stored pattern without a counter gets one, and no blank in front');
  const stored = w.store.db.prepare('SELECT number FROM lot WHERE workspace_id = ? ORDER BY number').all(w.workspaceId).map((r) => r.number);
  assert.deepEqual(stored, ['RS 1', 'RS-00002']);
  assert.ok(stored.every((n) => n === n.trim()));
});

test('lot_update: a number that is no text is refused invalid_input, like lot_create, and nothing is written', () => {
  const { w, ...s } = lotBook();
  const lot = w.must('lot_create', { itemId: s.itemId, number: 'K-1', idempotencyKey: w.key('lot') }).lot;
  for (const number of [null, 7, true, ['K-2'], { n: 1 }]) {
    const u = w.run('lot_update', { lotId: lot.id, patch: { number, notes: 'mit' }, idempotencyKey: w.key('bad') });
    assert.deepEqual([u.ok, u.error, u.field], [false, 'invalid_input', 'number'], JSON.stringify(number));
    const c = w.run('lot_create', { itemId: s.itemId, number, idempotencyKey: w.key('bad') });
    assert.deepEqual([c.error, c.field], ['invalid_input', 'number'], `lot_create ${JSON.stringify(number)}`);
  }
  for (const number of ['', '   ', 'x'.repeat(61)]) {
    assert.deepEqual([w.run('lot_update', { lotId: lot.id, patch: { number }, idempotencyKey: w.key('bad') }).field], ['number']);
  }
  const read = w.must('lot_get', { lotId: lot.id });
  assert.deepEqual([read.lot.number, read.lot.notes, read.fieldChanges], ['K-1', null, []]);
});

test('days from the item: a best-before, sell-by or sell-from day after the last day is not filled, and the answer says so', () => {
  const { w, ...s } = lotBook();
  w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 10, bestBeforeDays: 15, sellByDays: 30, availableFromDays: 20, retestDays: 40, idempotencyKey: w.key('days') });
  set(w, 'inventory.lot.shelf_life', 'on');
  // From the book's day 16.07.: the last day is 26.07., and the three other days would all lie after it.
  const call = { itemId: s.itemId, number: 'KURZ', dayKind: 'use_by', idempotencyKey: 'kurz-1' };
  const made = w.must('lot_create', call);
  assert.deepEqual(
    [made.lot.expiryDate, made.lot.bestBeforeDate, made.lot.sellByDate, made.lot.availableFromDate, made.lot.retestDate],
    ['2026-07-26', null, null, null, '2026-08-25'],
    'the three days are left empty; the retest day is no day of sale and is kept as counted',
  );
  assert.deepEqual(made.warnings, [
    { code: 'lot_day_not_filled', field: 'bestBeforeDate', day: '2026-07-31', expiryDate: '2026-07-26' },
    { code: 'lot_day_not_filled', field: 'sellByDate', day: '2026-08-15', expiryDate: '2026-07-26' },
    { code: 'lot_day_not_filled', field: 'availableFromDate', day: '2026-08-05', expiryDate: '2026-07-26' },
  ]);
  assert.deepEqual(w.must('lot_create', call), made, 'the replay answers the same words');
  // A last day the call names bounds the days from the item the same way.
  const named = w.must('lot_create', { itemId: s.itemId, number: 'GENANNT', expiryDate: '2026-08-10', idempotencyKey: w.key('lot') });
  assert.deepEqual([named.lot.sellByDate, named.lot.availableFromDate], [null, '2026-08-05']);
  assert.deepEqual(named.warnings, [{ code: 'lot_day_not_filled', field: 'sellByDate', day: '2026-08-15', expiryDate: '2026-08-10' }]);
  // On the last day itself is not after it; a day the call names is kept as named, and so is a lot without a last day.
  const onIt = w.must('lot_create', { itemId: s.itemId, number: 'GENAU', expiryDate: '2026-08-15', idempotencyKey: w.key('lot') });
  assert.deepEqual([onIt.lot.sellByDate, onIt.warnings], ['2026-08-15', undefined]);
  const own = w.must('lot_create', { itemId: s.itemId, number: 'EIGEN', expiryDate: '2026-07-20', sellByDate: '2026-07-25', availableFromDate: null, idempotencyKey: w.key('lot') });
  assert.deepEqual([own.lot.sellByDate, own.lot.availableFromDate, own.warnings], ['2026-07-25', null, undefined]);
  w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: null, idempotencyKey: w.key('days') });
  const open = w.must('lot_create', { itemId: s.itemId, number: 'OFFEN', idempotencyKey: w.key('lot') });
  assert.deepEqual([open.lot.expiryDate, open.lot.sellByDate, open.lot.availableFromDate, open.warnings], [null, '2026-08-15', '2026-08-05', undefined]);
  // With the warning of too few days: both are told, each under its code.
  w.must('lot_item_days_set', { itemId: s.itemId, shelfLifeDays: 10, minRemainingDays: 40, idempotencyKey: w.key('days') });
  set(w, 'inventory.lot.min_remaining', 'warn');
  const both = w.must('lot_create', { itemId: s.itemId, number: 'BEIDE', idempotencyKey: w.key('lot') });
  assert.deepEqual(both.warnings.map((x) => x.code), ['lot_min_remaining', 'lot_day_not_filled', 'lot_day_not_filled']);
});

test('lot_item_days_set: an item that is not followed by lot is refused item_not_tracked, and nothing is stored', () => {
  const { w } = lotBook();
  const plain = stockItem(w, 0, 'Holzregal');
  const refused = w.run('lot_item_days_set', { itemId: plain.itemId, shelfLifeDays: 30, idempotencyKey: w.key('bad') });
  assert.deepEqual([refused.error, refused.itemId, refused.trackingMode, refused.needs], ['item_not_tracked', plain.itemId, 'none', 'lot']);
  w.must('item_set_tracking_mode', { itemId: plain.itemId, mode: 'serial', idempotencyKey: w.key('mode') });
  assert.deepEqual([w.run('lot_item_days_set', { itemId: plain.itemId, shelfLifeDays: 30, idempotencyKey: w.key('bad') }).trackingMode], ['serial']);
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM lot_item_days WHERE workspace_id = ?').get(w.workspaceId).n, 0);
  assert.equal(w.must('lot_item_days_get', { itemId: plain.itemId }).days.shelfLifeDays, null, 'the read answers an item without days as before');
  for (const mode of ['lot', 'lot_and_serial']) {
    const item = stockItem(w, 0, `Salbe ${mode}`);
    w.must('item_set_tracking_mode', { itemId: item.itemId, mode, idempotencyKey: w.key('mode') });
    assert.equal(w.must('lot_item_days_set', { itemId: item.itemId, shelfLifeDays: 30, idempotencyKey: w.key('days') }).days.shelfLifeDays, 30, mode);
  }
  assert.equal(w.run('lot_item_days_set', { itemId: 'item_niemand', shelfLifeDays: 1, idempotencyKey: w.key('bad') }).error, 'not_found');
});

test('a stored pattern that numbers no lot: lot_create without a number is refused and names the setting to repair (L2)', () => {
  const { w, ...s } = lotBook();
  set(w, 'inventory.lot.numbering', 'counter');
  const lots = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM lot WHERE workspace_id = ?').get(w.workspaceId).n;
  const cases = [
    ['{n:99}', 'counter_width', '{n:99}'],
    ['C{jahr}-{n}', 'unknown_token', '{jahr}'],
    ['C{n', 'unbalanced_braces', undefined],
    ['{n:20}{n:20}{n:20}{n:20}', 'too_long', undefined],
    ['C\u200b{n}', 'invisible_character', undefined],
  ];
  for (const [pattern, problem, token] of cases) {
    storePattern(w, pattern);
    const r = counted(w, s);
    assert.deepEqual([r.ok, r.error, r.field, r.setting, r.problem, r.token], [false, 'invalid_input', 'number', KEY, problem, token], JSON.stringify(pattern));
    assert.equal(typeof r.reason, 'string');
    assert.equal(storedPatternProblem(pattern)?.reason, problem);
  }
  assert.equal(lots(), 0, 'a refused call writes no lot');
  // A stored value that is no text never reaches the counter (the registry reads the default instead); asked directly it is no pattern.
  assert.equal(storedPatternProblem(7)?.reason, 'not_text');
  // The way on: a typed number creates the lot under the same stored pattern, and a repaired pattern counts again.
  storePattern(w, '{n:99}');
  assert.equal(typed(w, s, 'VON-HAND'), 'VON-HAND');
  set(w, KEY, 'C{n:3}');
  assert.equal(counted(w, s).lot.number, 'C002');
  // What the stored reading still lets pass, as before: no counter (it gets one) and a blank at an end (trimmed away).
  assert.deepEqual([storedPatternProblem('RS-'), storedPatternProblem('  RS {n} '), storedPatternProblem('{n:5}')], [null, null, null]);
  // Numbers typed by hand ask no pattern: the refusal without a number stays the plain one.
  set(w, 'inventory.lot.numbering', 'manual');
  storePattern(w, '{n:99}');
  const manual = counted(w, s);
  assert.deepEqual([manual.error, manual.field, manual.setting], ['invalid_input', 'number', undefined]);
});

test('a pattern with a character nobody sees is refused when the setting is stored (L6)', () => {
  const { w } = lotBook();
  const unseen = {
    'zero-width space': '\u200b',
    'zero-width non-joiner': '\u200c',
    'zero-width joiner': '\u200d',
    'word joiner': '\u2060',
    'byte order mark': '\ufeff',
    'soft hyphen': '\u00ad',
    'left-to-right mark': '\u200e',
    'right-to-left override': '\u202e',
    'no-break space': '\u00a0',
    'narrow no-break space': '\u202f',
    'en quad': '\u2000',
    'em quad': '\u2001',
    'en space': '\u2002',
    'em space': '\u2003',
    'three-per-em space': '\u2004',
    'four-per-em space': '\u2005',
    'six-per-em space': '\u2006',
    'figure space': '\u2007',
    'punctuation space': '\u2008',
    'thin space': '\u2009',
    'hair space': '\u200a',
    'medium mathematical space': '\u205f',
    'Ogham space mark': '\u1680',
    'Hangul choseong filler': '\u115f',
    'Hangul jungseong filler': '\u1160',
    'halfwidth Hangul filler': '\uffa0',
    'ideographic space': '\u3000',
    'line separator': '\u2028',
    'paragraph separator': '\u2029',
    'Hangul filler': '\u3164',
    'empty Braille cell': '\u2800',
    'a tag character': '\u{e0041}',
    'a private-use code': '\ue000',
    'a lone half of a pair': '\ud83d',
    'next line (C1)': '\u0085',
  };
  for (const [name, c] of Object.entries(unseen)) {
    for (const value of [`C${c}{n}`, `C{n}${c}X`, `${c}C{n}`]) {
      const r = w.run('settings_set', { key: KEY, value, idempotencyKey: w.key('bad') });
      assert.deepEqual([r.ok, r.error, r.key, r.reason], [false, 'invalid_setting_value', KEY, 'invisible_character'], `${name}: ${JSON.stringify(value)}`);
      assert.equal(lotNumberPatternProblem(value)?.reason, 'invisible_character', name);
      // The answer says the cause in words a person can be shown: a character that cannot be seen, the no-break space by name.
      assert.match(r.expected, /no character that cannot be seen \(zero-width, no-break space, control\)/, name);
    }
  }
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM workspace_setting WHERE workspace_id = ? AND key = ?').get(w.workspaceId, KEY).n, 0, 'none of them is stored');
  // The old reason of a tab or a line feed stays, and what a person sees stays allowed: letters of any writing, a plain blank, signs.
  assert.equal(lotNumberPatternProblem('C\t{n}')?.reason, 'control_character');
  for (const value of ['Öl Nr. {n:3}', 'Été-{yy}/{n}', '批-{n:4}', 'Λ·{n}', 'C_{n}#']) {
    assert.equal(lotNumberPatternProblem(value), null, value);
    assert.equal(w.must('settings_set', { key: KEY, value, idempotencyKey: w.key('set') }).value, value);
  }
});
