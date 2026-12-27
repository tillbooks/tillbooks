// @ts-nocheck
/**
 * D00 US-D00.14a (A13): an item's own expense account and input VAT code on purchase lines. MONEY PATH.
 *
 *  - both fields empty: every maker of a purchase line answers what the engine answered BEFORE the fields existed
 *    (`fixtures/item-purchase-empty.golden.json`, written against that engine), in a registered book and in one that is not;
 *  - the precedence of the account and of the code, source by source;
 *  - a value that cannot be used is never booked in silence: the line takes the next source and a warning names it;
 *  - an order line keeps what it said, an existing line is never re-filled, posted entries never move;
 *  - replay, tenant isolation, the setting off, foreign suppliers and currencies, the approval pin.
 *
 * Every name and amount is invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { handleRest } from '../../dist/api/rest.js';
import { DAY, billOf, billed, order, poLines, received, runMakers, world } from './item-purchase-world.mjs';

const GOLDEN = JSON.parse(readFileSync(new URL('./fixtures/item-purchase-empty.golden.json', import.meta.url), 'utf8'));
const plain = (v) => JSON.parse(JSON.stringify(v));
const patch = (s, itemId, values) => s.must('update_item', { itemId, patch: values });
const account = (s, itemId, number) => patch(s, itemId, { expenseAccountId: number === null ? null : s.acc(number) });
const code = (s, itemId, taxCode) => patch(s, itemId, { purchaseTaxCode: taxCode });
const reasons = (r) => (r.warnings ?? []).map((w) => [w.code, w.position, w.reason]);
const rows = (s, table) => s.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(s.workspaceId).n;
const archive = (s, number) => s.db.prepare('UPDATE account SET archived = 1 WHERE workspace_id = ? AND number = ?').run(s.workspaceId, number);
const expense = (s, line, extra = {}) =>
  s.run('record_expense', { vendorId: s.domestic, billDate: DAY, lines: [{ itemId: s.goods, text: 'Leimholz', amountMinor: 21620, ...line }], idempotencyKey: s.key('ex'), ...extra });

/** Order one line of `itemId`, receive it, bill it, post it; answers the draft's warnings and the bills. */
function throughOrder(s, line, extra = {}, bill = {}) {
  const r = order(s, [line], extra);
  assert.ok(r.ok, JSON.stringify(r));
  received(s, r.poId);
  return { order: r, ...billed(s, r.poId, bill) };
}

// --- nothing moves with both fields empty ----------------------------------------------------------------------

