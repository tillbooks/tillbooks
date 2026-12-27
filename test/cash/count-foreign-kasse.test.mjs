// @ts-nocheck
// The count and the day close of a Kasse in a foreign currency read the Kasse's OWN currency, never the francs of its
// account. Before: EUR 505 booked at 0.95 were expected as 479.75, so a correct count booked a surplus of CHF 25.25 on
// 6700 that did not exist. SYNTHETIC DATA ONLY: every name and figure is invented for this suite.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

const DAY = '2026-07-15';
const NEXT = '2026-07-16';

function world(name = 'Beispiel Grenzladen GmbH', deps = freshDeps()) {
  const { workspaceId, accId } = mintWorkspace(deps, name, `ws-${name}`);
  const h = { ...deps, actor: 'studio' };
  let k = 0;
  const call = (verb, input = {}) => getAction(verb).run(h, { workspaceId, ...input });
  const must = (verb, input = {}) => {
    const r = call(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  const key = () => `k-${(k += 1)}`;
  const set = (s, value) => must('settings_set', { key: s, value, idempotencyKey: key() });
  set('cash.registers', 'several');
  set('cash.foreign_currency', 'on');
  const kasse = must('create_cash_register', { name: 'Euro Laden', currency: 'EUR', idempotencyKey: key() }).register;
  const rate = (r, asOf) => must('record_exchange_rate', { baseCurrency: 'EUR', rate: r, asOf, idempotencyKey: key() });
  const post = (lines, extra = {}) => must('post_entry', { date: DAY, source: 'manual', description: 'Erfunden', idempotencyKey: key(), lines, ...extra });
  /** Euros into the Kasse, booked in euros at a stated rate. */
  const euros = (minor, extra = {}) => post([{ account: kasse.ledgerAccountId, debit: minor }, { account: accId('3200'), credit: minor }], { currency: 'EUR', fxRate: '0.95', ...extra });
  /** Francs on the euro Kasse's account that say nothing of the euros. */
  const francs = (minor, extra = {}) => post([{ account: kasse.ledgerAccountId, debit: minor }, { account: accId('1020'), credit: minor }], extra);
  const count = (countedMinor, extra = {}) => call('record_cash_count', { registerId: kasse.id, day: DAY, countedMinor, idempotencyKey: key(), ...extra });
  const close = (extra = {}) => call('close_cash_day', { registerId: kasse.id, day: DAY, idempotencyKey: key(), ...extra });
  const entries = () => deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n;
  const linesOf = (entryId) =>
    deps.store.db
      .prepare('SELECT a.number, l.currency, l.debit_minor - l.credit_minor AS own, l.base_debit_minor - l.base_credit_minor AS base FROM journal_line l JOIN account a ON a.id = l.account_id WHERE l.entry_id = ? ORDER BY l.rowid')
      .all(entryId)
      .map((l) => [l.number, l.currency, l.own, l.base]);
  const expected = (day = DAY) => must('cash_count_expected', { registerId: kasse.id, day });
  return { deps, workspaceId, accId, kasse, call, must, key, set, rate, post, euros, francs, count, close, entries, linesOf, expected };
}

test('EUR 505 booked at 0.95 are expected as EUR 505: a correct count books nothing', () => {
  const t = world();
  t.euros(50_500);
  assert.deepEqual([t.expected().expectedMinor, t.expected().currency], [50_500, 'EUR']);
  const before = t.entries();
  const r = t.count(50_500);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.count.expectedMinor, r.count.differenceMinor, r.count.differenceEntryId], [50_500, 0, null]);
  assert.equal(t.entries(), before, 'no surplus that does not exist');
});

test('the day close carries the euros, and the cash book agrees with it', () => {
  const t = world();
  t.euros(50_500, { date: '2026-07-14' });
  t.euros(10_000);
  t.post([{ account: t.accId('6570'), debit: 2_000 }, { account: t.kasse.ledgerAccountId, credit: 2_000 }], { currency: 'EUR', fxRate: '0.96' });
  const r = t.close({ countedMinor: 58_500 });
  assert.equal(r.ok, true, JSON.stringify(r));
  const z = r.report;
  assert.deepEqual([z.openingMinor, z.cashInMinor, z.cashOutMinor, z.expectedMinor, z.differenceMinor, z.afterCountMinor], [50_500, 10_000, 2_000, 58_500, 0, 0]);
  const book = t.must('cash_book', { registerId: t.kasse.id, from: DAY, to: DAY });
  assert.deepEqual([book.openingMinor, book.totalInMinor, book.totalOutMinor, book.closingMinor], [50_500, 10_000, 2_000, 58_500]);
});

