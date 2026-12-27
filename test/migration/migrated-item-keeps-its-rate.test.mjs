/**
 * G21 US-G21.9: an open item in a foreign currency taken over from the old system stands at the rate it was taken
 * over at. What must BITE: no setting, no later rate and no correction moves its francs on the list or in a payment; the
 * rate cannot be corrected while the item carries it; a book from before generation 53 comes to the francs of the import, or keeps the figure it showed; an item
 * whose rate nobody can tell is never cleared one to one. Invented companies and rates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { DATA_MIGRATIONS } from '../../dist/core/store/migrations.js';
import { call } from '../konzern/fixture.mjs';
import { groupKey, k2World, STUDIO } from '../konzern/k2-fixture.mjs';
import { c, eurBook } from '../support/fx-year-end.mjs';

let n = 0;
const key = () => `m-${(n += 1)}`;
const windowOf = (b, value) => b.must('settings_set', { key: 'fx.rate_max_age_days', value, idempotencyKey: key() });
const listed = (b) => {
  const r = b.must('list_open_items', { asOf: '2026-01-05' });
  return [r.workspaceBaseTotalOpenMinor, r.reconciled];
};
const keptRate = (b, id) => b.db.prepare('SELECT migrated_fx_rate FROM document WHERE id = ?').pluck().get(id);
const otherSource = (b, rate) => b.must('record_exchange_rate', { baseCurrency: 'EUR', rate, asOf: '2025-12-20', source: 'rate_api', method: 'daily', idempotencyKey: key() });
const receivable = (b, day) =>
  b.db
    .prepare(
      `SELECT l.base_credit_minor FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND e.date = ? AND a.number = '1100'`,
    )
    .pluck()
    .all(b.workspaceId, day);
const paid = (b, id) => {
  b.goTo('2026-02-02');
  b.rate('0.9300', '2026-02-02');
  b.payIn('2026-02-02', 1000, [{ documentId: id, amountMinor: c(1000) }]);
  return receivable(b, '2026-02-02');
};

for (const [name, change] of [
  ['a narrower window', (b) => windowOf(b, 0)],
  ['a wider window', (b) => windowOf(b, 31)],
  ['a rate recorded later for its very day, from another source', (b) => b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.90', asOf: '2025-12-20', source: 'rate_api', method: 'daily', idempotencyKey: key() })],
]) {
  test(`${name} moves no franc of a migrated open item, on the list or in its payment`, () => {
    const b = eurBook();
    const id = b.migratedInvoice(1000, { openingInEuro: false });
    assert.equal(keptRate(b, id), '0.95');
    assert.deepEqual(listed(b), [c(950), true]);
    change(b);
    assert.deepEqual(listed(b), [c(950), true]);
    assert.deepEqual(paid(b, id), [c(950)]);
    assert.deepEqual([b.must('list_open_items', { asOf: '2026-02-02' }).workspaceBaseTotalOpenMinor, b.must('list_open_items', { asOf: '2026-02-02' }).reconciled], [0, true]);
  });
}

test('a rate an open item was taken over at counts as used and is not corrected', () => {
  const b = eurBook();
  b.migratedInvoice(1000, { openingInEuro: false });
  const [rate] = b.must('list_exchange_rates', {}).rates;
  const r = b.call('exchange_rate_correct', { rateId: rate.id, rate: '0.80', idempotencyKey: key() });
  assert.deepEqual([r.error, r.usedBy], ['rate_in_use', 'document']);
});

test('the import takes no rate older than seven days, whatever the company allows a booking', () => {
  const b = eurBook();
  b.goTo('2026-01-05');
  windowOf(b, 31);
  b.rate('0.9500', '2025-12-01');
  const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
  b.post('2026-01-01', '1100', '2800', 950);
  const r = b.call('import_open_items', {
    planId,
    side: 'ar',
    rows: [{ contactId: b.cust, number: 'ALT-1', issueDate: '2025-12-20', dueDate: '2026-01-20', currency: 'EUR', lines: [{ description: 'Alt', netMinor: c(1000), taxMinor: 0 }] }],
  });
  assert.match(JSON.stringify(r), /needs_fx_rate/);
  assert.equal(b.db.prepare("SELECT COUNT(*) FROM document WHERE origin = 'migrated'").pluck().get(), 0);
});

/** A book from before generation 53, its rates as `spoil` left them. `restored`: from a backup, which carries no answers of calls. */
function before53({ spoil = () => {}, restored = false, paidMinor = 0 } = {}) {
  const b = eurBook();
  const id = b.migratedInvoice(1000, { openingInEuro: false });
  if (paidMinor > 0) {
    b.goTo('2026-02-02');
    b.rate('0.9300', '2026-02-02');
    b.payIn('2026-02-02', paidMinor / 100, [{ documentId: id, amountMinor: paidMinor }]);
  }
  b.db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  spoil(b);
  if (restored) b.db.prepare('DELETE FROM idempotency').run();
  return { b, id };
}
const upgrade = (b) => DATA_MIGRATIONS.find((m) => m.generation === 53).apply(b.db);
const rateRow = (b, set) => assert.equal(b.db.prepare(`UPDATE exchange_rate SET ${set} WHERE as_of = '2025-12-20'`).run().changes, 1);
const noRate = (b) => b.db.prepare("DELETE FROM exchange_rate WHERE as_of = '2025-12-20'").run();