for (const registered of [true, false]) {
  test(`both fields empty: every maker answers what it did before (${registered ? 'registered' : 'not registered'})`, () => {
    assert.deepEqual(plain(runMakers(world({ registered }))), GOLDEN[registered ? 'registered' : 'unregistered']);
  });

  test(`the setting off: filled fields do nothing (${registered ? 'registered' : 'not registered'})`, () => {
    const s = world({ registered });
    const empty = world({ registered });
    for (const w of [s, empty]) w.set('items.purchase_line.fill', 'none');
    for (const id of [s.goods, s.service, s.other]) patch(s, id, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
    const lines = (w) => [{ itemId: w.goods, qty: 3, unitPriceRappen: 3335, ...(registered ? { taxCode: 'VST-M' } : {}) }];
    const run = (w) => {
      const r = order(w, lines(w));
      assert.ok(r.ok, JSON.stringify(r));
      const open = order(w, [{ itemId: w.goods, qty: 1, unitPriceRappen: 100 }]);
      received(w, r.poId);
      return plain([poLines(w, r.poId), billed(w, r.poId), open.ok ? 'ok' : open.error, expense(w, {}).error, expense(w, { taxCode: 'VST-M' }).error]);
    };
    assert.deepEqual(run(s), run(empty));
  });
}

// --- every maker asks the item ----------------------------------------------------------------------------------

test('both fields filled: every maker of an order line takes the item\'s code and keeps its account', () => {
  const s = world();
  // Another domestic code than the twin would give, so the source shows.
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  patch(s, s.other, { expenseAccountId: s.acc('6500'), purchaseTaxCode: 'VST-M26' });
  const got = runMakers(s);
  const pair = (l) => [l.code, l.account];
  assert.deepEqual(got.order.lines.map(pair), [['VST-M26', '4400'], ['VST-M', null], ['VST-M26', '6500'], ['VST-M', null]]);
  assert.deepEqual(got.amendment.lines.map(pair), [['VST-M26', '4400'], ['VST-M26', '6500']]);
  assert.deepEqual(got.duplicate.lines.map(pair), [['VST-M26', '4400'], ['VST-M', null], ['VST-M26', '6500']]);
  assert.deepEqual(got.duplicateOther.lines.map(pair), [['VST-M26', '4400'], ['VST-M26', '6500']]);
  for (const maker of ['requisition', 'alternative', 'import', 'dropship']) assert.deepEqual(got[maker].lines.map(pair), [['VST-M26', '4400']], maker);
  assert.equal(got.callOff.lines[0].account, '4400', 'a call-off is a new line of the item');
  assert.equal(got.suggest.code, 'VST-M26', 'the form is offered the same code');
  for (const maker of ['order', 'orderEdited', 'amendment', 'duplicate', 'requisition', 'alternative', 'import', 'dropship', 'foreign', 'suggest']) {
    assert.equal(got[maker].warnings, null, maker);
  }
  // A foreign supplier: the goods still take none, never the Vorsteuer code of the item.
  assert.deepEqual(got.foreign.lines.map(pair), [['none', '4400'], ['BEZUG', null]]);
});

// --- the precedence, source by source ---------------------------------------------------------------------------

test('the account of a bill from an order: the call, then the line, then the item, then 4000', () => {
  const s = world();
  const line = { itemId: s.goods, qty: 2, unitPriceRappen: 5000 };
  assert.equal(throughOrder(s, line).bills[0].head[3], '4000', 'nothing set: 4000');
  // The line was written while the item had none: the item is asked at the bill.
  const late = order(s, [line]);
  account(s, s.goods, '4400');
  s.must('po_upsert', { poId: late.poId, note: 'Rampe', idempotencyKey: s.key('h') });
  s.must('po_upsert', { poId: late.poId, lines: [line], idempotencyKey: s.key('l') });
  received(s, late.poId);
  assert.equal(poLines(s, late.poId)[0].account, null);
  assert.equal(billed(s, late.poId).bills[0].head[3], '4400', 'the item');
  // The line carries one: a change on the item later does not reach it.
  const kept = order(s, [line]);
  account(s, s.goods, '6500');
  received(s, kept.poId);
  assert.equal(poLines(s, kept.poId)[0].account, '4400');
  assert.equal(billed(s, kept.poId).bills[0].head[3], '4400', 'the line');
  // Named on the call: the whole draft.
  assert.equal(throughOrder(s, line, {}, { expenseAccountId: s.acc('6000') }).bills[0].head[3], '6000', 'the call');
});

test('the code of an order line: typed, then the item\'s own, then the twin; the VAT on the posted bill is the item\'s', () => {
  const s = world();
  code(s, s.goods, 'VST-M26');
  const line = { itemId: s.goods, qty: 10, unitPriceRappen: 1000 };
  assert.equal(poLines(s, order(s, [{ ...line, taxCode: 'VST-M' }]).poId)[0].code, 'VST-M', 'typed');
  assert.equal(poLines(s, order(s, [{ ...line, taxCode: 'none' }]).poId)[0].code, 'none', 'typed: no VAT');
  const own = throughOrder(s, line);
  // CHF 100.00 net at 2.6 %: 2.60 Vorsteuer, 102.60 owed.
  assert.deepEqual(own.bills[0].legs, [['4000', 10000, 0, 'VST-M26', 10000, 260], ['1170', 260, 0, null, null, null], ['2000', 0, 10260, null, null, null]]);
  code(s, s.goods, null);
  assert.equal(poLines(s, order(s, [line]).poId)[0].code, 'VST-M', 'the twin of the sales code');
});

test('a typed bill line: what is typed wins, the item fills what is open, the entry carries both', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const typed = expense(s, { accountId: s.acc('6500'), taxCode: 'VST-M' });
  assert.deepEqual(billOf(s, typed.vendorBillId).lines, [['VST-M', '6500', 20000, 1620, 21620]]);
  const half = expense(s, { accountId: s.acc('6500'), amountMinor: 10260 });
  assert.deepEqual(billOf(s, half.vendorBillId).lines, [['VST-M26', '6500', 10000, 260, 10260]]);
  const none = expense(s, { taxCode: 'none', amountMinor: 5000 });
  assert.deepEqual(billOf(s, none.vendorBillId).lines, [['none', '4400', 5000, 0, 5000]]);
  const filled = expense(s, { amountMinor: 10260 });
  assert.equal(filled.ok, true, JSON.stringify(filled));
  assert.equal('warnings' in filled, false, 'nothing was skipped');
  assert.deepEqual(billOf(s, filled.vendorBillId).legs, [['4400', 10000, 0, 'VST-M26', 10000, 260], ['1170', 260, 0, null, null, null], ['2000', 0, 10260, null, null, null]]);
  // One of the two on the item: the other stays open and is refused as ever.
  code(s, s.goods, null);
  assert.equal(expense(s, {}).error, 'needs_tax_code', 'no twin is guessed on a bill');
  patch(s, s.goods, { expenseAccountId: null, purchaseTaxCode: 'VST-M26' });
  assert.equal(expense(s, {}).error, 'invalid_input');
});