test('a real difference is booked in euros at the rate of the day, and without a rate it is refused', () => {
  const t = world();
  t.euros(50_500);
  const before = t.entries();
  assert.equal(t.count(50_000).error, 'needs_fx_rate');
  assert.equal(t.entries(), before);
  t.rate('0.94', DAY);
  const r = t.count(50_000);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.count.differenceMinor, -500);
  assert.deepEqual(t.linesOf(r.count.differenceEntryId), [['6700', 'EUR', 500, 470], [t.kasse.ledgerAccountNumber, 'EUR', -500, -470]]);
  assert.equal(t.expected().expectedMinor, 50_000, 'the Kasse now stands at what was counted');
});

test('euros taken at the till and booked in francs by the takings are euros of the Kasse, and so is their storno', () => {
  const t = world();
  t.set('cash.foreign_tender', 'eur');
  const takings = t.must('post_cash_takings', {
    day: DAY,
    lines: [{ rate: 8.1, grossMinor: 10_810 }],
    tenders: [{ tender: 'cash', currency: 'EUR', foreignMinor: 5_000 }, { tender: 'cash', amountMinor: 6_060 }],
    fxRate: '0.95',
    idempotencyKey: t.key(),
  });
  assert.equal(t.expected().expectedMinor, 5_000);
  const book = t.must('cash_book', { registerId: t.kasse.id, from: DAY, to: DAY });
  assert.deepEqual([book.closingMinor, book.rows.length, book.rows[0].inMinor], [5_000, 1, 5_000]);
  assert.equal(t.count(5_000).count.differenceMinor, 0);
  t.must('reverse_entry', { entryId: takings.entryId, date: NEXT, idempotencyKey: t.key() });
  assert.deepEqual([t.expected(DAY).expectedMinor, t.expected(NEXT).expectedMinor], [5_000, 0]);
});

test('francs on the euro Kasse that name no euros: no difference is booked on a guess', () => {
  const t = world();
  t.rate('0.95', DAY);
  // The bank line that bought EUR 505, booked in francs only: the drawer holds 505, the books know of no euro.
  const bank = t.francs(47_975);
  const e = t.expected();
  assert.deepEqual([e.expectedMinor, e.unstated], [0, { netBaseMinor: 47_975, baseCurrency: 'CHF', entryIds: [bank.entryId] }]);
  const before = t.entries();
  const r = t.count(50_500);
  assert.deepEqual([r.error, r.field, r.netBaseMinor, r.entryIds, r.differenceMinor], ['cash_currency_unstated', 'overrideReason', 47_975, [bank.entryId], 50_500]);
  assert.equal(t.close({ countedMinor: 50_500 }).error, 'cash_currency_unstated');
  assert.equal(t.entries(), before, 'nothing booked');
  // The remedy the refusal names: reverse, book in euros, count again.
  t.must('reverse_entry', { entryId: bank.entryId, date: DAY, idempotencyKey: t.key() });
  t.euros(50_500);
  assert.equal(t.expected().unstated, undefined);
  assert.equal(t.count(50_500).count.differenceMinor, 0);
});