test('generation 53: an item comes to the francs its import answered, whatever happened to the rate since', () => {
  for (const [name, spoil] of [
    ['nothing', () => {}],
    ['taken back', noRate],
    ['corrected', (b) => rateRow(b, "rate = '0.8', rate_scaled = 800000000000")],
    ['an average of the month before', (b) => rateRow(b, "as_of = '2025-11-28', method = 'monthly_avg'")],
  ]) {
    const { b, id } = before53({ spoil });
    const native = b.invoice('2026-01-05', 100, 'CHF');
    upgrade(b);
    assert.deepEqual([keptRate(b, id), keptRate(b, native)], ['0.95', null], name);
    b.db.prepare("UPDATE document SET migrated_fx_rate = '0.9' WHERE id = ?").run(id);
    upgrade(b);
    assert.equal(keptRate(b, id), '0.9', 'a kept rate is never written again');
  }
});

test('generation 53: part paid before, the rate taken back: the rest clears 1100 whatever is recorded later', () => {
  for (const paidMinor of [c(500), 1001]) {
    const { b, id } = before53({ paidMinor, spoil: noRate });
    upgrade(b);
    assert.equal(keptRate(b, id), '0.95');
    otherSource(b, '0.80');
    b.payIn('2026-02-02', (c(1000) - paidMinor) / 100, [{ documentId: id, amountMinor: c(1000) - paidMinor }]);
    const r = b.must('list_open_items', { asOf: '2026-02-02' });
    assert.deepEqual([r.workspaceBaseTotalOpenMinor, r.reconciled, receivable(b, '2026-02-02').reduce((x, y) => x + y)], [0, true, c(950)]);
  }
});

test('generation 53, a restored book, part paid and the rate taken back: no rate is guessed from the payment, and the recorded one clears 1100', () => {
  const { b, id } = before53({ paidMinor: 1001, spoil: noRate, restored: true });
  upgrade(b);
  assert.equal(keptRate(b, id), null);
  b.rate('0.9500', '2025-12-20');
  b.payIn('2026-02-02', 989.99, [{ documentId: id, amountMinor: 98_999 }]);
  assert.deepEqual([keptRate(b, id), receivable(b, '2026-02-02').reduce((x, y) => x + y)], ['0.95', c(950)]);
});

test('generation 53: an import that did not agree with 1100 keeps the figure shown, its rate may have been put right since', () => {
  const untied = (b) => b.db.prepare(`UPDATE idempotency SET result_json = replace(result_json, '"status":"passed"', '"status":"failed"') WHERE verb = 'import_open_items'`).run();
  const right = before53({ spoil: (b) => (untied(b), rateRow(b, "rate = '0.8', rate_scaled = 800000000000")) });
  upgrade(right.b);
  assert.equal(keptRate(right.b, right.id), '0.8');
  const gone = before53({ spoil: (b) => (untied(b), noRate(b)) });
  upgrade(gone.b);
  assert.equal(keptRate(gone.b, gone.id), '0.95', 'and its own answer where no rate is left');
});

/** Two items of EUR 1000 taken over in two calls, 1100 opened with both; `between` runs after the first call. */
function twoCalls(first, between = () => {}) {
  const b = eurBook();
  b.goTo('2026-01-05');
  b.rate(first, '2025-12-20');
  const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
  b.post('2026-01-01', '1100', '2800', 1900);
  const take = (number) =>
    b.must('import_open_items', { planId, side: 'ar', rows: [{ contactId: b.cust, number, issueDate: '2025-12-20', dueDate: '2026-01-20', currency: 'EUR', lines: [{ description: 'Alt', netMinor: c(1000), taxMinor: 0 }] }] });
  const one = take('ALT-1');
  between(b);
  const two = take('ALT-2');
  assert.deepEqual([one.control.status, two.control.status], ['failed', 'passed']);
  return { b, ids: [one, two].map((r) => r.imported[0].documentId) };
}

