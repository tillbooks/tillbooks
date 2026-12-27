/**
 * kasse-2 to kasse-5 (US-R01.6a): the same cash book file twice, a date ahead, cash straight onto the open items.
 * Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './book-world.mjs';

const b64 = (csv) => Buffer.from(csv, 'utf8').toString('base64');
const HEAD = 'Datum;Text;Einnahme;Ausgabe;Grund;Partei\n';
const TWO = `${HEAD}02.03.2026;Wechselgeld;640.00;;Bargeldbezug Bank;Beispielbank AG\n03.03.2026;Briefmarken;;18.50;Porto;Post\n`;
const good = (r) => {
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
let n = 0;
const key = () => `c${(n += 1)}`;
const send = (t, csv, extra = {}) => good(t.call('import_cash_book', { content: b64(csv), filename: 'kasse.csv', idempotencyKey: key(), ...extra }));
const look = (t, csv) => good(t.call('parse_cash_book_file', { content: b64(csv), filename: 'kasse.csv' }));
const set = (t, k, value) => good(t.call('settings_set', { key: k, value, idempotencyKey: key() }));

test('the same file sent again books nothing, and says which entries stand already', () => {
  const t = world();
  const first = send(t, TWO);
  assert.equal(first.bookedCount, 2);
  const preview = look(t, TWO);
  assert.deepEqual([preview.validCount, preview.errorCount, preview.duplicateCount, preview.wouldBook.length], [0, 0, 2, 0]);
  const again = send(t, TWO);
  assert.equal(again.bookedCount, 0);
  assert.deepEqual(again.skipped, first.booked.map((b) => ({ line: b.line, errors: ['already_in_cash_book'], duplicateOf: b.entryId })));
  assert.equal(t.count('cash_book_entry'), 2);
});

test('only what stands is skipped: a new row, a changed row, a second equal row and a reversed one are booked', () => {
  const t = world();
  const first = send(t, TWO);
  const stamps = '03.03.2026;Briefmarken;;18.50;Porto;Post\n';
  const more = send(t, `${TWO}${stamps}03.03.2026;Briefmarken;;18.50;Porto;Kiosk\n05.03.2026;Briefmarken;;18.50;Porto;Post\n`);
  assert.deepEqual(more.booked.map((b) => b.line), [4, 5, 6]);
  assert.deepEqual(more.skipped.map((s) => s.line), [2, 3]);
  good(t.call('reverse_entry', { entryId: first.booked[0].entryId, date: '2026-03-06', idempotencyKey: key() }));
  assert.equal(send(t, TWO).bookedCount, 1, 'the reversed entry no longer stands');
});

test('two equal rows in one file are two entries', () => {
  const t = world();
  const row = '03.03.2026;Kaffee;;4.50;Porto;Bäckerei\n';
  assert.equal(send(t, `${HEAD}02.03.2026;Wechselgeld;50.00;;Bargeldbezug Bank;Bank\n${row}${row}`).bookedCount, 3);
});

test('cash.import_duplicates: warn books and says so, off says nothing', () => {
  const t = world();
  send(t, TWO);
  set(t, 'cash.import_duplicates', 'warn');
  const warned = send(t, TWO);
  assert.deepEqual(warned.booked.map((b) => b.warnings.includes('already_in_cash_book')), [true, true]);
  set(t, 'cash.import_duplicates', 'off');
  const silent = send(t, TWO);
  assert.equal(silent.bookedCount, 2);
  assert.ok(silent.booked.every((b) => !(b.warnings ?? []).includes('already_in_cash_book')));
});

test('a reversal that was itself reversed leaves the entry standing: the row is not booked again', () => {
  const t = world();
  const entryId = send(t, TWO).booked[0].entryId;
  const undo = (id) => good(t.call('reverse_entry', { entryId: id, idempotencyKey: key() })).reversalId;
  const storno = undo(entryId);
  assert.ok(typeof storno === 'string');
  undo(storno);
  const again = send(t, TWO);
  assert.deepEqual([again.bookedCount, again.skipped[0].duplicateOf], [0, entryId]);
});

test('a row that stands already says that, not that the Kasse would go below zero', () => {
  const t = world();
  set(t, 'cash.negative_balance', 'refuse');
  const [come, gone] = ['02.03.2026;Wechselgeld;18.50;;Bargeldbezug Bank;Beispielbank AG\n', '03.03.2026;Briefmarken;;18.50;Porto;Post\n'];
  const csv = HEAD + come + gone;
  assert.deepEqual([send(t, HEAD + come).bookedCount, send(t, HEAD + gone).bookedCount], [1, 1]);
  assert.equal(look(t, csv).duplicateCount, 2);
  assert.deepEqual(send(t, csv).skipped.map((r) => r.errors), [['already_in_cash_book'], ['already_in_cash_book']]);
  set(t, 'cash.import_duplicates', 'warn');
  assert.deepEqual(send(t, HEAD + gone).skipped.map((r) => [r.errors, typeof r.duplicateOf]), [[['cash_would_go_negative'], 'string']]);
});

test('the VAT code tells two rows apart', () => {
  const t = world();
  // Booked by hand with a VAT code; the row of the file has the one of its Grund.
  const porto = { direction: 'out', amountMinor: 1850, date: '2026-03-03', reasonId: 'porto', text: 'Briefmarken', party: 'Post' };
  good(t.call('book_cash_entry', { ...porto, vatCode: 'VST-M', idempotencyKey: key() }));
  const row = `${HEAD}03.03.2026;Briefmarken;;18.50;Porto;Post\n`;
  assert.equal(send(t, row).bookedCount, 1);
  assert.equal(send(t, row).bookedCount, 0);
});

test('another company’s entry never answers for a row', () => {
  const t = world();
  send(t, TWO);
  const other = t.other();
  assert.equal(send(other, TWO).bookedCount, 2);
});

test('a date after today: booked with a warning, refused or silent as the book says', () => {
  const t = world();
  const book = (date) => t.call('book_cash_entry', { direction: 'in', amountMinor: 900, date, reasonId: 'bankbezug', party: 'Bank', idempotencyKey: key() });
  assert.deepEqual(good(book(t.today)).warnings, []);
  assert.deepEqual(good(book('2029-04-30')).warnings, ['cash_future_date']);
  set(t, 'cash.future_entry', 'refuse');
  const no = book('2029-04-30');
  assert.deepEqual([no.error, no.day, no.today], ['day_in_future', '2029-04-30', t.today]);
  set(t, 'cash.future_entry', 'off');
  assert.deepEqual(good(book('2029-04-30')).warnings, []);
});

test('after midnight and before the day of the Kasse ends, today is no future date', () => {
  const t = world();
  t.deps.clock.now = () => '2026-07-16T23:30:00.000Z'; // 01:30 on 17.07. in Zurich
  set(t, 'cash.day_ends_at', '04:00');
  set(t, 'cash.future_entry', 'refuse');
  const book = (date) => t.call('book_cash_entry', { direction: 'in', amountMinor: 900, date, reasonId: 'bankbezug', party: 'Bank', idempotencyKey: key() });
  assert.deepEqual(good(book('2026-07-17')).warnings, []);
  assert.equal(book('2026-07-18').error, 'day_in_future');
});

test('cash straight onto 1100 or 2000: a warning, or a refusal that names the payment', () => {
  const t = world();
  const book = (direction, number) => t.call('book_cash_entry', { direction, amountMinor: 700, date: '2026-03-02', counterAccountId: t.accId(number), party: 'Beispiel', purpose: 'x', idempotencyKey: key() });
  assert.deepEqual(good(book('in', '1100')).warnings, ['cash_control_account']);
  assert.deepEqual(good(book('out', '2000')).warnings, ['cash_control_account']);
  assert.deepEqual(good(book('in', '1020')).warnings, []);
  set(t, 'cash.control_accounts', 'refuse');
  const no = book('in', '1100');
  assert.deepEqual([no.error, no.role, no.number], ['control_account', 'receivable', '1100']);
  assert.match(no.hint, /record_payment/);
  assert.match(book('out', '1100').hint, /credit note/, 'money going out on 1100 is no customer paying');
  assert.equal(book('out', '2000').role, 'payable');
  assert.equal(t.count('cash_book_entry'), 3, 'a refusal writes nothing');
  set(t, 'cash.control_accounts', 'off');
  assert.deepEqual(good(book('in', '1100')).warnings, []);
});

test('the switch that did nothing is retired, not silently gone', () => {
  const t = world();
  assert.equal(good(t.call('settings_list', {})).settings.some((s) => s.key === 'cash.private_goods'), false);
  assert.equal(t.call('settings_set', { key: 'cash.private_goods', value: true, idempotencyKey: key() }).ok, false);
});