test('a difference that is real all the same goes through with overrideReason, stored and audited', () => {
  const t = world();
  t.rate('0.94', DAY);
  t.euros(50_500);
  t.francs(300); // an exchange difference a person booked by hand
  assert.equal(t.count(50_500).ok, true, 'a count that agrees asks nothing');
  assert.equal(t.count(50_000).error, 'cash_currency_unstated');
  const r = t.count(50_000, { reason: 'Rückgeld falsch', overrideReason: 'Kursdifferenz von Hand gebucht' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.count.reason, 'Rückgeld falsch; Kursdifferenz von Hand gebucht');
  assert.equal(t.linesOf(r.count.differenceEntryId)[0][2], 500);
  const audited = t.deps.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action = 'cash.currency_unstated_override'").get(t.workspaceId, r.count.id).n;
  assert.equal(audited, 1);
});

test('the revaluation at period end moves francs only: the count neither expects it nor asks about it', () => {
  const t = world();
  t.euros(50_500, { date: '2026-06-10' });
  t.rate('0.90', '2026-06-30');
  t.must('post_fx_revaluation', { periodEnd: '2026-06-30', idempotencyKey: t.key() });
  assert.deepEqual([t.expected('2026-06-30').expectedMinor, t.expected('2026-06-30').unstated], [50_500, undefined]);
  assert.deepEqual([t.expected(DAY).expectedMinor, t.expected(DAY).unstated], [50_500, undefined]);
});

/** Francs onto the Kasse's account against 6700 (`base` signed: positive onto the Kasse). */
const moveOnKasse = (t, base) => {
  const [up, down] = base > 0 ? ['debit', 'credit'] : ['credit', 'debit'];
  return [{ account: t.kasse.ledgerAccountId, [up]: Math.abs(base) }, { account: t.accId('6700'), [down]: Math.abs(base) }];
};

/** What the engine did before the repair, row by row: the francs as Soll, the gap booked in francs on 6700. */
function falseCount(t, countedMinor, francsMinor, day = DAY, lines = moveOnKasse) {
  const diff = countedMinor - francsMinor;
  const entry = t.post(lines(t, diff), { date: day });
  const id = `old-${day}`;
  t.deps.store.db
    .prepare(`INSERT INTO cash_count (id, workspace_id, register_id, business_day, counted_at, counted_minor, expected_minor, difference_minor, surplus_as_sale, difference_entry_id, created_by)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'studio')`)
    .run(id, t.workspaceId, t.kasse.id, day, `${day}T18:00:00.000Z`, countedMinor, francsMinor, diff, entry.entryId);
  return { id, entryId: entry.entryId };
}

test('a book that already booked the false surplus is told, keeps its rows, and a person reverses it', () => {
  const t = world();
  t.euros(50_500);
  const old = falseCount(t, 50_500, 47_975);
  const said = t.must('cash_differences', { year: '2026' });
  assert.equal(said.wrongCurrency.length, 1);
  const w = said.wrongCurrency[0];
  assert.deepEqual([w.countId, w.entryId, w.currency, w.bookedBaseMinor, w.act.verb, w.act.countId], [old.id, old.entryId, 'EUR', 2_525, 'reverse_cash_count', old.id]);
  assert.deepEqual([said.surplusMinor, said.totalsCurrency, said.differences[0].currency], [2_525, 'CHF', 'CHF']);
  const before = t.entries();
  t.must('cash_count_expected', { registerId: t.kasse.id, day: DAY });
  assert.equal(t.count(50_500).ok, true, 'the count itself is right again');
  assert.equal(t.entries(), before, 'nothing is ever reversed by itself');
  // Newest first, each time the act the engine names, until the false one is gone; then the day is counted again.
  for (let i = 0; i < 5; i += 1) {
    const act = t.must('cash_differences', { year: '2026' }).wrongCurrency[0]?.act;
    if (act === undefined) break;
    t.must(act.verb, { countId: act.countId, reason: 'Euro mit Franken verglichen', idempotencyKey: t.key() });
  }
  assert.equal(t.count(50_500).count.differenceMinor, 0);
  const after = t.must('cash_differences', { year: '2026' });
  assert.deepEqual([after.wrongCurrency, after.surplusMinor], [[], 0]);
  assert.equal(t.expected().unstated, undefined);
  const francsOn6700 = t.deps.store.db
    .prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?")
    .get(t.workspaceId, t.accId('6700')).n;
  assert.equal(francsOn6700, 0);
});

test('the totals of the year are francs over Kassen in two currencies, and the reason threshold is Rappen', () => {
  const t = world();
  t.rate('0.94', DAY);
  t.euros(50_500);
  t.set('cash.difference_reason_above_minor', 480);
  const r = t.count(50_000);
  assert.equal(r.ok, true, 'EUR 5.00 are CHF 4.70, under the threshold of CHF 4.80');
  t.set('cash.difference_reason_above_minor', 0);
  t.must('record_cash_count', { registerId: 'default', day: DAY, countedMinor: 300, idempotencyKey: t.key() });
  const y = t.must('cash_differences', { year: '2026' });
  assert.deepEqual([y.shortfallMinor, y.surplusMinor, y.totalsCurrency], [-470, 300, 'CHF']);
  assert.deepEqual(y.differences.map((d) => [d.currency, d.differenceMinor, d.bookedBaseMinor]).sort(), [['CHF', 300, 300], ['EUR', -500, -470]]);
});

test('the Z report names its currency, its PDF and CSV too; the VAT of euro sales stands in francs', () => {
  const t = world();
  t.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, asOf: '2026-01-01', idempotencyKey: t.key() });
  t.post(
    [
      { account: t.kasse.ledgerAccountId, debit: 10_810 },
      { account: t.accId('3200'), credit: 10_000, taxCode: 'UST81', taxAmount: 810 },
      { account: t.accId('2200'), credit: 810 },
    ],
    { currency: 'EUR', fxRate: '0.95' },
  );
  const z = t.close({ countedMinor: 10_810 });
  assert.equal(z.ok, true, JSON.stringify(z));
  assert.deepEqual([z.report.currency, z.report.takingsCurrency, z.report.cashInMinor], ['EUR', 'CHF', 10_810]);
  assert.deepEqual(z.report.takingsByRate, [{ taxCode: 'UST81', baseMinor: 9_500, taxMinor: 770, grossMinor: 10_270 }]);
  assert.match(t.must('cash_z_report', { registerId: t.kasse.id, day: DAY, format: 'csv' }).content, /head,currency,EUR\nhead,takings_currency,CHF/);
  const pdf = Buffer.from(t.must('cash_z_report', { registerId: t.kasse.id, day: DAY, format: 'pdf' }).contentBase64, 'base64').toString('latin1');
  assert.match(pdf, /EUR/);
  // A franc Kasse's report has no new field.
  t.must('record_cash_count', { registerId: 'default', day: DAY, countedMinor: 0, idempotencyKey: t.key() });
  const chf = t.must('close_cash_day', { registerId: 'default', day: DAY, idempotencyKey: t.key() });
  assert.equal('currency' in chf.report, false);
});

