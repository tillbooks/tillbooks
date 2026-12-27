// @ts-nocheck
/**
 * G01 US-G01.8, BOTH DIRECTIONS, WHATEVER BROUGHT THE RECORD (docs/planning/lane-rulings/rules-reading-right-design.md).
 *
 * A rule's event can hold the answer of its own verb, one element of a bulk answer, TILL's own record (the clock), or the
 * answer of any verb that moved a status, a stock or was drafted. The third check of 25.12.2026 found honest rules that
 * stopped on the last three; the first two found foreign data that went out. Every test here asks both: a member with
 * exactly the page's right is served, a member without it is refused.
 *
 * SYNTHETIC BY CONSTRUCTION: invented companies, names and figures.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { POSTED, foreignReads } from '../../dist/core/automation/answerNames.js';
import { missingRightOf, needBehind, rightsToRead } from '../../dist/core/automation/eventReads.js';
import { freshDeps, manualPost } from '../api/support.mjs';
import { FIRST, RULES, SALES, book, call, company, invoice, key, must } from './read-right-support.mjs';

const OK = ['ok', null, null];
const oldestFirst = (b) => b.runs().map(FIRST).reverse();
const no = (right) => ['failed', 'template_withheld', right];
const later = () => {
  const deps = freshDeps();
  let now = '2026-03-02T08:00:00.000Z';
  deps.clock = { ...deps.clock, now: () => now };
  return { deps, to: (day) => (now = `${day}T08:00:00.000Z`) };
};
const vat = (b) => {
  b.own('vat_seed_defaults');
  b.own('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
};

test('the clock: the record of a due task is read by who reads tasks, under both of its names', () => {
  const { deps, to } = later();
  const b = company(deps, 'Tick AG');
  const m = b.seat('tick', RULES);
  const blind = b.seat('blind', RULES.filter((r) => r !== 'tasks.read'));
  must(b.save(m, 'task.due', 'A {{result.task.title}}'));
  must(b.save(m, 'task.due', 'B {{task.title}}'));
  assert.equal(b.save(blind, 'task.due', '{{result.task.title}}').needs, 'tasks.read');
  b.own('tasks_create', { title: 'Erfundene Aufgabe', assigneeUserId: 'studio', dueAt: '2026-03-03', reminderAt: '2026-03-03', idempotencyKey: key() });
  to('2026-03-04');
  b.own('run_due_automations');
  assert.deepEqual(b.runs().filter((r) => r.actor === m.actor).map(FIRST), [OK, OK]);
  assert.deepEqual(b.tasks().sort(), ['Erfundene Aufgabe', 'Notiz A Erfundene Aufgabe', 'Notiz B Erfundene Aufgabe']);
});

test('one element of a bulk approval is read like the single one', () => {
  const b = book('Prüf AG');
  const m = b.seat('prüf', [...RULES, 'read_books']);
  must(b.save(m, 'review.entry_approved', '{{result.entryId}} {{result.status}}'));
  assert.equal(b.save(b.seat('verkauf', SALES), 'review.entry_approved', '{{result.entryId}}').needs, 'read_books');
  const accounts = b.own('list_accounts').accounts;
  const [one, two] = [1, 2].map((i) => b.own('post_entry', manualPost((n) => accounts.find((a) => a.number === n).id, `k${i}`, 100 + i)).entryId);
  b.own('approve_entry', { entryId: one, idempotencyKey: key() });
  const entries = b.own('review_checks', { period: '2026-03' }).entries.filter((e) => e.entryId === two).map((e) => ({ entryId: e.entryId, seen: e.seen }));
  assert.equal(b.own('approve_entries', { entries, idempotencyKey: key() }).approvedCount, 1);
  assert.deepEqual(oldestFirst(b), [OK, OK]);
  assert.deepEqual(b.tasks(), [`Notiz ${one} approved`, `Notiz ${two} approved`]);
});

test('a status change: whichever verb moved the document, who opens it is served', () => {
  const b = book('Versand AG');
  const sales = b.seat('verkauf', SALES);
  const books = b.seat('buch', [...RULES, 'read_books']);
  vat(b);
  const contactId = b.contact('Frei Erfunden AG').contact.id;
  for (const [i, who] of [sales, books].entries()) must(b.save(who, 'document.status_changed', `${i} {{result.document.number}} jetzt {{change.to}}`));
  const documentId = b.own('create_document', { type: 'quote', contactId, lines: [{ description: 'Stein', quantityMilli: 1000, unitPriceMinor: 1000, taxCode: 'UST81' }], idempotencyKey: key() }).document.id;
  // To «sent» the same verb needs another right to be called, and shows the same document.
  for (const to of ['issued', 'sent']) b.own('transition_document', { documentId, to, idempotencyKey: key() });
  const of = (who) => b.runs().filter((r) => r.actor === who.actor).map(FIRST);
  assert.deepEqual(of(sales), [OK, OK]);
  assert.deepEqual(of(books), [no('read_sales'), no('read_sales')]);
  assert.equal(b.tasks().length, 2);
});

test('a payment allocated later is read like one recorded with its invoice', () => {
  const b = book('Zahlung AG');
  const sales = b.seat('verkauf', SALES);
  const first = invoice(b);
  const contactId = b.own('get_document', { documentId: first }).document.contactId;
  const second = b.own('create_document', { type: 'invoice', contactId, currency: 'CHF', dueDate: '2026-09-01', lines: [{ description: 'Kies', unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: key() }).document.id;
  for (const invoiceId of [first, second]) b.own('issue_invoice', { invoiceId, idempotencyKey: key() });
  const total = (id) => b.own('get_document', { documentId: id }).document.totalMinor;
  must(b.save(sales, 'document.status_changed', 'Zahlung {{result.paymentId}}'));
  const bankAccountId = b.own('list_accounts').accounts.find((a) => a.number === '1020').id;
  const paid = call(b.owner, 'record_payment', { workspaceId: b.workspaceId, direction: 'incoming', date: '2026-07-20', amountMinor: total(first) + 1000, bankAccountId, allocations: [{ documentId: first, amountMinor: total(first) }], intent: 'post_payment', idempotencyKey: key() });
  must(paid, 'record_payment');
  must(call(b.owner, 'allocate_payment', { workspaceId: b.workspaceId, paymentId: paid.paymentId, allocations: [{ documentId: second, amountMinor: 1000 }], intent: 'allocate_payment', idempotencyKey: key() }), 'allocate_payment');
  assert.deepEqual(oldestFirst(b), [OK, OK]);
});

/** An item with stock, a customer and an order for it. */
function warehouse(b) {
  vat(b);
  const itemId = b.own('create_item', { name: 'Kupferrohr Erfunden', stockType: 'stocked', defaultUnitPriceMinor: 1000, currency: 'CHF', idempotencyKey: key() }).item.id;
  const locationId = b.own('stock_location_upsert', { name: 'Haupt', code: 'H', idempotencyKey: key() }).location.id;
  b.own('stock_move', { itemId, locationId, qty: 4711, reason: 'receipt', unitCostRappen: 50, idempotencyKey: key() });
  const contactId = b.contact('Frei Erfunden AG').contact.id;
  const order = (quantityMilli) => b.own('sales_order_create', { contactId, lines: [{ itemId, quantityMilli, description: 'Rohr', unitPriceMinor: 1000, taxCode: 'UST81' }], idempotencyKey: key() }).salesOrder.id;
  return { itemId, locationId, order };
}