test('a draft bill: create fills, an edit of the head keeps the lines, an edit that names a line fills it again', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const line = { itemId: s.goods, text: 'Leimholz', amountMinor: 10260 };
  const draft = s.must('create_vendor_bill', { vendorId: s.domestic, billDate: DAY, lines: [line], idempotencyKey: s.key('cb') });
  patch(s, s.goods, { expenseAccountId: s.acc('6500'), purchaseTaxCode: 'VST-M' });
  s.must('update_vendor_bill_draft', { vendorBillId: draft.vendorBillId, title: 'Leimholz Juli', idempotencyKey: s.key('ub') });
  assert.deepEqual(billOf(s, draft.vendorBillId).lines, [['VST-M26', '4400', 10000, 260, 10260]], 'a stored draft line is not re-filled');
  s.must('update_vendor_bill_draft', { vendorBillId: draft.vendorBillId, lines: [{ ...line, amountMinor: 10810 }], idempotencyKey: s.key('ub') });
  assert.deepEqual(billOf(s, draft.vendorBillId).lines, [['VST-M', '6500', 10000, 810, 10810]]);
});

// --- several accounts on one bill ---------------------------------------------------------------------------------

test('several accounts under one code: one bill, one line per account, the entry balances and the code is claimed once per line', () => {
  const s = world();
  account(s, s.goods, '4400');
  account(s, s.service, '6500');
  const r = order(s, [
    { itemId: s.goods, qty: 3, unitPriceRappen: 3335 },
    { itemId: s.service, qty: 1, unitPriceRappen: 12000 },
    { itemId: s.goods, qty: 1, unitPriceRappen: 995 },
    { itemId: s.other, qty: 2, unitPriceRappen: 1000, taxCode: 'VST-M26' },
  ]);
  received(s, r.poId);
  const { bills, warnings } = billed(s, r.poId);
  assert.equal(warnings, null);
  assert.equal(bills.length, 2, 'still one bill per VAT code');
  assert.deepEqual(bills[0].lines, [['VST-M', '4400', 11000, 891, 11891], ['VST-M', '6500', 12000, 972, 12972]]);
  assert.deepEqual(bills[0].head, ['posted', 'CHF', 'VST-M', '4400', 23000, 1863, 24863, 24863]);
  assert.equal(bills[0].legs.reduce((n, l) => n + l[1] - l[2], 0), 0);
  assert.deepEqual(bills[1].lines, [], 'one account: head-only as before');
  assert.equal(bills[1].head[3], '4000');
});

// --- never in silence ---------------------------------------------------------------------------------------------

test('an account archived since: the line falls back and a warning names it; the bill still posts', () => {
  const s = world();
  account(s, s.goods, '4400');
  const kept = order(s, [{ itemId: s.goods, qty: 2, unitPriceRappen: 5000 }]);
  archive(s, '4400');
  const fresh = order(s, [{ itemId: s.goods, qty: 2, unitPriceRappen: 5000 }]);
  assert.deepEqual(reasons(fresh), [['item_expense_account_skipped', 1, 'archived']]);
  assert.equal(fresh.warnings[0].accountNumber, '4400');
  assert.equal(poLines(s, fresh.poId)[0].account, null);
  received(s, kept.poId);
  const bill = billed(s, kept.poId);
  assert.deepEqual(reasons(bill), [['line_expense_account_skipped', 1, 'archived'], ['item_expense_account_skipped', 1, 'archived']]);
  assert.equal(bill.bills[0].head[3], '4000');
  // The item moved on: the line's own account is skipped, the item's new one is taken.
  account(s, s.goods, '6500');
  const again = order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 5000 }]);
  assert.equal(poLines(s, again.poId)[0].account, '6500');
  // On a typed bill line nothing is left: refused, and the refusal says why.
  archive(s, '6500');
  const refused = expense(s, { taxCode: 'VST-M' });
  assert.equal(refused.error, 'invalid_input');
  assert.deepEqual(reasons(refused), [['item_expense_account_skipped', 1, 'archived']]);
  // Named on the call: nothing is asked, nothing is warned.
  received(s, again.poId);
  assert.equal(billed(s, again.poId, { expenseAccountId: s.acc('6000') }).warnings, null);
});