test('one replay books once, and another workspace neither sees nor moves the Kasse', () => {
  const t = world();
  const other = world('Beispiel Nachbar GmbH', t.deps);
  t.rate('0.94', DAY);
  t.euros(50_500);
  other.euros(7_700);
  const input = { registerId: t.kasse.id, day: DAY, countedMinor: 50_000, idempotencyKey: 'same' };
  const a = t.must('record_cash_count', input);
  const n = t.entries();
  assert.deepEqual(t.call('record_cash_count', input), a);
  assert.equal(t.entries(), n);
  assert.equal(other.expected().expectedMinor, 7_700);
  assert.equal(other.call('cash_count_expected', { registerId: t.kasse.id, day: DAY }).error, 'register_not_found');
  assert.deepEqual(other.must('cash_differences', { year: '2026' }).differences, []);
});

/** What stands on an account, in francs. */
const francsOn = (t, number) =>
  t.deps.store.db
    .prepare("SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ?")
    .get(t.workspaceId, t.accId(number)).n;
const wrong = (t, year) => t.must('cash_differences', { year }).wrongCurrency;
const pdfText = (r) => Buffer.from(r.contentBase64, 'base64').toString('latin1');

test('false differences that cancel on the account are each named, in their own year', () => {
  const t = world();
  t.euros(100_000, { date: '2025-12-30' });
  const up = falseCount(t, 100_000, 95_000, '2025-12-31');
  t.post([{ account: t.accId('6570'), debit: 100_000 }, { account: t.kasse.ledgerAccountId, credit: 100_000 }], { currency: 'EUR', fxRate: '0.95', date: '2026-02-09' });
  const down = falseCount(t, 0, 5_000, '2026-02-10');
  assert.equal(t.expected().unstated, undefined, 'the account itself holds no unexplained franc');
  assert.deepEqual(wrong(t, '2025').map((w) => [w.countId, w.bookedBaseMinor]), [[up.id, 5_000]]);
  assert.deepEqual(wrong(t, '2026').map((w) => [w.countId, w.bookedBaseMinor]), [[down.id, -5_000]]);
  // Reversing one leaves the other.
  t.must('reverse_cash_count', { countId: down.id, reason: 'Euro mit Franken verglichen', idempotencyKey: t.key() });
  assert.deepEqual([wrong(t, '2026'), wrong(t, '2025').length], [[], 1]);
});