test('an order moved by its delivery and by a change of its lines: who opens the order is served both times', () => {
  const b = book('Lager AG');
  b.own('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: key() });
  const { locationId, order } = warehouse(b);
  const sales = b.seat('verkauf', SALES);
  must(b.save(sales, 'document.status_changed', '{{result.salesOrder.number}} jetzt {{change.to}}', { all: [{ field: 'change.family', op: 'eq', value: 'sales_order' }] }));
  const salesOrderId = order(5000);
  b.own('sales_order_confirm', { salesOrderId, idempotencyKey: key() });
  const soLineId = b.own('sales_order_get', { salesOrderId }).lines[0].id;
  const { deliveryNote } = b.own('delivery_note_create', { salesOrderId, locationId, lines: [{ soLineId, qty: 2000 }], idempotencyKey: key() });
  b.own('delivery_note_issue', { deliveryNoteId: deliveryNote.id, idempotencyKey: key() });
  b.own('sales_order_update', { salesOrderId, lines: [{ soLineId, quantityMilli: 2000 }], idempotencyKey: key() });
  const runs = oldestFirst(b).filter(([status]) => status !== 'skipped_condition');
  assert.ok(runs.length >= 3 && runs.every(([status]) => status === 'ok'), JSON.stringify(runs));
  assert.match(b.tasks().at(-1), /jetzt delivered$/);
});

test('a low stock: the movement that caused it is the stock page\'s; the free stock of an order is not the order\'s', () => {
  const b = book('Lager AG');
  b.own('settings_set', { key: 'stock.oversell', value: 'warn', idempotencyKey: key() });
  const { itemId, locationId, order } = warehouse(b);
  b.own('update_item', { itemId, patch: { reorderPointQty: 10 }, idempotencyKey: key() });
  const stock = b.seat('lager', [...RULES, 'read_master_data']);
  must(b.save(stock, 'stock.low_stock_reached', 'Lager {{result.onHand}} {{result.movements.0.reason}}'));
  b.own('stock_move', { itemId, locationId, qty: -4705, reason: 'issue', idempotencyKey: key() });
  assert.deepEqual(b.tasks(), ['Notiz Lager 6 issue']);
  const sales = b.seat('verkauf', SALES);
  must(b.save(sales, 'document.status_changed', 'frei {{result.warnings.0.items.0.free}}', { all: [{ field: 'change.family', op: 'eq', value: 'sales_order' }] }));
  b.own('sales_order_confirm', { salesOrderId: order(90000), idempotencyKey: key() });
  assert.deepEqual(b.runs().filter((r) => r.actor === sales.actor).map(FIRST), [no('read_master_data')]);
});

test('a delivered order that is enlarged names the free stock too, and that stays the stock page\'s', () => {
  const b = book('Nachtrag AG');
  b.own('settings_set', { key: 'stock.oversell', value: 'warn', idempotencyKey: key() });
  b.own('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder', idempotencyKey: key() });
  const { locationId, order } = warehouse(b);
  const salesOrderId = order(2000);
  const FREE = 'result.warnings.0.items.0.free';
  const seats = [b.seat('verkauf', SALES), b.seat('lager', [...SALES, 'read_master_data'])];
  for (const who of seats) must(b.save(who, 'document.status_changed', `${who.actor} {{${FREE}}}`, { all: [{ field: 'change.to', op: 'eq', value: 'partially_delivered' }] }));
  b.own('sales_order_confirm', { salesOrderId, idempotencyKey: key() });
  const soLineId = b.own('sales_order_get', { salesOrderId }).lines[0].id;
  const { deliveryNote } = b.own('delivery_note_create', { salesOrderId, locationId, lines: [{ soLineId, qty: 2000 }], idempotencyKey: key() });
  b.own('delivery_note_issue', { deliveryNoteId: deliveryNote.id, idempotencyKey: key() });
  const { warnings } = b.own('sales_order_update', { salesOrderId, lines: [{ soLineId, quantityMilli: 90000000 }], idempotencyKey: key() });
  assert.equal(warnings[0].code, 'more_than_free', 'the answer does name it');
  const of = (who) => b.runs().filter((r) => r.actor === who.actor).map(FIRST);
  assert.deepEqual(of(seats[0])[0], no('read_master_data'));
  assert.deepEqual(of(seats[1])[0], OK);
});