test('generation 53: a list taken over in two calls is proven by the last one, unless a slip was put right between them', () => {
  const plain = twoCalls('0.9500');
  plain.b.db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  otherSource(plain.b, '0.80');
  upgrade(plain.b);
  assert.deepEqual(plain.ids.map((id) => keptRate(plain.b, id)), ['0.95', '0.95']);

  // As the old build let it: the first call at 0.59, the rate corrected, the first item then read at 0.95.
  const slip = twoCalls('0.5900', (b) => {
    rateRow(b, "rate = '0.95', rate_scaled = 950000000000");
    b.db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  });
  slip.b.db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  upgrade(slip.b);
  assert.deepEqual(slip.ids.map((id) => keptRate(slip.b, id)), ['0.95', '0.95'], 'the francs of the slip prove nothing');
});

test('generation 53: an import that agreed proves its own items, with a native invoice open beside them', () => {
  const b = eurBook();
  b.invoice('2026-01-01', 300, 'CHF');
  const id = b.migratedInvoice(1000, { openingInEuro: false });
  const answer = JSON.parse(b.db.prepare("SELECT result_json FROM idempotency WHERE verb = 'import_open_items'").pluck().get());
  assert.equal(answer.control.status, 'passed');
  assert.ok(answer.control.migratedOpenMinor > c(950), 'the native invoice is in what was compared');
  b.db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  otherSource(b, '0.80');
  upgrade(b);
  assert.equal(keptRate(b, id), '0.95');
});

test('generation 53 keeps the rate on file to its last digit where it gives the very francs of the import', () => {
  const { b, id } = before53({ spoil: (x) => {
    x.db.prepare("UPDATE document SET total_minor = 1001 WHERE origin = 'migrated'").run();
    x.db.prepare(`UPDATE idempotency SET result_json = replace(result_json, '"openBaseMinor":95000', '"openBaseMinor":945')`).run();
    rateRow(x, "rate = '0.9437', rate_scaled = 943700000000");
  } });
  upgrade(b);
  assert.equal(keptRate(b, id), '0.9437');
});

test("generation 53 reads the answer of a migration step too, and never another company's", () => {
  const { b, id } = before53({ spoil: noRate });
  b.db.prepare("UPDATE idempotency SET verb = 'migration_commit_step>import_open_items' WHERE verb = 'import_open_items'").run();
  const answer = b.db.prepare("SELECT result_json FROM idempotency WHERE verb LIKE '%import_open_items'").pluck().get();
  const other = eurBook({ beside: b });
  b.db
    .prepare("INSERT INTO idempotency (workspace_id, key, verb, result_json, created_at) VALUES (?, 'theirs', 'import_open_items', ?, '2026-01-05T00:00:00.000Z')")
    .run(other.workspaceId, answer.replace('"openBaseMinor":95000', '"openBaseMinor":70000'));
  upgrade(b);
  assert.equal(keptRate(b, id), '0.95');
  b.db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  b.db.prepare('DELETE FROM idempotency WHERE workspace_id = ?').run(b.workspaceId);
  upgrade(b);
  assert.equal(keptRate(b, id), null);
});

test('a wrong rate at the import: the item is cancelled, the rate corrected, the item taken over again', () => {
  const b = eurBook();
  b.goTo('2026-01-05');
  b.rate('0.5900', '2025-12-20');
  const { planId } = b.must('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-01-01' });
  b.post('2026-01-01', '1100', '2800', 950);
  const take = (number) =>
    b.must('import_open_items', { planId, side: 'ar', rows: [{ contactId: b.cust, number, issueDate: '2025-12-20', dueDate: '2026-01-20', currency: 'EUR', lines: [{ description: 'Alt', netMinor: c(1000), taxMinor: 0 }] }] }).imported[0].documentId;
  const id = take('ALT-1');
  const [rate] = b.must('list_exchange_rates', {}).rates;
  const correct = () => b.call('exchange_rate_correct', { rateId: rate.id, rate: '0.95' });
  assert.match(correct().reason, /cancel that open item/);
  b.must('transition_document', { documentId: id, to: 'cancelled' });
  assert.equal(correct().ok, true);
  take('ALT-1b');
  assert.deepEqual(listed(b), [c(950), true]);
});