test('a false difference in a locked month: the lock is said at once, and the count stays named', () => {
  const t = world();
  t.euros(50_500, { date: '2025-12-30' });
  const old = falseCount(t, 50_500, 47_975, '2025-12-31');
  t.francs(9_500, { date: '2026-01-05' });
  assert.equal(t.count(50_500).ok, true);
  t.must('lock_period', { period: '2025-12', kind: 'hard', idempotencyKey: t.key() });
  const [w] = wrong(t, '2025');
  assert.deepEqual(w, { registerId: t.kasse.id, currency: 'EUR', countId: old.id, businessDay: '2025-12-31', entryId: old.entryId, bookedBaseMinor: 2_525, actBlocked: 'period_locked' }, 'the right count of 2026 is not offered for reversal');
  assert.equal(t.call('reverse_cash_count', { countId: old.id, reason: 'Euro mit Franken verglichen', idempotencyKey: t.key() }).ok, false);
  assert.equal(francsOn(t, '6700'), -2_525);
});

test('only the reversal of the count settles it, never another entry, and it brings the accounts to zero once', () => {
  const t = world();
  t.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, asOf: '2026-01-01', idempotencyKey: t.key() });
  t.euros(50_500, { date: '2026-06-01' });
  const accounts = ['6700', '3200', '2200', t.kasse.ledgerAccountNumber];
  const now = () => accounts.map((n) => francsOn(t, n));
  const clean = now();
  const plain = falseCount(t, 50_500, 47_975, '2026-06-02');
  const taxed = falseCount(t, 50_500, 47_975, '2026-06-03', (w, diff) => [
    { account: w.kasse.ledgerAccountId, debit: diff },
    { account: w.accId('3200'), credit: diff - 189, taxCode: 'UST81', taxAmount: 189 },
    { account: w.accId('2200'), credit: 189 },
  ]);
  const named = () => wrong(t, '2026').map((w) => w.countId).sort();
  const both = [plain.id, taxed.id].sort();
  // The same francs go to the bank, with and without the count's id on the entry: no difference is settled by that.
  const deposit = t.francs(2_525, { date: NEXT, ref: plain.id });
  assert.deepEqual(named(), both);
  t.must('reverse_entry', { entryId: deposit.entryId, date: NEXT, idempotencyKey: t.key() });
  assert.deepEqual(named(), both);
  // Each time the act the engine names.
  const back = [];
  for (let i = 0; i < 5; i += 1) {
    const act = wrong(t, '2026')[0]?.act;
    if (act === undefined) break;
    back.push(act.countId);
    t.must(act.verb, { countId: act.countId, reason: 'Euro mit Franken verglichen', idempotencyKey: t.key() });
  }
  assert.deepEqual([back, named(), now()], [[taxed.id, plain.id], [], clean]);
  // Once: a second reversal is refused and moves nothing.
  const n = t.entries();
  for (const c of [plain, taxed]) assert.equal(t.call('reverse_cash_count', { countId: c.id, reason: 'nochmals', idempotencyKey: t.key() }).ok, false);
  assert.deepEqual([t.entries(), now()], [n, clean]);
});

test('a blind count of a euro Kasse is refused without a figure, in every refusal, until a count stands', () => {
  const t = world();
  t.set('cash.blind_count', true);
  t.euros(50_500);
  const silent = (r, error) => {
    assert.equal(r.error, error, JSON.stringify(r));
    assert.doesNotMatch(JSON.stringify(r), /differenceMinor|netBaseMinor|expectedMinor|50500|50_500/);
  };
  silent(t.count(0), 'needs_fx_rate');
  silent(t.close({ countedMinor: 0 }), 'needs_fx_rate');
  silent(t.count(0, { surplusAsSale: { reason: 'Verkauf' } }), 'shortfall_never_vat');
  t.rate('0.94', DAY);
  t.set('cash.difference_reason_above_minor', 100);
  silent(t.count(0), 'reason_required');
  const bank = t.francs(300);
  const r = t.count(0);
  silent(r, 'cash_currency_unstated');
  assert.deepEqual(r.entryIds, [bank.entryId], 'what to put right is still named');
  assert.equal(t.count(50_500).ok, true);
  assert.equal(t.count(0).differenceMinor, -50_500, 'once a count stands the figure is said');
});