test('a rule on invoices is left out by a supplier bill, not stopped by it', () => {
  const b = book('Zwei Arten AG');
  const sales = b.seat('verkauf', SALES);
  const family = (op, value) => ({ field: 'change.family', op, value });
  const TEXT = 'Rechnung {{result.document.number}} ist {{change.to}}';
  const { ruleId } = must(b.save(sales, 'document.status_changed', TEXT, { all: [family('eq', 'document')] })).rule;
  const kind = must(b.save(sales, 'document.status_changed', `${TEXT} der Art nach`, { all: [{ field: 'change.to', op: 'exists' }, { field: 'change.kind', op: 'in', value: ['invoice', 'credit_note'] }] })).rule;
  // Whatever the condition asks beside the kind stays unanswered: a rule that means bills too is stopped.
  must(b.save(sales, 'document.status_changed', `${TEXT} oder`, { any: [family('eq', 'document'), { field: 'change.to', op: 'eq', value: 'paid' }] }));
  b.own('issue_invoice', { invoiceId: invoice(b), idempotencyKey: key() });
  const vendorId = b.own('create_contact', { partyRole: 'vendor', name: 'Druck Erfunden AG', idempotencyKey: key() }).contact.id;
  const expenseAccountId = b.own('list_accounts').accounts.find((a) => a.number === '6500').id;
  const bill = b.own('create_vendor_bill', { vendorId, billDate: '2026-07-01', expenseAccountId, vendorReference: 'E-1', amountMinor: 108100, currency: 'CHF', amountIsGross: true, idempotencyKey: key() });
  b.own('post_vendor_bill', { vendorBillId: bill.vendorBillId, intent: 'post_vendor_bill', idempotencyKey: key() });
  const of = (id) => b.runs().filter((r) => r.ruleId === id).map((r) => FIRST(r)[0]);
  const both = b.runs().find((r) => r.ruleId !== ruleId && r.ruleId !== kind.ruleId).ruleId;
  for (const [id, then] of [[ruleId, 'skipped_condition'], [kind.ruleId, 'skipped_condition'], [both, 'failed']]) {
    assert.deepEqual([of(id).at(-1), new Set(of(id).slice(0, -1))], ['ok', new Set([then])]);
  }
  assert.deepEqual([ruleId, kind.ruleId, both].map((id) => b.rule(id).missingRight), [null, null, 'read_books']);
});