test('a code not valid on the date of the line, or switched off, is skipped and named; the twin fills the order line', () => {
  const s = world();
  code(s, s.goods, 'VST-M26');
  s.db.prepare("UPDATE tax_code SET valid_from = '2026-08-01' WHERE workspace_id = ? AND code = 'VST-M26'").run(s.workspaceId);
  const line = { itemId: s.goods, qty: 1, unitPriceRappen: 10000 };
  const before = order(s, [line]);
  assert.deepEqual(reasons(before), [['item_tax_code_skipped', 1, 'not_valid_on_date']]);
  assert.deepEqual([before.warnings[0].taxCode, before.warnings[0].day], ['VST-M26', DAY]);
  assert.equal(poLines(s, before.poId)[0].code, 'VST-M');
  const after = order(s, [line], { orderDate: '2026-08-01' });
  assert.equal(after.warnings, undefined, 'valid on the order date');
  assert.equal(poLines(s, after.poId)[0].code, 'VST-M26');
  // A bill is judged on its day of supply, not on its own date.
  const accountId = s.acc('4400');
  const early = expense(s, { accountId }, { billDate: '2026-08-03', supplyDate: '2026-07-31' });
  assert.equal(early.error, 'needs_tax_code');
  assert.deepEqual(reasons(early), [['item_tax_code_skipped', 1, 'not_valid_on_date']]);
  assert.equal(expense(s, { accountId }, { billDate: '2026-08-03' }).ok, true);
  s.must('vat_code_deactivate', { code: 'VST-M26', idempotencyKey: s.key('off') });
  assert.deepEqual(reasons(order(s, [line], { orderDate: '2026-08-01' })), [['item_tax_code_skipped', 1, 'inactive']]);
  assert.deepEqual(reasons(s.must('po_line_suggest', { supplierContactId: s.domestic, itemId: s.goods })), [['item_tax_code_skipped', 1, 'inactive']]);
});

test('Bezugsteuer: the item\'s code fills only a foreign supplier\'s line; a Vorsteuer code never fills one', () => {
  const s = world();
  code(s, s.service, 'BEZUG');
  const line = { itemId: s.service, qty: 1, unitPriceRappen: 10000 };
  for (const supplierContactId of [s.domestic, s.small]) {
    const home = order(s, [line], { supplierContactId });
    assert.deepEqual(reasons(home), [['item_tax_code_skipped', 1, 'supplier_not_foreign']]);
    assert.equal(poLines(s, home.poId)[0].code, 'VST-M');
  }
  s.set('purchasing.reverse_charge_default', 'off');
  assert.equal(poLines(s, order(s, [line], { supplierContactId: s.foreign }).poId)[0].code, 'BEZUG', 'the item names it on purpose');
  code(s, s.service, 'VST-M26');
  const abroad = order(s, [line], { supplierContactId: s.foreign });
  assert.deepEqual(reasons(abroad), [['item_tax_code_skipped', 1, 'supplier_foreign']]);
  assert.equal(poLines(s, abroad.poId)[0].code, 'VST-M', 'today\'s answer');
  // A typed bill of a foreign supplier for goods whose item carries a code: none, as on an order.
  code(s, s.goods, 'VST-M');
  const bill = expense(s, { accountId: s.acc('4400'), amountMinor: 5000 }, { vendorId: s.foreign });
  assert.deepEqual(billOf(s, bill.vendorBillId).lines, [['none', '4400', 5000, 0, 5000]]);
});

test('the margin scheme wins over the item\'s code', () => {
  const s = world();
  s.set('purchasing.margin_scheme', true);
  code(s, s.goods, 'VST-M');
  s.db.prepare('UPDATE item SET margin_scheme = 1 WHERE workspace_id = ? AND id = ?').run(s.workspaceId, s.goods);
  assert.equal(poLines(s, order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000 }], { supplierContactId: s.small }).poId)[0].code, 'none');
  assert.equal(poLines(s, order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000 }]).poId)[0].code, 'VST-M');
});

// --- what stands is never changed -----------------------------------------------------------------------------------