test('generation 53, a restored book: the figure stays as shown, by the rule of that time', () => {
  for (const [name, set, wanted] of [
    ['the rate of the day', "source = 'manual'", '0.95'],
    ['an average of its month', "as_of = '2025-12-15', method = 'monthly_avg'", '0.95'],
    ['a rate of another day', "rate = '0.8', rate_scaled = 800000000000", '0.8'],
    ['eight days old', "as_of = '2025-12-12'", null],
    ['an average, more than seven days old, of another month', "as_of = '2025-11-01', method = 'monthly_avg'", null],
  ]) {
    const { b, id } = before53({ spoil: (x) => rateRow(x, set), restored: true });
    upgrade(b);
    assert.equal(keptRate(b, id), wanted, name);
  }
  const edge = eurBook();
  edge.goTo('2026-01-05');
  edge.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9500', asOf: '2025-11-28', source: 'manual', method: 'monthly_avg' });
  assert.equal(edge.call('get_exchange_rate', { currency: 'EUR', date: '2025-12-03' }).error, 'needs_fx_rate', 'a booking of today takes no average of another month');
  const { b, id } = before53({ restored: true, spoil: (x) => (rateRow(x, "as_of = '2025-11-28', method = 'monthly_avg'"), x.db.prepare("UPDATE document SET issue_date = '2025-12-03' WHERE origin = 'migrated'").run()) });
  upgrade(b);
  assert.equal(keptRate(b, id), '0.95', 'an old item keeps the one it was valued at');
  const other = before53({ restored: true, spoil: (x) => (rateRow(x, "method = 'daily'"), x.db.prepare("INSERT INTO fx_method_election (workspace_id, tax_period, method, created_at) SELECT id, '2025', 'monthly_avg', created_at FROM workspace").run()) });
  upgrade(other.b);
  assert.equal(keptRate(other.b, other.id), null, 'a basis that year did not elect valued nothing');
});

test('an item whose rate nobody can tell is not cleared one to one: the payment is refused until its rate is recorded', () => {
  const b = eurBook();
  const id = b.migratedInvoice(1000, { openingInEuro: false });
  b.db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  b.db.prepare("DELETE FROM exchange_rate WHERE as_of = '2025-12-20'").run();
  assert.equal(listed(b)[1], false, 'the control account shows the gap');
  b.goTo('2026-02-02');
  b.rate('0.9300', '2026-02-02');
  const pay = () => b.call('record_payment', { direction: 'incoming', date: '2026-02-02', currency: 'EUR', amountMinor: c(1000), bankAccountId: b.acc('1025'), counterpartyKind: 'customer', counterpartyId: b.cust, allocations: [{ documentId: id, amountMinor: c(1000) }], intent: 'post_payment', idempotencyKey: key() });
  const r = pay();
  assert.deepEqual([r.error, r.documentId, r.date], ['needs_fx_rate', id, '2025-12-20'], JSON.stringify(r));
  b.rate('0.9500', '2025-12-20');
  assert.equal(pay().ok, true);
  assert.deepEqual(receivable(b, '2026-02-02'), [c(950)]);
});

/** A book from before generation 53 whose rate was taken back after the import: the step finds none. */
function withoutRate(b = eurBook()) {
  const id = b.migratedInvoice(1000, { openingInEuro: false });
  b.db.prepare("UPDATE document SET migrated_fx_rate = NULL").run();
  b.db.prepare("DELETE FROM exchange_rate WHERE as_of = '2025-12-20'").run();
  return { b, id };
}

test('an item without a kept rate keeps the one its first payment was booked at', () => {
  const { b, id } = withoutRate();
  otherSource(b, '0.70');
  b.rate('0.9500', '2025-12-20');
  assert.deepEqual([keptRate(b, id), listed(b)], [null, [c(950), true]], 'until then a slip in the rate can be put right');
  b.goTo('2026-02-02');
  b.rate('0.9300', '2026-02-02');
  const rate = b.db.prepare("SELECT id FROM exchange_rate WHERE as_of = '2025-12-20' AND source = 'manual'").pluck().get();
  b.payIn('2026-02-02', 500, [{ documentId: id, amountMinor: c(500) }]);
  assert.equal(keptRate(b, id), '0.95');
  assert.equal(b.call('exchange_rate_correct', { rateId: rate, rate: '0.80' }).error, 'rate_in_use');
  b.db.prepare("UPDATE exchange_rate SET rate = '0.8', rate_scaled = rate_scaled / 95 * 80 WHERE id = ?").run(rate);
  const open = () => {
    const r = b.must('list_open_items', { asOf: '2026-02-02' });
    return [r.workspaceBaseTotalOpenMinor, r.reconciled];
  };
  assert.deepEqual(open(), [c(475), true]);
  b.payIn('2026-02-02', 500, [{ documentId: id, amountMinor: c(500) }]);
  assert.deepEqual([open(), receivable(b, '2026-02-02')], [[0, true], [c(475), c(475)]]);
});