test('the protocol, the dossier and its Z line of an old false count say that Soll and difference are francs', () => {
  const t = world();
  t.set('cash.year_dossier', true);
  t.euros(50_500);
  const old = falseCount(t, 50_500, 47_975);
  const z = { zNumber: 1, zSeries: 'all', registerId: t.kasse.id, registerName: 'Euro Laden', ledgerAccountNumber: t.kasse.ledgerAccountNumber, businessDay: DAY, openingMinor: 0, cashInMinor: 47_975, cashOutMinor: 0, expectedMinor: 47_975, countedMinor: 50_500, differenceMinor: 2_525, countId: old.id, takingsByTender: [], takingsByRate: [], voids: 0, reopenOf: null, reopenReason: null, closedAt: `${DAY}T18:00:00.000Z`, closedBy: 'studio' };
  t.deps.store.db
    .prepare("INSERT INTO cash_day_event (id, workspace_id, register_id, business_day, action, z_number, z_series, z_json, at, actor) VALUES ('old-z', ?, ?, ?, 'close', 1, 'all', ?, ?, 'studio')")
    .run(t.workspaceId, t.kasse.id, DAY, JSON.stringify(z), `${DAY}T18:00:00.000Z`);
  const said = pdfText(t.must('cash_count_protocol', { countId: old.id }));
  assert.match(said, /Soll\S*: +479\.75 +CHF/);
  assert.match(said, /Differenz: +25\.25 +CHF/);
  assert.match(said, /Ist\S*: +505\.00 +EUR/);
  const dossier = pdfText(t.must('cash_year_dossier', { registerId: t.kasse.id, year: '2026' }));
  assert.equal(dossier.match(/in CHF verglichen/g).length, 2, 'the count line and the Z line');
  // A count of today compares euros with euros and carries no such word.
  const u = world('Beispiel Neu GmbH');
  u.set('cash.year_dossier', true);
  u.euros(50_500);
  const c = u.close({ countedMinor: 50_500 });
  assert.equal(c.ok, true, JSON.stringify(c));
  assert.doesNotMatch(pdfText(u.must('cash_count_protocol', { countId: c.report.countId })), /CHF/);
  assert.doesNotMatch(pdfText(u.must('cash_year_dossier', { registerId: u.kasse.id, year: '2026' })), /verglichen/);
});

test('takings in euros leave nothing unexplained, and only the euro tender counts as euros', () => {
  const t = world();
  t.set('cash.foreign_tender', 'eur');
  t.rate('0.94', DAY);
  const takings = t.must('post_cash_takings', {
    day: DAY,
    lines: [{ rate: 8.1, grossMinor: 10_810 }],
    tenders: [{ tender: 'cash', currency: 'EUR', foreignMinor: 5_000 }, { tender: 'cash', amountMinor: 6_060 }],
    fxRate: '0.95',
    idempotencyKey: t.key(),
  });
  assert.equal(t.expected().unstated, undefined);
  const r = t.count(4_900);
  assert.deepEqual([r.ok, r.count?.differenceMinor], [true, -100], 'a real difference after takings is booked, not refused');
  // A storno of the storno puts the euros back.
  const storno = t.must('reverse_entry', { entryId: takings.entryId, date: NEXT, idempotencyKey: t.key() });
  t.must('reverse_entry', { entryId: storno.reversalId, date: NEXT, idempotencyKey: t.key() });
  assert.deepEqual([t.expected(NEXT).expectedMinor, t.expected(NEXT).unstated], [4_900, undefined]);
});

test('a back-dated count books nothing: it asks for no rate and no word on the francs', () => {
  const t = world();
  t.euros(50_500, { date: '2026-07-10' });
  assert.equal(t.count(50_500).ok, true);
  t.francs(300, { date: '2026-07-10' });
  t.set('cash.backdated_count', 'allow_with_reason');
  const r = t.count(50_000, { day: '2026-07-12', overrideReason: 'Zettel gefunden' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual([r.count.differenceMinor, r.count.differenceEntryId], [-500, null]);
  const overrides = t.deps.store.db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND entity_id = ? AND action LIKE 'cash.%override'").all(t.workspaceId, r.count.id);
  assert.deepEqual(overrides.map((o) => o.action), ['cash.backdated_count_override'], 'nobody overrode the francs');
});

test('what moves after the count stands in the Z report in euros', () => {
  const t = world();
  t.euros(50_500);
  assert.equal(t.count(50_500).ok, true);
  t.euros(1_000);
  const z = t.close();
  assert.equal(z.ok, true, JSON.stringify(z));
  assert.equal(z.report.afterCountMinor, 1_000);
});