test('a change on the item reaches new lines only: standing lines, sent orders and posted entries keep what they say', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const sent = throughOrder(s, { itemId: s.goods, qty: 1, unitPriceRappen: 10000 });
  const draft = order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000 }, { itemId: s.goods, qty: 2, unitPriceRappen: 5000, taxCode: 'VST-M' }]);
  const journal = s.db.prepare('SELECT * FROM journal_line ORDER BY rowid').all();
  const stood = poLines(s, sent.order.poId);
  patch(s, s.goods, { expenseAccountId: s.acc('6500'), purchaseTaxCode: 'VST-M' });
  const want = [['VST-M26', '4400'], ['VST-M', '4400']];
  const pairs = () => poLines(s, draft.poId).map((l) => [l.code, l.account]);
  s.must('po_upsert', { poId: draft.poId, note: 'Rampe', idempotencyKey: s.key('h') });
  assert.deepEqual(pairs(), want, 'a header edit');
  s.must('po_upsert', { poId: draft.poId, lines: [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000, description: 'Zuschnitt' }, { itemId: s.goods, qty: 2, unitPriceRappen: 5000 }], idempotencyKey: s.key('l') });
  assert.deepEqual(pairs(), want, 'an edit that names the lines again without codes');
  s.must('po_upsert', { poId: draft.poId, lines: [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000 }, { itemId: s.goods, qty: 2, unitPriceRappen: 5000 }, { itemId: s.goods, qty: 1, unitPriceRappen: 100 }], idempotencyKey: s.key('l') });
  assert.deepEqual(pairs(), [...want, ['VST-M', '6500']], 'the added line asks the item as it is now');
  s.must('po_upsert', { poId: draft.poId, lines: [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000, taxCode: 'none' }], idempotencyKey: s.key('l') });
  assert.deepEqual(pairs(), [['none', '4400']], 'a typed code wins on an edit');
  assert.deepEqual(poLines(s, sent.order.poId), stood);
  assert.deepEqual(s.db.prepare('SELECT * FROM journal_line ORDER BY rowid').all(), journal);
});

test('a foreign currency order: the item\'s account and code, the VAT in the bill\'s currency and in francs', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  const { bills } = throughOrder(s, { itemId: s.goods, qty: 1, unitPriceRappen: 10000 }, { currency: 'EUR' });
  assert.deepEqual(bills[0].head, ['posted', 'EUR', 'VST-M26', '4400', 10000, 260, 10260, 10260]);
  const base = s.db.prepare('SELECT base_net_minor AS n, base_tax_minor AS t, base_gross_minor AS g FROM vendor_bill WHERE workspace_id = ?').get(s.workspaceId);
  assert.deepEqual(plain(base), { n: 9500, t: 247, g: 9747 });
});

test('a replay writes no row and answers the same, warnings included', () => {
  const s = world();
  patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
  s.must('vat_code_deactivate', { code: 'VST-M26', idempotencyKey: 'off' });
  const po = { supplierContactId: s.domestic, lines: [{ itemId: s.goods, qty: 1, unitPriceRappen: 10000 }], idempotencyKey: 'rp-po' };
  const first = s.must('po_upsert', po);
  received(s, first.poId);
  const bd = { poId: first.poId, billDate: DAY, idempotencyKey: 'rp-bd' };
  const drafted = s.must('po_bill_draft', bd);
  const ex = { vendorId: s.domestic, billDate: DAY, lines: [{ itemId: s.goods, amountMinor: 10810, taxCode: 'VST-M' }], idempotencyKey: 'rp-ex' };
  const booked = s.must('record_expense', ex);
  const tables = ['purchase_order', 'po_line', 'vendor_bill', 'journal_entry', 'audit_log'];
  const before = tables.map((t) => rows(s, t));
  account(s, s.goods, '6500');
  assert.deepEqual([s.must('po_upsert', po), s.must('po_bill_draft', bd), s.must('record_expense', ex)], [first, drafted, booked]);
  assert.deepEqual(tables.map((t) => rows(s, t)), before);
  assert.deepEqual(reasons(first), [['item_tax_code_skipped', 1, 'inactive']]);
});