test('an item without a kept rate is read by the seven days it was imported under, whatever the company sets', () => {
  for (const [age, asOf, wanted] of [[3, '2025-12-17', c(950)], [8, '2025-12-12', c(1000)]]) {
    const { b } = withoutRate();
    b.rate('0.9500', asOf);
    for (const days of [0, 7, 31]) {
      windowOf(b, days);
      assert.equal(listed(b)[0], wanted, `${age} days old, ${days} allowed`);
    }
  }
});

test('a rate on another basis than the year converts on: the refusal names it, and its way out works', () => {
  const { b, id } = withoutRate();
  b.rate('0.9400', '2025-12-20');
  b.must('set_fx_method', { method: 'monthly_avg', taxPeriod: '2025' });
  b.goTo('2026-02-02');
  b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9300', asOf: '2026-02-01', source: 'manual', method: 'monthly_avg' });
  const pay = () => b.call('record_payment', { direction: 'incoming', date: '2026-02-02', currency: 'EUR', amountMinor: c(1000), bankAccountId: b.acc('1025'), counterpartyKind: 'customer', counterpartyId: b.cust, allocations: [{ documentId: id, amountMinor: c(1000) }], intent: 'post_payment' });
  const r = pay();
  assert.deepEqual([r.error, r.method, r.electedMethod], ['needs_fx_rate', 'daily', 'monthly_avg'], JSON.stringify(r));
  b.must('exchange_rate_correct', { rateId: r.rateId, rate: null });
  b.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9500', asOf: '2025-12-01', source: 'manual', method: 'monthly_avg' });
  assert.equal(pay().ok, true);
  assert.deepEqual([keptRate(b, id), receivable(b, '2026-02-02')], ['0.95', [c(950)]]);
});

test('generation 53 takes each company by its own rates, and one in a group by the rate of its group', () => {
  const other = eurBook();
  other.goTo('2026-01-05');
  other.rate('0.7000', '2025-12-20');
  const b = eurBook({ beside: other });
  const { id } = withoutRate(b);
  b.db.prepare('DELETE FROM idempotency WHERE workspace_id = ?').run(b.workspaceId);
  other.rate('0.7000', '2025-12-20');
  DATA_MIGRATIONS.find((m) => m.generation === 53).apply(b.db);
  assert.equal(keptRate(b, id), null, "another company's rate is none of ours");

  const w = k2World({ n: 3, depth: 'view' });
  const P = STUDIO(w.deps);
  const run = (name, input) => {
    const r = call(P, name, { workspaceId: w.P, idempotencyKey: key(), ...input });
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  const shared = (rate) => assert.equal(call(P, 'group_rate_set', { groupId: w.g, baseCurrency: 'EUR', asOf: '2026-06-01', period: 'month', rate, idempotencyKey: key() }).ok, true);
  groupKey(w.deps, w.g, 'group.fx_shared_rates', 'on');
  shared('0.9500');
  run('set_fx_method', { method: 'group', taxPeriod: '2026' });
  const contactId = run('create_contact', { partyRole: 'customer', name: 'Beispiel Kunde AG' }).contact.id;
  const { planId } = run('migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-07-01' });
  run('import_open_items', { planId, side: 'ar', rows: [{ contactId, number: 'ALT-7', issueDate: '2026-06-20', dueDate: '2026-07-20', currency: 'EUR', lines: [{ description: 'Alt', netMinor: c(1000), taxMinor: 0 }] }] });
  const db = w.deps.store.db;
  const francs = () => run('list_open_items', { asOf: '2026-07-10' }).workspaceBaseTotalOpenMinor;
  assert.equal(francs(), c(950));
  db.prepare('UPDATE document SET migrated_fx_rate = NULL').run();
  db.prepare('DELETE FROM idempotency').run();
  DATA_MIGRATIONS.find((m) => m.generation === 53).apply(db);
  shared('0.8000');
  assert.equal(francs(), c(950), 'the step kept the rate of the group');
  groupKey(w.deps, w.g, 'group.fx_shared_rates', 'off');
  assert.equal(francs(), c(950));
});