test('a decided Vorschlag: the float of a cash register is the cash book\'s, not the books\'', () => {
  const b = book('Muster Kasse AG');
  b.own('settings_set', { key: 'cash.registers', value: 'several', idempotencyKey: key() });
  const { registerId } = b.own('create_cash_register', { name: 'Markt', idempotencyKey: key() });
  b.own('update_cash_register', { registerId, floatMinor: 23450, idempotencyKey: key() });
  const FLOAT = 'Stock {{result.result.register.floatMinor}}';
  const books = b.seat('buch', [...RULES, 'read_books']);
  const cash = b.seat('kasse', [...RULES, 'read_books', 'cash.read']);
  for (const [i, who] of [books, cash].entries()) must(b.save(who, 'agent_action.executed', `${i} ${FLOAT}`));
  const { actionId } = call({ ...b.deps, actor: 'agent' }, 'update_cash_register', { workspaceId: b.workspaceId, registerId, name: 'Markt Nord', idempotencyKey: key() });
  b.own('approve_drafted_action', { actionId, idempotencyKey: key() });
  assert.deepEqual(b.runs().filter((r) => r.actor === books.actor).map(FIRST), [no('cash.read')]);
  assert.deepEqual(b.tasks(), ['Notiz 1 Stock 23450']);
});

test('an expense claim that changes its state is told to who sees everybody\'s claims', () => {
  const b = book('Spesen AG');
  const claims = (who) => b.save(who, 'document.status_changed', `${who.actor} {{change.entityId}} {{change.to}}`, { all: [{ field: 'change.family', op: 'eq', value: 'expense_claim' }] });
  const roster = b.seat('liste', [...RULES, 'hr.read']);
  const approver = b.seat('freigabe', [...RULES, 'hr.read', 'spesen.approve']);
  const manager = b.seat('personal', [...RULES, 'hr.read', 'hr.manage']);
  for (const who of [roster, approver, manager]) must(claims(who));
  const employeeId = b.own('hr_employee_upsert', { employee: { firstName: 'Alex', lastName: 'Muster', employmentPct: 80, startsOn: '2026-01-01' }, idempotencyKey: key() }).employee.id;
  const { claimId } = b.own('expense_claim_create', { employeeId, title: 'Reise erfunden', idempotencyKey: key() });
  b.own('expense_line_upsert', { claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4000 }, idempotencyKey: key() });
  b.own('expense_claim_submit', { claimId, idempotencyKey: key() });
  const of = (who) => b.runs().filter((r) => r.actor === who.actor).map(FIRST);
  assert.deepEqual(of(roster), [no('hr.manage')]);
  assert.deepEqual([of(approver), of(manager)], [[OK], [OK]]);
});