test('tenant isolation: another book\'s item fills nothing, and another book\'s account or line is never read', () => {
  const s = world();
  const t = world();
  patch(t, t.goods, { expenseAccountId: t.acc('4400'), purchaseTaxCode: 'VST-M' });
  // The two worlds have their own stores; put the other book's item, account and all, beside this book's rows.
  const foreign = { ...t.db.prepare('SELECT * FROM item WHERE id = ?').get(t.goods), id: 'item_of_another_book', workspace_id: 'ws_other', expense_account_id: s.acc('4400') };
  const cols = Object.keys(s.db.prepare('SELECT * FROM workspace').get());
  s.db.prepare(`INSERT INTO workspace (${cols.join(', ')}) SELECT ${cols.map((c) => (c === 'id' ? "'ws_other'" : c)).join(', ')} FROM workspace WHERE id = ?`).run(s.workspaceId);
  const keys = Object.keys(foreign);
  s.db.prepare(`INSERT INTO item (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map((k) => foreign[k]));
  assert.equal(expense(s, { itemId: 'item_of_another_book' }).error, 'invalid_input', 'it fills no account');
  assert.equal(expense(s, { itemId: 'item_of_another_book', accountId: s.acc('4400') }).error, 'needs_tax_code', 'and no code');
  assert.equal(order(s, [{ itemId: 'item_of_another_book', qty: 1, unitPriceRappen: 100 }]).error, 'invalid_reference');
  // An account id of another book on an item (a raw write, no verb admits it) is unknown here.
  s.db.prepare("INSERT INTO account (id, workspace_id, number, name, type) VALUES ('acc_of_another_book', 'ws_other', '4400', 'Fremd', 'expense')").run();
  s.db.prepare("UPDATE item SET expense_account_id = 'acc_of_another_book' WHERE id = ?").run(s.goods);
  assert.deepEqual(reasons(order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 100 }])), [['item_expense_account_skipped', 1, 'unknown']]);
  // The same for a code that only the other book has.
  const tc = Object.keys(s.db.prepare("SELECT * FROM tax_code WHERE code = 'VST-M'").get());
  const own = { id: "'tc_other'", workspace_id: "'ws_other'", code: "'FREMD'" };
  s.db.prepare(`INSERT INTO tax_code (${tc.join(', ')}) SELECT ${tc.map((c) => own[c] ?? c).join(', ')} FROM tax_code WHERE workspace_id = ? AND code = 'VST-M'`).run(s.workspaceId);
  s.db.prepare("UPDATE item SET expense_account_id = NULL, purchase_tax_code = 'FREMD' WHERE id = ?").run(s.goods);
  assert.deepEqual(reasons(order(s, [{ itemId: s.goods, qty: 1, unitPriceRappen: 100 }])), [['item_tax_code_skipped', 1, 'unknown']]);
});

// --- the approval --------------------------------------------------------------------------------------------------

test('the approval of a drafted expense pins what the item fills: a changed account, code or setting asks again', () => {
  const changes = {
    'the item\'s account': (s) => account(s, s.goods, '6500'),
    'the item\'s code': (s) => code(s, s.goods, 'VST-M'),
    'the account is archived': (s) => archive(s, '4400'),
    'the rate of the code': (s) => s.db.prepare("UPDATE tax_code SET rate_bp = 810 WHERE workspace_id = ? AND code = 'VST-M26'").run(s.workspaceId),
    'the setting': (s) => s.set('items.purchase_line.fill', 'account_and_vat'),
  };
  const draftFor = (s, line) => {
    const r = handleRest('record_expense', { workspaceId: s.workspaceId, vendorId: s.domestic, billDate: DAY, lines: [{ itemId: s.goods, amountMinor: 10260, ...line }], idempotencyKey: s.key('ag') }, { ...s.ctx, store: s.store, actor: 'agent' }).body;
    assert.equal(r.drafted, true, JSON.stringify(r));
    return r.actionId;
  };
  const approve = (s, actionId) => s.seat('studio')('approve_drafted_action', { actionId });
  const ready = () => {
    const s = world();
    patch(s, s.goods, { expenseAccountId: s.acc('4400'), purchaseTaxCode: 'VST-M26' });
    return s;
  };
  for (const [what, change] of Object.entries(changes)) {
    const s = ready();
    const id = draftFor(s, {});
    change(s);
    assert.equal(approve(s, id).error, 'vorschlag_stale', what);
    assert.equal(rows(s, 'vendor_bill'), 0, what);
  }
  const s = ready();
  const open = draftFor(s, {});
  const done = approve(s, open);
  assert.equal(done.ok, true, JSON.stringify(done));
  // A line that states both asks the item nothing, so a change on the item does not stale it.
  const stated = draftFor(s, { accountId: s.acc('6000'), taxCode: 'VST-M' });
  account(s, s.goods, '6500');
  const booked = approve(s, stated);
  assert.equal(booked.ok, true, JSON.stringify(booked));
});