test('rates hidden while a run waits stay hidden: in the action it sends and in the run log', () => {
  const { deps, to } = later();
  const b = company(deps, 'Zeit AG');
  const m = b.seat('zeit', [...RULES, 'time.read', 'read_master_data']);
  const lead = b.seat('leitung', [...RULES, 'time.read', 'read_master_data', 'time.approve']);
  const contactId = b.contact('Frei Erfunden AG').contact.id;
  const projectId = b.own('project_create', { name: 'Umbau', contactId, idempotencyKey: key() }).project.id;
  b.own('rate_card_upsert', { scope: 'default', rateMinor: 19700, currency: 'CHF', validFrom: '2026-01-01', idempotencyKey: key() });
  for (const [i, who] of [m, lead].entries()) must(b.save(who, 'time_entry.created', `${i} Satz {{result.entry.rateMinor}}`, null, { afterDays: 1 }));
  b.own('time_log', { userId: 'studio', projectId, startedAt: '2026-03-02', minutes: 60, idempotencyKey: key() });
  b.own('settings_set', { key: 'time.rates_visible', value: 'managers', idempotencyKey: key() });
  assert.ok(!JSON.stringify(b.runs(m)).includes('19700'), 'the run log hides it from the member');
  to('2026-03-04');
  b.own('run_due_automations');
  assert.deepEqual(b.tasks(), ['Notiz 1 Satz 19700'], 'only the rule of who sees rates was sent');
  assert.deepEqual(b.runs().filter((r) => r.actor === m.actor).map((r) => r.status), ['failed']);
});

test('a need is met by any of its rights, an unknown one only by every right', () => {
  const reader = (rights, hidesRates = true) => ({ holds: (right) => rights.includes(right), hidesRates });
  assert.equal(missingRightOf(['rates'], reader([])), 'time.approve');
  assert.equal(missingRightOf(['rates'], reader(['manage_master_data'])), undefined);
  assert.equal(missingRightOf(['rates'], reader([], false)), undefined);
  assert.equal(missingRightOf(['all_claims'], reader(['spesen.approve'])), undefined);
  assert.equal(missingRightOf(['read_sales', 'something_newer'], reader(['read_sales'])), 'every_right');
  assert.equal(missingRightOf(['something_newer'], reader(CAPABILITY_IDS)), undefined);
  // A run from before the needs had names kept every right by itself.
  assert.equal(missingRightOf(CAPABILITY_IDS, reader(['read_sales'])), 'every_right');
});

test('each source of a record has its own judgement', () => {
  const asks = (event, path, record = {}, call = null) => [...rightsToRead(event, [path], record, () => call)].sort();
  // TILL's own record (the clock) has no name to judge; the same event raised by a verb has.
  const due = 'task.due';
  assert.deepEqual(asks(due, 'result.somethingNew', { verb: '' }), asks(due, 'result.task', { verb: '' }));
  assert.ok(!asks(due, 'result.somethingNew', { verb: '' }).includes('every_right'));
  // Before anybody knows which verb raises it, only what all of them ask is certain.
  assert.deepEqual(asks('quote.accepted', 'result.somethingNew'), ['every_right']);
  // The drawer reports from outside: its message is nobody's page.
  assert.deepEqual(asks('cash.drawer_opened', 'result.anything'), ['every_right']);
  // Two names whose verdict no scenario fires.
  const executed = (verb, path, input = {}) => asks('agent_action.executed', `result.result.${path}`, {}, { verb, input });
  assert.deepEqual(foreignReads('asset_dispose', 'result.overridden'), POSTED);
  assert.ok(executed('asset_transaction_reverse', 'warnings').includes('read_sales'));
  assert.ok(executed('prepare_period', 'packet.openDebtors').includes('read_sales'));
  assert.ok(!executed('prepare_period', 'packet.vatPreview').includes('read_sales'));
  // A refusal named by its first right is met by the other one too.
  assert.equal(needBehind('time.logged', 'time.approve'), 'rates');
  assert.equal(needBehind('document.status_changed', 'hr.manage'), 'all_claims');
  assert.equal(needBehind('hr.absence_recorded', 'hr.manage'), 'hr.manage');
});
