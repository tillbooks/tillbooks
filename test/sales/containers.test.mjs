// @ts-nocheck
/**
 * J02 US-J02.10 (row stock-dep): containers with a deposit.
 *
 * Money-path invariants asserted here (for the non-author critic to confirm they bite):
 *  - the deposit account always shows exactly what the balance says customers still have (random streams);
 *  - a deposit is paid back or kept once, on ROWS, whatever key, draft or other way it comes under;
 *  - a deposit is never turnover and never lowers or raises VAT; a kept one is taxed as stated;
 *  - posted entries stand, a way back is a reversal; §H-IDEMPOTENT on rows, §H-TENANT on every read.
 * Synthetic books only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { handleRest } from '../../dist/api/rest.js';
import { fixture as conformanceFixture } from '../api/conformance-contract.mjs';
import { posWorld } from '../cash/pos-support.mjs';
import { book, invoiceLines, copyRowsToNeighbour } from './so-w0-support.mjs';

const must = (r) => {
  assert.ok(r.ok, JSON.stringify(r));
  return r;
};
const refused = (r, error, detail = {}) => {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, error, JSON.stringify(r));
  for (const [k, v] of Object.entries(detail)) assert.deepEqual(r[k], v, `${k}: ${JSON.stringify(r)}`);
  return r;
};

/** Set the clock of a book to a day. */
const at = (d, day) => {
  d.w.ctx.clock.now = () => `${day}T10:00:00.000Z`;
};

/** A drinks dealer: bottles at 1.50, 24 in a crate with 12.00 deposit, 40 crates on a pallet with 25.00. */
function dealer(opts = {}) {
  const w = book(opts.book);
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  const count = (table, where = '1 = 1') => w.store.db.prepare(`SELECT COUNT(*) FROM ${table} WHERE workspace_id = ? AND ${where}`).pluck().get(w.workspaceId);
  if (opts.on !== false) set('containers.deposits', 'on');
  for (const [k, v] of Object.entries(opts.settings ?? {})) set(k, v);
  const item = (name, price, code) => w.must('create_item', { name, defaultUnitPriceMinor: price, ...(code === null ? {} : { defaultTaxCode: code }), idempotencyKey: w.key('i') }).item.id;
  const bottle = item('Birnensaft 3 dl', 150, opts.book?.registered === false ? null : 'UST81');
  const crate = item('Harass 24er', 1200, null);
  const pallet = item('Palette Holz', 2500, null);
  if (opts.on !== false) {
    w.must('container_set', { itemId: crate, holds: [{ itemId: bottle, qty: 24 }], idempotencyKey: w.key('c') });
    w.must('container_set', { itemId: pallet, holds: [{ itemId: crate, qty: 40 }], idempotencyKey: w.key('c') });
  }
  const line = (itemId, qty, extra = {}) => ({ itemId, description: 'Ware', quantityMilli: qty * 1000, unitPriceMinor: { [bottle]: 150, [crate]: 1200, [pallet]: 2500 }[itemId], taxCode: itemId === bottle ? 'UST81' : 'none', ...extra });
  const draft = (lines, extra = {}) => w.must('create_document', { type: 'invoice', contactId: w.contactId, lines, idempotencyKey: w.key('d'), ...extra }).document.id;
  const issue = (id) => w.run('issue_invoice', { invoiceId: id, idempotencyKey: w.key('iss') });
  const bill = (lines, extra) => {
    const id = draft(lines, extra);
    must(issue(id));
    return id;
  };
  const back = (qty, extra = {}) => w.run('container_return', { contactId: w.contactId, lines: [{ itemId: crate, qty }], idempotencyKey: w.key('r'), ...extra });
  const keep = (qty, extra = {}) => w.run('container_keep', { contactId: w.contactId, lines: [{ itemId: crate, qty }], taxCode: 'none', idempotencyKey: w.key('k'), ...extra });
  const issueNote = (id) => w.run('issue_credit_note', { creditNoteId: id, idempotencyKey: w.key('icn') });
  const cancel = (id) => w.run('transition_document', { documentId: id, to: 'cancelled', idempotencyKey: w.key('x') });
  const balance = (extra = {}) => w.must('container_balance', extra);
  /** What an account stands at, credit minus debit, up to a day. */
  const account = (number, until = '9999-12-31') =>
    w.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.credit_minor - l.debit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
           JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = ? AND e.date <= ?`,
      )
      .pluck()
      .get(w.workspaceId, number, until);
  const bank = () => w.store.db.prepare(`SELECT id FROM account WHERE workspace_id = ? AND number = '1020'`).pluck().get(w.workspaceId);
  /** Pay `cash` of an invoice and write `lost` off. */
  const pay = (inv, cash, lost, extra = {}) =>
    w.run('record_payment', {
      direction: 'incoming', date: '2026-07-16', amountMinor: cash, bankAccountId: bank(), intent: 'post_payment', contactId: w.contactId,
      allocations: [{ documentId: inv, amountMinor: cash, ...(lost > 0 ? { writeOffMinor: lost } : {}), ...extra }], idempotencyKey: w.key('pay'),
    });
  /** Credit `qty` of a position of an invoice and issue it. */
  const credit = (inv, position, qty) => {
    const made = w.run('create_credit_note', { fromInvoiceId: inv, mode: 'partial', lines: [{ position, quantityMilli: qty * 1000 }], reason: 'zurück', idempotencyKey: w.key('cn') });
    return made.ok ? issueNote(made.document.id) : made;
  };
  const agrees = (note = '') => assert.equal(account('2210'), balance().depositMinor, `2210 against the balance ${note}`);
  return { w, set, count, bottle, crate, pallet, line, draft, issue, bill, back, keep, issueNote, cancel, balance, account, pay, credit, agrees };
}

test('off by default: every act and read is refused by the name of the setting, and an invoice books as before', () => {
  const d = dealer({ on: false });
  const key = () => d.w.key('off');
  for (const [verb, input] of [
    ['container_set', { itemId: d.crate, idempotencyKey: key() }],
    ['container_list', {}],
    ['container_fill', { documentId: 'x', idempotencyKey: key() }],
    ['container_return', { contactId: d.w.contactId, lines: [{ itemId: d.crate, qty: 1 }], idempotencyKey: key() }],
    ['container_keep', { contactId: d.w.contactId, lines: [{ itemId: d.crate, qty: 1 }], idempotencyKey: key() }],
    ['container_balance', {}],
    ['container_missing', { documentId: 'x' }],
  ])
    refused(d.w.run(verb, input), 'setting_off', { setting: 'containers.deposits' });
  d.bill([d.line(d.bottle, 24), d.line(d.crate, 1)]);
  assert.equal(d.account('2210'), 0);
  assert.equal(d.count('container_deposit'), 0);
  assert.equal(d.account('3200'), 3600 + 1200);
});

test('what is a container: no VAT code on it, never in itself, at most one row, and it ends only when none is out', () => {
  const d = dealer();
  refused(d.w.run('container_set', { itemId: d.bottle, idempotencyKey: 'a' }), 'container_has_tax', { taxCode: 'UST81' });
  refused(d.w.run('container_set', { itemId: d.crate, holds: [{ itemId: d.crate, qty: 1 }], idempotencyKey: 'b' }), 'invalid_input', { field: 'holds' });
  refused(d.w.run('container_set', { itemId: d.crate, holds: [{ itemId: d.pallet, qty: 1 }], idempotencyKey: 'c' }), 'invalid_input', { field: 'holds' });
  refused(d.w.run('container_set', { itemId: d.crate, holds: [{ itemId: d.bottle, qty: 1.5 }], idempotencyKey: 'd' }), 'invalid_qty');
  refused(d.w.run('container_set', { itemId: d.crate, keptTaxCode: 'NIE', idempotencyKey: 'e' }), 'unknown_tax_code');
  refused(d.w.run('container_set', { itemId: 'nope', idempotencyKey: 'f' }), 'not_found');
  // A refusal wrote nothing: the crate still holds 24 bottles.
  const crate = d.w.must('container_list', {}).containers.find((c) => c.itemId === d.crate);
  assert.deepEqual([crate.depositMinor, crate.holds.map((h) => [h.itemId, h.qty])], [1200, [[d.bottle, 24]]]);
  // What is left out stays.
  assert.equal(d.w.must('container_set', { itemId: d.crate, keptTaxCode: 'UST81', idempotencyKey: 'g' }).container.holds.length, 1);
  assert.equal(d.count('container_item'), 2);
  d.bill([d.line(d.crate, 3)]);
  refused(d.w.run('container_set', { itemId: d.crate, isContainer: false, idempotencyKey: 'h' }), 'containers_still_out', { stillOut: 3 });
  must(d.keep(3));
  assert.equal(d.w.must('container_set', { itemId: d.crate, isContainer: false, idempotencyKey: 'i' }).container.isContainer, false);
  assert.equal(d.w.must('container_list', {}).containers.length, 1);
});

test('the containers of the goods go on the draft once: a started crate counts whole, a pallet when it is full', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 25)]);
  const fill = (key) => d.w.must('container_fill', { documentId: id, idempotencyKey: key });
  assert.deepEqual(fill('f1').added.map((a) => [a.itemId, a.qty]), [[d.crate, 2]]);
  assert.equal(fill('f1').added.length, 1, 'a retry answers the same');
  assert.deepEqual(fill('f2').added, []);
  const lines = invoiceLines(d.w, id);
  assert.deepEqual(lines.map((l) => [l.item_id, l.quantity_milli, l.unit_price_minor, l.tax_code]), [
    [d.bottle, 25000, 150, 'UST81'],
    [d.crate, 2000, 1200, lines[1].tax_code],
  ]);
  assert.deepEqual([lines[1].description, lines[1].tax_code], ['Harass 24er', 'none'], 'the paper names the container');
  must(d.issue(id));
  d.agrees();
  assert.equal(d.account('2210'), 2 * 1200);
  const need = (crates) => {
    const doc = d.draft([d.line(d.crate, crates)]);
    return d.w.must('container_fill', { documentId: doc, idempotencyKey: d.w.key('n') }).added.map((a) => [a.itemId, a.qty]);
  };
  assert.deepEqual([need(39), need(40), need(95)], [[], [[d.pallet, 1]], [[d.pallet, 2]]]);
  d.set('containers.outer', 'started');
  assert.deepEqual([need(1), need(40), need(95)], [[[d.pallet, 1]], [[d.pallet, 1]], [[d.pallet, 3]]]);
  refused(d.w.run('container_fill', { documentId: id, idempotencyKey: 'f3' }), 'invalid_state');
  // The text follows the company's setting, like a picked item's.
  d.w.must('update_item', { itemId: d.crate, patch: { description: 'Harass, 24 Flaschen' }, idempotencyKey: 'txt' });
  const words = (source) => {
    d.set('items.line.text_source', source);
    const doc = d.draft([d.line(d.bottle, 24)]);
    d.w.must('container_fill', { documentId: doc, idempotencyKey: d.w.key('w') });
    return invoiceLines(d.w, doc).find((l) => l.item_id === d.crate).description;
  };
  assert.deepEqual(['name', 'description', 'name_and_description'].map(words), ['Harass 24er', 'Harass, 24 Flaschen', 'Harass 24er\nHarass, 24 Flaschen']);
});

test('an issued deposit is a debt without VAT; the turnover and the tax are those of the goods alone', () => {
  const d = dealer();
  const id = d.bill([d.line(d.bottle, 48), d.line(d.crate, 2)]);
  assert.equal(d.account('3200'), 7200);
  assert.equal(d.account('2200'), 583);
  assert.equal(d.account('2210'), 2400);
  assert.equal(d.account('1100'), -(7200 + 583 + 2400));
  const coded = d.w.store.db
    .prepare(`SELECT COUNT(*) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? AND a.number = '2210' AND l.tax_code IS NOT NULL`)
    .pluck()
    .get(d.w.workspaceId);
  assert.equal(coded, 0);
  assert.equal(d.count('container_deposit', `document_id = '${id}'`), 1);
});

test('a deposit line with a VAT code, a discount, a part of a container or no price is refused at the issue, by position', () => {
  const d = dealer();
  const cases = [
    [{ taxCode: 'UST81' }, 'tax_code'],
    [{ quantityMilli: 1500 }, 'whole_containers'],
    [{ unitPriceMinor: 0 }, 'price'],
    [{ discount: { percentBp: 1000 } }, 'discount'],
  ];
  for (const [extra, reason] of cases) {
    const id = d.draft([d.line(d.bottle, 1), d.line(d.crate, 2, extra)]);
    refused(d.issue(id), 'deposit_line_invalid', { position: 2, reason });
  }
  assert.equal(d.count('container_deposit'), 0);
  assert.equal(d.account('2210'), 0);
  assert.equal(d.w.store.db.prepare(`SELECT COUNT(*) FROM account WHERE workspace_id = ? AND number = '2210'`).pluck().get(d.w.workspaceId), 0, 'a refused issue leaves no account behind');
});

test('a company that asks for a cost centre asks for the one of the goods, never for one of a deposit', () => {
  const d = dealer({ settings: { 'invoices.cost_centre_required': 'refuse' } });
  const costCenterId = d.w.must('create_cost_center', { code: 'NORD', name: 'Nord', idempotencyKey: d.w.key('cc') }).costCenterId;
  must(d.issue(d.draft([d.line(d.bottle, 24, { costCenterId }), d.line(d.crate, 1)])));
  refused(d.issue(d.draft([d.line(d.bottle, 24), d.line(d.crate, 1)])), 'cost_centre_missing', { positions: [1] });
});

test('goods without their containers: said, refused or silent, as the company chose', () => {
  const d = dealer();
  const lines = () => [d.line(d.bottle, 24)];
  const said = must(d.issue(d.draft(lines())));
  assert.deepEqual(said.warnings.find((x) => x.code === 'containers_missing').containers.map((c) => [c.itemId, c.needed, c.standing]), [[d.crate, 1, 0]]);
  d.set('containers.missing', 'refuse');
  refused(d.issue(d.draft(lines())), 'containers_missing', { setting: 'containers.missing' });
  d.set('containers.missing', 'off');
  assert.equal((must(d.issue(d.draft(lines()))).warnings ?? []).some((x) => x.code === 'containers_missing'), false);
});

test('what a draft lacks is said before it is added: the very lines and amounts of container_fill, and nothing is stored', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960), d.line(d.crate, 6)]);
  const rows = () => ['document_line', 'document_revision', 'audit_log'].map((t) => d.count(t));
  const [before, kept] = [d.w.must('get_document', { documentId: id }), rows()];
  const says = d.w.must('container_missing', { documentId: id });
  assert.deepEqual(says.containers, [{ itemId: d.crate, itemName: 'Harass 24er', qty: 34, unitMinor: 1200, amountMinor: 40800 }, { itemId: d.pallet, itemName: 'Palette Holz', qty: 1, unitMinor: 2500, amountMinor: 2500 }]);
  assert.deepEqual([says.count, says.amountMinor, says.currency, says.missing, says.problem, says.draftVersion], [35, 43300, 'CHF', 'warn', null, before.document.draftVersion]);
  assert.deepEqual(rows(), kept, 'nothing stored');
  assert.deepEqual(d.w.must('get_document', { documentId: id }), before);
  // What is added is what was said, to the Rappen.
  const filled = d.w.must('container_fill', { documentId: id, idempotencyKey: d.w.key('f') });
  assert.deepEqual(filled.added, says.containers.map(({ amountMinor: _a, unitMinor: _u, ...c }) => c));
  const after = d.w.must('get_document', { documentId: id });
  assert.deepEqual(after.lines.slice(2).map((l) => [l.itemId, l.lineTotalMinor]), says.containers.map((c) => [c.itemId, c.amountMinor]));
  const none = d.w.must('container_missing', { documentId: id });
  assert.deepEqual([none.containers, none.count, none.amountMinor], [[], 0, 0]);
  refused(d.w.run('container_missing', { documentId: 'nope' }), 'not_found');
  must(d.issue(id));
  refused(d.w.run('container_missing', { documentId: id }), 'invalid_state');
});

test('only the containers that are named are added, once; one that is not missing adds nothing', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 960)]);
  const fill = (itemIds, key) => d.w.run('container_fill', { documentId: id, itemIds, idempotencyKey: key });
  for (const bad of [[], 'x', [1], ['']]) refused(fill(bad, `bad-${JSON.stringify(bad)}`), 'invalid_input', { field: 'itemIds' });
  assert.deepEqual(must(fill([d.pallet], 'p')).added.map((a) => [a.itemId, a.qty]), [[d.pallet, 1]]);
  assert.deepEqual(must(fill([d.pallet], 'p')).added.length, 1, 'the same key answers the same');
  assert.deepEqual(must(fill([d.pallet, d.bottle], 'p2')).added, []);
  assert.deepEqual(d.w.must('container_missing', { documentId: id }).containers.map((c) => [c.itemId, c.qty]), [[d.crate, 40]]);
  assert.equal(d.w.must('get_document', { documentId: id }).lines.length, 2);
});

test('a deposit without a price: the count stands, the amounts are left open and the cause is named', () => {
  const d = dealer();
  const id = d.draft([{ itemId: d.bottle, description: 'Ware', quantityMilli: 24000, unitPriceMinor: 150, taxCode: 'UST81' }], { currency: 'EUR' });
  const says = d.w.must('container_missing', { documentId: id });
  assert.deepEqual([says.count, says.containers.map((c) => [c.qty, c.amountMinor]), says.amountMinor, says.currency], [1, [[1, null]], null, 'EUR']);
  const fill = d.w.run('container_fill', { documentId: id, idempotencyKey: 'eur' });
  assert.equal(fill.ok, false);
  assert.equal(says.problem.error, fill.error);
});

test('off says nothing, and with refuse the preview names it and shows the booking while the issue still refuses', () => {
  const d = dealer();
  const id = d.draft([d.line(d.bottle, 24)]);
  d.set('containers.missing', 'off');
  assert.deepEqual([d.w.must('container_missing', { documentId: id }).count, d.w.must('container_missing', { documentId: id }).missing], [0, 'off']);
  d.set('containers.missing', 'refuse');
  assert.equal(d.w.must('container_missing', { documentId: id }).count, 1);
  const seen = d.w.must('issue_preview', { documentId: id });
  assert.equal(seen.issuable, false);
  assert.deepEqual(seen.refusals.map((r) => r.error), ['containers_missing']);
  assert.equal(seen.entry.lines.reduce((n, l) => n + l.debit, 0), 3892);
  const [entries, stamped] = [d.count('journal_entry'), d.count('container_deposit')];
  refused(d.issue(id), 'containers_missing');
  assert.deepEqual([d.count('journal_entry'), d.count('container_deposit')], [entries, stamped]);
  assert.equal(d.w.must('get_document', { documentId: id }).document.status, 'draft');
  d.w.must('container_fill', { documentId: id, idempotencyKey: 'f' });
  assert.equal(d.w.must('issue_preview', { documentId: id }).issuable, true);
  must(d.issue(id));
  d.set('containers.deposits', 'off');
  refused(d.w.run('container_missing', { documentId: d.draft([d.line(d.bottle, 24)]) }), 'setting_off');
});

test('back: credit notes against the oldest invoices, at the price each charged, never more than is out', () => {
  const d = dealer();
  const first = d.bill([d.line(d.crate, 3)]);
  const second = d.bill([d.line(d.crate, 5, { unitPriceMinor: 1500 })]);
  const r = must(d.back(4));
  assert.deepEqual(r.creditNotes.map((c) => [c.invoiceId, c.status, c.amountMinor]), [[first, 'draft', 3600], [second, 'draft', 1500]]);
  assert.equal(d.account('2210'), 3600 + 7500, 'a draft books nothing');
  assert.deepEqual([d.balance().rows[0].stillOut, d.balance().rows[0].inDrafts], [8, 4]);
  refused(d.back(5), 'containers_not_out', { requested: 5, stillOut: 8, inDrafts: 4 });
  for (const c of r.creditNotes) must(d.issueNote(c.creditNoteId));
  assert.equal(d.balance().rows[0].stillOut, 4);
  d.agrees();
  assert.equal(d.account('3200'), 0, 'no turnover moved');
  must(d.back(4));
  refused(d.back(1), 'containers_not_out');
});

test('back and issued at once, and one key pays back once on rows', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  d.bill([d.line(d.crate, 5)]);
  const a = must(d.back(2, { idempotencyKey: 'same' }));
  const b = must(d.back(2, { idempotencyKey: 'same' }));
  assert.deepEqual(b, a);
  assert.notEqual(a.creditNotes[0].number, null);
  assert.equal(d.count('document', "type = 'credit_note'"), 1);
  assert.equal(d.balance().rows[0].stillOut, 3);
  d.agrees();
  // A refusal is not remembered: the same key works once there is something to bring back.
  refused(d.back(9, { idempotencyKey: 'later' }), 'containers_not_out');
  d.bill([d.line(d.crate, 6)]);
  must(d.back(9, { idempotencyKey: 'later' }));
  assert.equal(d.balance().stillOut, 0);
});

test('two drafts for the same crate, and a draft for a crate that was kept meanwhile: the issue refuses the second', () => {
  const d = dealer();
  const inv = d.bill([d.line(d.crate, 2)]);
  const own = (qty) => d.w.must('create_credit_note', { fromInvoiceId: inv, mode: 'partial', lines: [{ position: 1, quantityMilli: qty * 1000 }], reason: 'zurück', idempotencyKey: d.w.key('cn') }).document.id;
  const one = own(2);
  const two = own(2);
  must(d.issueNote(one));
  assert.equal(d.issueNote(two).ok, false);
  assert.equal(d.balance().stillOut, 0);
  d.agrees();

  const e = dealer();
  const inv2 = e.bill([e.line(e.crate, 2)]);
  const note = e.w.must('create_credit_note', { fromInvoiceId: inv2, mode: 'partial', lines: [{ position: 1, quantityMilli: 2000 }], reason: 'zurück', idempotencyKey: 'cn' }).document.id;
  refused(e.keep(1), 'containers_not_out');
  must(e.cancel(note));
  const late = e.w.must('create_credit_note', { fromInvoiceId: inv2, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }], reason: 'zurück', idempotencyKey: 'cn2' }).document.id;
  must(e.keep(1));
  must(e.issueNote(late));
  assert.equal(e.balance().stillOut, 0);
  e.agrees();
  assert.equal(e.w.run('create_credit_note', { fromInvoiceId: inv2, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }], reason: 'x', idempotencyKey: 'cn3' }).ok, false);
});

test('kept: the debt becomes revenue, taxed as said, never without a word in a registered book', () => {
  const d = dealer();
  d.bill([d.line(d.crate, 10)]);
  refused(d.keep(4, { taxCode: undefined }), 'needs_tax_code', { field: 'taxCode' });
  const free = must(d.keep(4));
  assert.deepEqual([free.keep.amountMinor, free.keep.taxMinor], [4800, 0]);
  const taxed = must(d.keep(5, { taxCode: 'UST81' }));
  assert.deepEqual([taxed.keep.amountMinor, taxed.keep.taxMinor], [6000, 450]);
  assert.equal(d.account('2200'), 450);
  assert.equal(d.account('3200'), 4800 + 5550);
  assert.equal(d.balance().stillOut, 1);
  d.agrees();
  // The container's own code counts when nothing is said.
  d.w.must('container_set', { itemId: d.crate, keptTaxCode: 'UST81', idempotencyKey: 'kc' });
  assert.equal(must(d.keep(1, { taxCode: undefined })).keep.taxMinor, 90);
  refused(d.keep(1), 'containers_not_out');
});

test('a kept deposit goes back whole by its own verb, once; reverse_entry names it, a cancel waits for it', () => {
  const d = dealer();
  const inv = d.bill([d.line(d.crate, 3)]);
  const k = must(d.keep(2, { taxCode: 'UST81' })).keep;
  refused(d.w.run('reverse_entry', { entryId: k.entryId, idempotencyKey: 'rev' }), 'owned_by');
  refused(d.cancel(inv), 'containers_kept', { keepIds: [k.id] });
  const entries = d.count('journal_entry');
  const b = d.w.must('container_keep', { keepId: k.id, takeBack: true, idempotencyKey: 'tb' });
  assert.deepEqual(d.w.must('container_keep', { keepId: k.id, takeBack: true, idempotencyKey: 'tb' }), b);
  assert.equal(d.count('journal_entry'), entries + 1);
  refused(d.w.run('container_keep', { keepId: k.id, takeBack: true, idempotencyKey: 'tb2' }), 'invalid_transition');
  assert.deepEqual([d.account('3200'), d.account('2200'), d.balance().stillOut], [0, 0, 3]);
  d.agrees();
  must(d.cancel(inv));
  assert.equal(d.balance().stillOut, 0);
  d.agrees();
});

test('a full credit note pays back what was not kept; an amount credited leaves the deposits alone', () => {
  const d = dealer();
  const inv = d.bill([d.line(d.bottle, 24), d.line(d.crate, 3)]);
  must(d.keep(1));
  const amount = d.w.must('create_credit_note', { fromInvoiceId: inv, mode: 'partial', amountMinor: 1000, reason: 'Nachlass', idempotencyKey: 'am' });
  must(d.issueNote(amount.document.id));
  assert.equal(d.balance().stillOut, 2);
  d.agrees();
  const other = d.bill([d.line(d.bottle, 24), d.line(d.crate, 3)]);
  must(d.keep(3));
  const full = d.w.must('create_credit_note', { fromInvoiceId: other, mode: 'full', reason: 'falsch', idempotencyKey: 'fu' });
  must(d.issueNote(full.document.id));
  d.agrees();
  assert.equal(d.balance().stillOut, 0, 'keep(3) took the two of the older invoice first');
});

test('a discount for paying early and a loss never lower the debt of a deposit', () => {
  const d = dealer({ settings: { 'payments.write_off_account': 'revenue_account' } });
  const bank = d.w.store.db.prepare(`SELECT id FROM account WHERE workspace_id = ? AND number = '1020'`).pluck().get(d.w.workspaceId);
  const inv = d.bill([d.line(d.bottle, 100), d.line(d.crate, 5)]);
  const gross = 15000 + 1215 + 6000;
  must(
    d.w.run('record_payment', {
      direction: 'incoming', date: '2026-07-16', amountMinor: gross - 500, bankAccountId: bank, intent: 'post_payment',
      contactId: d.w.contactId, allocations: [{ documentId: inv, amountMinor: gross - 500, writeOffMinor: 500 }], idempotencyKey: 'pay',
    }),
  );
  d.agrees();
  assert.equal(d.account('2200'), 1215 - 37, 'the whole reduction is of the goods');
});

test('a deposit the customer never paid is not paid back after a loss, whichever way it is asked for', () => {
  for (const returnNote of ['issue', 'draft']) {
    for (const goods of [0, 100]) {
      const d = dealer({ settings: { 'containers.return_note': returnNote } });
      const inv = d.bill([...(goods > 0 ? [d.line(d.bottle, goods)] : []), d.line(d.crate, 5)]);
      const position = goods > 0 ? 2 : 1;
      const gross = 6000 + (goods > 0 ? 15000 + 1215 : 0);
      const paid = must(d.pay(inv, 1, gross - 1));
      const entries = d.count('journal_entry');
      refused(d.back(1), 'deposit_written_off', { fromInvoiceId: inv, paymentIds: [paid.paymentId], writtenOffMinor: gross - 1, payableMinor: goods > 0 ? 0 : 1 });
      const byHand = refused(d.credit(inv, position, 5), 'deposit_written_off', { paymentIds: [paid.paymentId] });
      must(d.cancel(byHand.documentId));
      assert.equal(d.count('journal_entry'), entries);
      assert.equal(d.account('1100'), 0);
      d.agrees();
      // The way out the refusal names: the loss is taken back, the crates come back, and the customer has the Rappen they paid.
      d.w.must('reverse_payment', { paymentId: paid.paymentId, intent: 'reverse_payment', idempotencyKey: 'rp' });
      must(d.pay(inv, 1, 0));
      const back = must(d.back(5));
      if (returnNote === 'draft') must(d.issueNote(back.creditNotes[0].creditNoteId));
      assert.equal(d.account('1100'), -(gross - 6000 - 1));
      d.agrees();
    }
  }
});

test('a loss on an old invoice does not stop the crates of newer, paid ones; it is named only when those do not suffice', () => {
  for (const rule of ['cap', 'refuse']) {
    for (const returnNote of ['issue', 'draft']) {
      const d = dealer({ settings: { 'containers.return_note': returnNote, 'payments.credit_after_write_off': rule } });
      const old = d.bill([d.line(d.bottle, 24), d.line(d.crate, 5)]);
      must(d.pay(old, 3892 + 6000 - 5, 5));
      const young = d.bill([d.line(d.bottle, 24), d.line(d.crate, 5)]);
      must(d.pay(young, 3892 + 6000, 0));
      const notes = (r) => must(r).creditNotes.map((n) => [n.invoiceId, n.lines.reduce((q, l) => q + l.qty, 0)]);
      // Five Rappen lost hold back one crate, or all of them where a loss forbids every credit note.
      assert.deepEqual(notes(d.back(5)), rule === 'cap' ? [[old, 4], [young, 1]] : [[young, 5]]);
      d.agrees();
      if (rule === 'cap') assert.deepEqual(notes(d.back(4)), [[young, 4]]);
      const entries = d.count('journal_entry');
      const documents = d.count('document');
      if (rule === 'cap') refused(d.back(1), 'deposit_written_off', { fromInvoiceId: old, writtenOffMinor: 5, payableMinor: 1195 });
      else assert.equal(d.back(1).ok, false);
      assert.deepEqual([d.count('journal_entry'), d.count('document')], [entries, documents], 'a refusal leaves nothing');
      // More than there is: said as before, whatever is held back.
      refused(d.back(9), 'containers_not_out', { requested: 9 });
      d.agrees();
    }
  }
});

test('keeping a deposit takes the oldest invoice first, with a loss on it too', () => {
  const d = dealer();
  const old = d.bill([d.line(d.crate, 5)]);
  must(d.pay(old, 5995, 5));
  d.bill([d.line(d.crate, 5)]);
  assert.deepEqual(must(d.keep(5)).keep.lines.map((l) => [l.invoiceId, l.qty]), [[old, 5]]);
  d.agrees();
});

test('refuse after a loss holds for deposits too, on crates alone and with goods, until the loss is recovered', () => {
  for (const goods of [0, 10]) {
    const d = dealer({ settings: { 'containers.return_note': 'issue', 'payments.credit_after_write_off': 'refuse' } });
    const inv = d.bill([...(goods > 0 ? [d.line(d.bottle, goods)] : []), d.line(d.crate, 5)]);
    const gross = 6000 + (goods > 0 ? 1500 + 122 : 0);
    must(d.pay(inv, gross - 5, 5));
    assert.equal(d.back(1).ok, false);
    refused(d.credit(inv, goods > 0 ? 2 : 1, 1), 'invoice_not_creditable', { reason: 'written_off' });
    d.agrees();
  }
});

test('after a loss a deposit pays back no more than the same crate as a plain article would, nor more than was paid for it', () => {
  let seed = 23;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let held = 0;
  for (let run = 0; run < 24; run++) {
    const goods = rnd(3) === 0 ? 0 : 1 + rnd(60);
    const crates = 2 + rnd(5);
    const early = rnd(2) === 0 ? 0 : 1;
    const kept = rnd(2) === 0 ? 0 : 1;
    const lines = (d) => [...(goods > 0 ? [d.line(d.bottle, goods)] : []), d.line(d.crate, crates)];
    const position = goods > 0 ? 2 : 1;
    const deposit = dealer();
    const plain = dealer({ on: false });
    const most = [deposit, plain].map((d) => {
      const inv = d.bill(lines(d));
      const open = -d.account('1100') - early * 1200;
      if (early > 0) must(d.credit(inv, position, early));
      if (d === deposit && kept > 0) must(d.keep(kept));
      seed = 1000 + run; // the same share of the invoice is lost in both books
      const paid = 1 + rnd(open - 1);
      must(d.pay(inv, paid, open - paid));
      for (let q = crates - early; q > 0; q--) if (d.credit(inv, position, q).ok) return { back: q, paid };
      return { back: 0, paid };
    });
    assert.ok(most[0].back <= most[1].back, `run ${run}: ${JSON.stringify(most)}`);
    const goodsGross = goods * 150 + Math.round(goods * 150 * 0.081);
    assert.ok(most[0].back * 1200 <= Math.max(0, most[0].paid - goodsGross - kept * 1200), `run ${run}: paid for the goods and the kept crate first`);
    if (most[0].back < crates - early - kept) held += 1;
    deposit.agrees();
  }
  assert.ok(held > 10, `only ${held} books were held back`);
});

test('one crate is not kept twice as of a past day, nor kept on a day it stood as returned; the first day that works is said', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  at(d, '2026-12-10');
  d.bill([d.line(d.crate, 1)]);
  at(d, '2026-12-20');
  const k = must(d.keep(1, { taxCode: 'UST81' })).keep;
  at(d, '2027-01-05');
  must(d.w.run('container_keep', { keepId: k.id, takeBack: true, idempotencyKey: 'tb' }));
  const entries = d.count('journal_entry');
  refused(d.keep(1, { onDay: '2026-12-20' }), 'containers_not_out_then', { onDay: '2026-12-20', requested: 1, outThen: 0, stillOut: 1, firstDay: '2027-01-05' });
  // The day before it was kept the crate was out, but not on the days since.
  refused(d.keep(1, { onDay: '2026-12-15' }), 'containers_not_out_then', { firstDay: '2027-01-05' });
  refused(d.keep(1, { onDay: '2026-12-01' }), 'invalid_input', { reason: 'before_the_invoice', issuedOn: '2026-12-10', firstDay: '2027-01-05' });
  assert.equal(d.count('journal_entry'), entries);
  assert.deepEqual([d.account('2210', '2026-12-31'), d.account('3200', '2026-12-31'), d.account('2200', '2026-12-31')], [0, 1110, 90]);
  must(d.keep(1, { onDay: '2027-01-05' }));
  assert.equal(d.balance({ asOf: '2026-12-31' }).rows[0].stillOut, 0);

  // Returned on 20.12., the note cancelled on 05.01.: in between it was not out.
  const e = dealer({ settings: { 'containers.return_note': 'issue' } });
  at(e, '2026-12-10');
  e.bill([e.line(e.crate, 1)]);
  at(e, '2026-12-12');
  const newer = e.bill([e.line(e.crate, 1)]);
  at(e, '2026-12-20');
  const note = must(e.back(1)).creditNotes[0].creditNoteId;
  at(e, '2027-01-05');
  must(e.cancel(note));
  // The oldest one that was out on that day is taken, and a second one there was not.
  refused(e.keep(2, { onDay: '2026-12-28' }), 'containers_not_out_then', { outThen: 1, stillOut: 2, firstDay: '2027-01-05' });
  assert.equal(must(e.keep(1, { onDay: '2026-12-28' })).keep.lines[0].invoiceId, newer);
  assert.equal(e.account('2210', '2026-12-31'), e.balance({ asOf: '2026-12-31' }).depositMinor);
});

test('a wrong VAT code of a kept deposit is put right in the same year: taken back on the day it was kept, then kept again', () => {
  const d = dealer();
  at(d, '2026-12-10');
  d.bill([d.line(d.crate, 1)]);
  at(d, '2026-12-20');
  const wrong = must(d.keep(1, { taxCode: 'UST81' })).keep;
  const row = () => d.w.store.db.prepare('SELECT account_id, debit_minor, credit_minor, tax_code FROM journal_line WHERE entry_id = ? ORDER BY rowid').all(wrong.entryId);
  const before = row();
  at(d, '2027-01-05');
  const back = d.w.must('container_keep', { keepId: wrong.id, takeBack: true, onDay: '2026-12-20', idempotencyKey: 'tb' }).keep;
  const right = must(d.keep(1, { onDay: '2026-12-20' })).keep;
  assert.deepEqual([d.account('3200', '2026-12-31'), d.account('2200', '2026-12-31'), d.account('2210', '2026-12-31')], [1200, 0, 0]);
  assert.deepEqual(row(), before, 'the wrong entry stands as it was booked');
  const dates = d.w.store.db.prepare('SELECT date, reverses_entry_id AS of FROM journal_entry WHERE workspace_id = ? AND id IN (?, ?) ORDER BY rowid').all(d.w.workspaceId, back.reversalId, right.entryId);
  assert.deepEqual(dates.map((x) => ({ ...x })), [{ date: '2026-12-20', of: wrong.entryId }, { date: '2026-12-20', of: null }]);
  // Before the day it was kept there is nothing to take back.
  refused(d.w.run('container_keep', { keepId: right.id, takeBack: true, onDay: '2026-12-19', idempotencyKey: 'tb2' }), 'invalid_input', { reason: 'before_it_was_kept', keptOn: '2026-12-20' });
});

test('a credit note does not take a container on a day it was kept, even when the clock of the computer was set back', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  at(d, '2026-12-10');
  const inv = d.bill([d.line(d.crate, 1)]);
  at(d, '2027-01-05');
  const k = must(d.keep(1, { onDay: '2026-12-20' })).keep;
  must(d.w.run('container_keep', { keepId: k.id, takeBack: true, idempotencyKey: 'tb' }));
  at(d, '2027-01-03');
  refused(d.credit(inv, 1, 1), 'containers_not_out_then', { onDay: '2027-01-03', outThen: 0 });
  at(d, '2027-01-06');
  must(d.credit(inv, 1, 1));
  d.agrees();
});

test('random days dated back: on every day the account shows what the balance says, and nothing is out less than never', () => {
  let seed = 5;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const day = (n) => new Date(Date.UTC(2026, 10, 15) + n * 864e5).toISOString().slice(0, 10);
  let done = 0;
  let late = 0;
  for (let run = 0; run < 14; run++) {
    const d = dealer({ settings: { 'containers.return_note': 'issue' } });
    const notes = [];
    const keeps = [];
    let now = 0;
    for (let step = 0; step < 24; step++) {
      now += rnd(6);
      at(d, day(now));
      const past = day(Math.max(0, now - rnd(25)));
      const act = rnd(6);
      let r = { ok: false };
      if (act === 0 || step === 0) d.bill([d.line(d.crate, 1 + rnd(3))]);
      else if (act === 1) { r = d.back(1 + rnd(2)); if (r.ok) notes.push(...r.creditNotes.map((c) => c.creditNoteId)); }
      else if (act === 2 && notes.length) r = d.cancel(notes[rnd(notes.length)]);
      else if (act === 3 && keeps.length) {
        const k = keeps[rnd(keeps.length)];
        r = d.w.run('container_keep', { keepId: k.id, takeBack: true, onDay: k.onDay > past ? k.onDay : past, idempotencyKey: d.w.key('tb') });
      } else if (act > 3) {
        r = d.keep(1 + rnd(2), { onDay: past, taxCode: rnd(2) ? 'UST81' : 'none' });
        if (r.ok) keeps.push(r.keep);
        else if (r.error === 'containers_not_out_then') late += 1;
      }
      if (r.ok) done += 1;
    }
    for (let x = 0; x <= now; x++) {
      const then = d.balance({ asOf: day(x) });
      assert.equal(d.account('2210', day(x)), then.depositMinor, `run ${run} on ${day(x)}`);
      for (const row of then.rows) assert.ok(row.stillOut >= 0 && row.stillOut <= row.out, `run ${run} on ${day(x)}: ${JSON.stringify(row)}`);
    }
  }
  assert.ok(done > 60 && late > 2, `${done} acts went through, ${late} were refused for their day`);
});

/** A Serie of goods for 150.00 and five crates at 12.00. */
const serie = (d, extra) =>
  d.w.must('create_recurring_schedule', { name: 'Hauslieferung', contactId: d.w.contactId, interval: 'monthly', lines: [d.line(d.bottle, 100), d.line(d.crate, 5)], idempotencyKey: d.w.key('rs'), ...extra }).schedule.id;

test('at year end a deposit is never income: a Serie in arrears, a Serie billed ahead and an order', () => {
  const d = dealer({ settings: { 'recurring.year_end_accrual': 'propose', 'sales_orders.year_end_accrual': 'propose' } });
  const proposed = (verb) => d.w.must(verb, { closingDate: '2026-12-31' }).proposals.map((p) => [p.kind, p.contraAccount, p.amountMinor]);
  at(d, '2026-12-01');
  serie(d, { anchorDate: '2026-12-01', billingTiming: 'arrears' });
  at(d, '2027-01-02');
  assert.deepEqual(proposed('recurring_year_end_accruals'), [['accrued_income', '3200', 15000]]);

  const e = dealer({ settings: { 'recurring.year_end_accrual': 'propose', 'sales_orders.year_end_accrual': 'propose' } });
  at(e, '2026-10-01');
  serie(e, { anchorDate: '2026-10-01', interval: 'yearly' });
  e.w.must('run_due_recurring', { idempotencyKey: 'tick' });
  const doc = e.w.store.db.prepare("SELECT id FROM document WHERE workspace_id = ? AND type = 'invoice'").pluck().get(e.w.workspaceId);
  must(e.issue(doc));
  at(e, '2027-01-02');
  assert.deepEqual(e.w.must('recurring_year_end_accruals', { closingDate: '2026-12-31' }).proposals.map((p) => [p.kind, p.amountMinor]), [['deferred_income', 11250]], 'nine months of twelve of 150.00');
  at(e, '2026-12-10');
  const order = e.w.must('sales_order_create', { contactId: e.w.contactId, lines: [e.line(e.bottle, 48), e.line(e.crate, 2)], orderDate: '2026-12-10', idempotencyKey: 'so' }).salesOrder.id;
  e.w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
  at(e, '2027-01-02');
  assert.deepEqual(e.w.must('sales_order_year_end_accruals', { closingDate: '2026-12-31' }).proposals.map((p) => [p.kind, p.amountMinor]), [['accrued_income', 7200]]);
});

test('no figure of turnover holds a deposit: what recurs, the forecast, the largest customer and the sales of an item', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  serie(d, { anchorDate: '2026-08-01' });
  assert.equal(d.w.must('recurring_summary', {}).totalMinor, 15000);
  const order = d.w.must('sales_order_create', { contactId: d.w.contactId, lines: [d.line(d.bottle, 48), d.line(d.crate, 2)], orderDate: '2026-07-16', idempotencyKey: 'so' }).salesOrder.id;
  d.w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
  const quote = d.w.must('quotes_create', { contactId: d.w.contactId, lines: [d.line(d.bottle, 24), d.line(d.crate, 1)], idempotencyKey: 'q' }).document.id;
  d.w.must('quotes_send', { quoteId: quote, idempotencyKey: 'qs' });
  const forecast = d.w.must('forecast_revenue', { horizonMonths: 2 });
  assert.deepEqual([forecast.totalOrdersUninvoicedMinor, forecast.totalOpenQuotesMinor], [7200, 3600]);

  d.bill([d.line(d.bottle, 100), d.line(d.crate, 5)]);
  d.w.store.db
    .prepare(`INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at) VALUES ('ct_b', ?, 'customer', 'Gasthof Krone', 'CHF', 30, '2026-01-01')`)
    .run(d.w.workspaceId);
  d.bill([d.line(d.bottle, 100), d.line(d.crate, 40)], { contactId: 'ct_b' });
  must(d.back(2));
  assert.equal(d.w.must('forecast_vs_actual', { period: '2026-07' }).invoicedWithoutDealMinor, 30000);
  const top = d.w.must('dashboard_overview', { from: '2026-07-01', to: '2026-07-31' }).tiles.find((t) => t.tile === 'top_customer');
  assert.deepEqual([top.valueBp, top.detail.totalMinor], [5000, 30000], JSON.stringify(top));
  const sold = d.w.must('item_sales_summary', { period: 'all' }).items;
  assert.deepEqual(sold.map((i) => [i.itemId, i.quantityMilli, i.byCurrency[0].netMinor]), [[d.bottle, 200000, 30000]]);
});

test('a crate that is only an option of a quote is not in its total, so the forecast takes nothing off for it', () => {
  const d = dealer();
  const quote = d.w.must('quotes_create', { contactId: d.w.contactId, lines: [d.line(d.bottle, 24), d.line(d.crate, 1, { optional: true })], idempotencyKey: 'q' }).document.id;
  d.w.must('quotes_send', { quoteId: quote, idempotencyKey: 'qs' });
  assert.equal(d.w.must('forecast_revenue', { horizonMonths: 2 }).totalOpenQuotesMinor, 3600);
});

test('as of a day: what stood then, from the entries alone', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  const inv = d.bill([d.line(d.crate, 4)]);
  must(d.back(1));
  must(d.keep(1));
  assert.equal(d.balance({ asOf: '2026-07-15' }).total, 0);
  assert.equal('inDrafts' in d.balance({ asOf: '2026-07-16' }).rows[0], false, 'the drafts of today say nothing about an earlier day');
  assert.equal('inDrafts' in d.balance().rows[0], true);
  const now = d.balance({ asOf: '2026-07-16', contactId: d.w.contactId });
  assert.deepEqual([now.rows[0].out, now.rows[0].back, now.rows[0].kept, now.rows[0].stillOut], [4, 1, 1, 2]);
  assert.equal(now.rows[0].inDrafts, undefined);
  assert.equal(now.invoices[0].documentId, inv);
  assert.equal(now.keeps.length, 1);
  refused(d.w.run('container_balance', { asOf: '16.07.2026' }), 'invalid_input', { field: 'asOf' });
});

test('switched off again: what is out still comes back or is kept, and a container line stays a debt', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  d.bill([d.line(d.crate, 4)]);
  d.set('containers.deposits', 'off');
  must(d.back(1));
  must(d.keep(1));
  refused(d.w.run('container_set', { itemId: d.pallet, idempotencyKey: 'z' }), 'setting_off');
  d.bill([d.line(d.crate, 2)]);
  assert.equal(d.balance().stillOut, 4);
  d.agrees();
});

test('no company sees or moves the containers of another', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  d.bill([d.line(d.crate, 4)]);
  must(d.back(1));
  const k = must(d.keep(1)).keep;
  const before = d.balance({ contactId: d.w.contactId });
  const n = book({ store: d.w.store, ids: d.w.ids, name: 'Nachbar AG' });
  n.must('settings_set', { key: 'containers.deposits', value: 'on', idempotencyKey: 'n1' });
  refused(n.run('container_set', { itemId: d.crate, idempotencyKey: 'n2' }), 'not_found');
  const theirs = d.draft([d.line(d.bottle, 25)]);
  refused(n.run('container_fill', { documentId: theirs, idempotencyKey: 'n2b' }), 'not_found');
  assert.equal(invoiceLines(d.w, theirs).length, 1);
  refused(n.run('container_return', { contactId: d.w.contactId, lines: [{ itemId: d.crate, qty: 1 }], idempotencyKey: 'n3' }), 'not_found');
  refused(n.run('container_keep', { keepId: k.id, takeBack: true, idempotencyKey: 'n4' }), 'not_found');
  assert.deepEqual(n.must('container_list', {}).containers, []);
  assert.equal(n.must('container_balance', {}).total, 0);
  const seen = n.must('container_balance', { contactId: d.w.contactId });
  assert.deepEqual([seen.total, seen.invoices, seen.notes, seen.keeps], [0, [], [], []]);
  for (const t of ['container_keep_line', 'container_content']) copyRowsToNeighbour(d.w, t);
  assert.deepEqual(d.balance({ contactId: d.w.contactId }), before);
});

test('random days of a drinks dealer: the account agrees with the balance after every act, and nothing goes below zero', () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let done = 0;
  for (let run = 0; run < 12; run++) {
    const d = dealer({ settings: { 'containers.return_note': run % 2 ? 'issue' : 'draft' } });
    const invoices = [];
    const notes = [];
    const keeps = [];
    for (let step = 0; step < 25; step++) {
      const act = rnd(8);
      let r = { ok: false };
      if (act < 2) invoices.push(d.bill([d.line(d.bottle, 1 + rnd(50)), d.line(d.crate, 1 + rnd(6), { unitPriceMinor: 1000 + 100 * rnd(4) })])), (r = { ok: true });
      else if (act === 2) { r = d.back(1 + rnd(5)); if (r.ok) notes.push(...r.creditNotes.map((c) => c.creditNoteId)); }
      else if (act === 3) { r = d.keep(1 + rnd(4), { taxCode: rnd(2) ? 'UST81' : 'none' }); if (r.ok) keeps.push(r.keep.id); }
      else if (act === 4 && notes.length) r = d.issueNote(notes[rnd(notes.length)]);
      else if (act === 5 && notes.length) r = d.cancel(notes[rnd(notes.length)]);
      else if (act === 6 && keeps.length) r = d.w.run('container_keep', { keepId: keeps[rnd(keeps.length)], takeBack: true, idempotencyKey: d.w.key('tb') });
      else if (act === 7 && invoices.length) r = d.cancel(invoices[rnd(invoices.length)]);
      if (r.ok) done += 1;
      d.agrees(`run ${run} step ${step} act ${act}`);
      for (const i of d.balance({ contactId: d.w.contactId }).invoices) assert.ok(i.stillOut >= 0 && i.stillOut <= i.qty, JSON.stringify(i));
    }
  }
  assert.ok(done > 120, `only ${done} acts went through`);
});

test('the VAT closes on the goods: neither a crate that is kept nor one that comes back last leaves a Rappen on 2200', () => {
  for (const [bottles, price] of [[3, 105], [4, 155], [5, 95], [6, 190], [7, 330], [10, 125]])
    for (const crate of ['kept', 'back last', 'back first']) {
      const d = dealer({ settings: { 'containers.return_note': 'issue' } });
      const inv = d.bill([d.line(d.bottle, bottles, { unitPriceMinor: price }), d.line(d.crate, 1)]);
      if (crate === 'kept') must(d.keep(1));
      if (crate === 'back first') must(d.back(1));
      const half = Math.floor(bottles / 2);
      must(d.credit(inv, 1, half));
      must(d.credit(inv, 1, bottles - half));
      const note = `${bottles} x ${price}, ${crate}`;
      assert.equal(d.account('2200'), 0, `2200 ${note}`);
      if (crate === 'back last') {
        const back = must(d.back(1)).creditNotes[0];
        assert.equal(d.w.store.db.prepare('SELECT total_minor FROM document WHERE id = ?').pluck().get(back.creditNoteId), 1200, `the note reads what the crate cost ${note}`);
      }
      assert.deepEqual([d.account('2200'), d.account('3200'), d.account('1100')], [0, crate === 'kept' ? 1200 : 0, crate === 'kept' ? -1200 : 0], note);
      d.agrees(note);
    }
});

test('a credit note over an invoice whose deposits were all kept is refused, not left as an empty draft', () => {
  const d = dealer();
  const inv = d.bill([d.line(d.crate, 2)]);
  const k = must(d.keep(2)).keep;
  const documents = d.count('document');
  const full = (key) => d.w.run('create_credit_note', { fromInvoiceId: inv, mode: 'full', reason: 'storno', idempotencyKey: key });
  refused(full('cn1'), 'nothing_to_credit', { fromInvoiceId: inv });
  assert.equal(d.count('document'), documents);
  // The refusal is no answer kept for the key: once a deposit is taken back the same call works.
  d.w.must('container_keep', { keepId: k.id, takeBack: true, idempotencyKey: 'tb' });
  must(full('cn1'));
});

test('an approval holds when nothing it rests on moved, and is stale when a crate came back, was kept, or a setting it reads changed', () => {
  const world = () => {
    const fx = conformanceFixture();
    let n = 0;
    const owner = (verb, input) => getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input, idempotencyKey: `o${n++}` });
    const agent = (verb, input) => handleRest(verb, { workspaceId: fx.workspaceId, ...input, idempotencyKey: `a${n++}` }, { ...fx.deps, actor: 'agent' }).body;
    must(owner('vat_seed_defaults', {}));
    must(owner('set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' }));
    must(owner('settings_set', { key: 'containers.deposits', value: 'on' }));
    const contactId = must(owner('create_contact', { partyRole: 'customer', name: 'Gasthof Linde' })).contact.id;
    const container = (name) => {
      const id = must(owner('create_item', { name, defaultUnitPriceMinor: 1200 })).item.id;
      must(owner('container_set', { itemId: id }));
      return id;
    };
    const crate = container('Harass');
    const pallet = container('Palette');
    const bill = (itemId, qty) => {
      const doc = must(owner('create_document', { type: 'invoice', contactId, lines: [{ itemId, description: 'Pfand', quantityMilli: qty * 1000, unitPriceMinor: 1200, taxCode: 'none' }] }));
      must(owner('issue_invoice', { invoiceId: doc.document.id }));
      return doc.document.id;
    };
    const oldest = bill(crate, 5);
    bill(crate, 5);
    const bankAccountId = fx.deps.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").pluck().get(fx.workspaceId);
    const lose = (minor) =>
      must(owner('record_payment', { direction: 'incoming', date: '2026-07-16', amountMinor: 6000 - minor, bankAccountId, intent: 'post_payment', contactId, allocations: [{ documentId: oldest, amountMinor: 6000 - minor, writeOffMinor: minor }] }));
    return { owner, agent, contactId, crate, pallet, bill, oldest, lose };
  };
  const moves = {
    'a newer invoice': (s) => s.bill(s.crate, 1),
    'another container': (s) => s.bill(s.pallet, 1),
    'the setting for the return': (s) => s.owner('settings_set', { key: 'containers.return_note', value: 'issue' }),
    'the setting for the keep': (s) => s.owner('settings_set', { key: 'containers.kept_account', value: '3400' }),
    'one came back': (s) => s.owner('container_return', { contactId: s.contactId, lines: [{ itemId: s.crate, qty: 1 }] }),
    'the invoice it takes from was cancelled': (s) => must(s.owner('transition_document', { documentId: s.oldest, to: 'cancelled' })),
    'a loss that holds the oldest back': (s) => s.lose(3000),
    'a loss that leaves enough of the oldest': (s) => s.lose(5),
    'one was kept': (s) => s.owner('container_keep', { contactId: s.contactId, taxCode: 'none', lines: [{ itemId: s.crate, qty: 1 }] }),
  };
  const stale = {
    container_return: ['the setting for the return', 'a loss that holds the oldest back', 'the invoice it takes from was cancelled', 'one came back', 'one was kept'],
    container_keep: ['the setting for the keep', 'the invoice it takes from was cancelled', 'one came back', 'one was kept'],
    // A loss moves what comes back beside it, so other containers would be kept.
    beside: ['the setting for the keep', 'a loss that holds the oldest back', 'a loss that leaves enough of the oldest', 'the invoice it takes from was cancelled', 'one came back', 'one was kept'],
  };
  for (const [verb, extra, set = verb] of [['container_return', {}], ['container_keep', { taxCode: 'UST81' }], ['container_keep', { taxCode: 'UST81', beside: 3 }, 'beside']])
    for (const [name, move] of Object.entries(moves)) {
      const s = world();
      const drafted = s.agent(verb, { contactId: s.contactId, lines: [{ itemId: s.crate, qty: 3 }], ...extra, ...(extra.beside === undefined ? {} : { beside: [{ itemId: s.crate, qty: extra.beside }] }) });
      assert.ok(drafted.actionId, JSON.stringify(drafted));
      move(s);
      const answer = s.owner('approve_drafted_action', { actionId: drafted.actionId });
      assert.equal(answer.ok ? 'ok' : answer.error, stale[set].includes(name) ? 'vorschlag_stale' : 'ok', `${set}: ${name}`);
    }
});

test('an agent seat does not mark an item as a container unasked: it is drafted behind the catalog dial, like every write of the item master', () => {
  const fx = conformanceFixture();
  let n = 0;
  const owner = (verb, input) => getAction(verb).run({ ...fx.deps, actor: 'studio' }, { workspaceId: fx.workspaceId, ...input, idempotencyKey: `o${n++}` });
  const agent = (verb, input) => handleRest(verb, { workspaceId: fx.workspaceId, ...input, idempotencyKey: `a${n++}` }, { ...fx.deps, actor: 'agent' }).body;
  const marked = () => fx.deps.store.db.prepare('SELECT COUNT(*) FROM container_item WHERE workspace_id = ?').pluck().get(fx.workspaceId);
  must(owner('vat_seed_defaults', {}));
  must(owner('settings_set', { key: 'containers.deposits', value: 'on' }));
  const keg = must(owner('create_item', { name: 'Fass 20 l', defaultUnitPriceMinor: 3000 })).item.id;
  // Which VAT code a kept deposit of this container carries is decided here: the agent proposes it, a person decides.
  const drafted = agent('container_set', { itemId: keg, keptTaxCode: 'UST81' });
  assert.ok(drafted.actionId, JSON.stringify(drafted));
  assert.equal(marked(), 0, 'nothing is marked while the proposal waits');
  must(owner('approve_drafted_action', { actionId: drafted.actionId }));
  assert.equal(marked(), 1);
  assert.equal(fx.deps.store.db.prepare('SELECT kept_tax_code FROM container_item WHERE workspace_id = ? AND item_id = ?').pluck().get(fx.workspaceId, keg), 'UST81', 'the approval writes what was proposed');
  // A person in the Studio marks it at once, as before.
  const crate = must(owner('create_item', { name: 'Harass 12er', defaultUnitPriceMinor: 1200 })).item.id;
  must(owner('container_set', { itemId: crate }));
  assert.equal(marked(), 2);
});

test('the till does not sell a container: refused before anything is booked, and on account it is a deposit like any other', () => {
  const t = posWorld();
  t.set('containers.deposits', 'on');
  const item = (name, price, extra) => must(t.c('create_item', { name, defaultUnitPriceMinor: price, ...extra, idempotencyKey: name })).item.id;
  const crate = item('Harass', 1200, {});
  const juice = item('Saft', 1081, { defaultTaxCode: 'UST81' });
  must(t.c('container_set', { itemId: crate, idempotencyKey: 'c' }));
  const sell = (key, lines, extra = { tenders: [{ tender: 'cash', amountMinor: 5000 }] }) => t.c('pos_sale_post', { lines, ...extra, idempotencyKey: key });
  const entries = t.count('journal_entry');
  refused(sell('s1', [{ itemId: juice, quantity: 1 }, { itemId: crate, quantity: 1 }]), 'container_not_at_till', { field: 'lines[1].itemId', itemId: crate });
  refused(sell('s2', [{ itemId: crate, quantity: 1, taxCode: 'none' }]), 'container_not_at_till');
  assert.equal(t.count('journal_entry'), entries);
  must(sell('s3', [{ itemId: juice, quantity: 1 }]));
  const contactId = must(t.c('create_contact', { partyRole: 'customer', name: 'Gasthof Linde', idempotencyKey: 'ct' })).contact.id;
  refused(sell('s4', [{ itemId: crate, quantity: 1, taxCode: 'UST81' }], { onAccount: true, contactId }), 'container_not_at_till');
  const { documentId } = must(sell('s5', [{ itemId: crate, quantity: 1, taxCode: 'none' }], { onAccount: true, contactId })).sale;
  must(t.c('issue_invoice', { invoiceId: documentId, idempotencyKey: 'iss' }));
  assert.equal(t.c('container_balance', {}).depositMinor, 1200);
});

test('a reminder fee takes its VAT from the goods, not from the deposit beside them', () => {
  const d = dealer();
  at(d, '2026-05-01');
  const feeAccount = d.w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '3600'").pluck().get(d.w.workspaceId);
  d.w.must('set_creditor_profile', { creditorName: 'Mosterei Seeblick AG', address: { street: 'Seeweg', buildingNo: '7', zip: '6000', town: 'Luzern', country: 'CH' }, qrIban: 'CH4431999123000889012' });
  const level = (n, feeMinor, extra = {}) => ({ level: n, daysOverdue: n * 10, feeMinor, ...extra });
  d.w.must('set_dunning_config', { levels: [level(1, 3000, { bookFee: true, feeIncomeAccountId: feeAccount }), level(2, 0), level(3, 0)], idempotencyKey: 'dc' });
  d.bill([d.line(d.bottle, 24), d.line(d.crate, 10)], { dueDate: '2026-05-31' });
  const vat = d.account('2200');
  at(d, '2026-07-16');
  const run = d.w.must('propose_dunning_run', { idempotencyKey: 'p' });
  d.w.must('issue_dunning_run', { runId: run.runId, confirmed: true, idempotencyKey: 'i' });
  // 30.00 at 8.1 % inside: 2.25, all of it, though three quarters of the invoice are deposits.
  assert.deepEqual([d.account('2200') - vat, d.account('3600')], [225, 2775]);
  d.agrees();
});

test('a deposit in another currency, or in a unit that is not one container, is refused by position and reason', () => {
  const d = dealer();
  d.w.must('record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-07-16', idempotencyKey: 'fx' });
  refused(d.issue(d.draft([d.line(d.crate, 1)], { currency: 'EUR' })), 'deposit_line_invalid', { reason: 'currency' });
  d.set('items.units', 'on');
  d.w.must('update_item', { itemId: d.crate, patch: { unit: 'piece' } });
  d.w.must('item_unit_set', { itemId: d.crate, unit: 'Stapel', num: 6, den: 1, idempotencyKey: 'u' });
  refused(d.issue(d.draft([d.line(d.crate, 1, { unit: 'Stapel', unitNum: 6, unitDen: 1 })])), 'deposit_line_invalid', { reason: 'unit' });
  assert.deepEqual([d.count('container_deposit'), d.account('2210')], [0, 0]);
});

test('a book without VAT keeps a deposit without a code, and takes none', () => {
  const d = dealer({ book: { registered: false } });
  d.bill([d.line(d.crate, 2, { taxCode: undefined })]);
  const kept = must(d.w.run('container_keep', { contactId: d.w.contactId, lines: [{ itemId: d.crate, qty: 1 }], idempotencyKey: 'k' })).keep;
  assert.deepEqual([kept.amountMinor, kept.taxMinor, d.account('3200'), d.account('2200')], [1200, 0, 1200, 0]);
  assert.equal(d.w.store.db.prepare('SELECT COUNT(*) FROM journal_line WHERE entry_id = ? AND tax_code IS NOT NULL').pluck().get(kept.entryId), 0);
  d.agrees();
});

test('a crate that comes back does not open its order again, whatever the company chose for credit notes', () => {
  for (const effect of ['bill_again', 'goods_back', 'ask']) {
    const d = dealer({ settings: { 'containers.return_note': 'issue', 'sales_orders.credit_effect': effect } });
    const order = d.w.must('sales_order_create', { contactId: d.w.contactId, lines: [d.line(d.bottle, 48), d.line(d.crate, 2)], idempotencyKey: 'so' }).salesOrder.id;
    d.w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'soc' });
    const made = d.w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'soi' });
    must(d.issue((made.document ?? made.invoice)?.id ?? made.invoiceId));
    const lines = () => JSON.stringify(d.w.must('sales_order_get', { salesOrderId: order }).lines ?? d.w.must('sales_order_get', { salesOrderId: order }).salesOrder.lines);
    const before = lines();
    assert.ok(before.length > 20);
    must(d.back(1));
    assert.equal(lines(), before, effect);
    d.agrees(effect);
  }
});

test('the same container twice in one call is one ask', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  d.bill([d.line(d.crate, 3)]);
  const twice = { lines: [{ itemId: d.crate, qty: 1 }, { itemId: d.crate, qty: 1 }] };
  const before = d.count('journal_entry');
  for (const r of [d.back(0, twice), d.keep(0, twice)]) refused(r, 'invalid_input', { field: 'lines', index: 1 });
  assert.deepEqual([d.count('journal_entry'), d.balance().stillOut], [before, 3]);
});

test('US-C00.6: the deposit of an erased customer is still paid back or kept, and nobody writes about them again', () => {
  const d = dealer({ settings: { 'containers.return_note': 'issue' } });
  const inv = d.bill([d.line(d.crate, 3)]);
  must(d.pay(inv, 3600, 0));
  d.w.must('contacts_anonymise', { contactId: d.w.contactId, idempotencyKey: 'erase' });
  must(d.back(1));
  refused(d.keep(1, { reason: 'Erfunden Muster hat sie behalten' }), 'contact_erased');
  must(d.keep(1));
  assert.equal(d.account('2210'), 1200);
  d.agrees();
  refused(d.w.run('create_document', { type: 'invoice', contactId: d.w.contactId, lines: [d.line(d.crate, 1)], idempotencyKey: 'new' }), 'contact_erased');
});

/** A slip as the page asks for it, and what the acts then book. */
const slipOf = (d, back, kept, extra = {}) => d.balance({ contactId: d.w.contactId, back: back > 0 ? [{ itemId: d.crate, qty: back }] : [], kept: kept > 0 ? [{ itemId: d.crate, qty: kept }] : [], ...extra }).plan;

test('a slip says what it would book, from the code that books it, and writes nothing', () => {
  const d = dealer();
  d.bill([d.line(d.crate, 10)]);
  d.bill([d.line(d.crate, 5, { unitPriceMinor: 1000 })]);
  const before = [d.count('journal_entry'), d.count('document'), d.count('audit_log')];
  const plan = slipOf(d, 12, 2, { taxCode: 'UST81' });
  assert.deepEqual([d.count('journal_entry'), d.count('document'), d.count('audit_log')], before);
  assert.deepEqual(plan.back.creditNotes.map((n) => [n.amountMinor, n.lines.map((l) => [l.qty, l.unitMinor, l.amountMinor])]), [[12000, [[10, 1200, 12000]]], [2000, [[2, 1000, 2000]]]]);
  assert.deepEqual([plan.back.amountMinor, plan.back.refusal, plan.kept.refusal, plan.kept.taxed, plan.kept.taxCodes], [14000, null, null, true, ['UST81']]);
  assert.deepEqual([plan.kept.amountMinor, plan.kept.taxMinor, plan.kept.lines.map((l) => [l.qty, l.unitMinor])], [2000, 150, [[2, 1000]]]);
  assert.deepEqual(plan.takes.map((t) => [t.position, t.back, t.kept]), [[1, 10, 0], [1, 2, 2]]);
  const kept = must(d.keep(2, { taxCode: 'UST81', beside: [{ itemId: d.crate, qty: 12 }] })).keep;
  assert.deepEqual([kept.amountMinor, kept.taxMinor], [plan.kept.amountMinor, plan.kept.taxMinor]);
  assert.deepEqual(must(d.back(12)).creditNotes.map((n) => [n.invoiceId, n.amountMinor]), plan.back.creditNotes.map((n) => [n.invoiceId, n.amountMinor]));
  d.agrees();
});

test('without beside a keep takes the oldest as ever, and an empty beside is none', () => {
  for (const beside of [undefined, []]) {
    const d = dealer();
    d.bill([d.line(d.crate, 1)]);
    d.bill([d.line(d.crate, 5, { unitPriceMinor: 1000 })]);
    assert.equal(must(d.keep(1, beside === undefined ? {} : { beside })).keep.amountMinor, 1200);
  }
});

test('what stands beside is not kept as well: refused with what is free, and a wrong beside is refused as such', () => {
  const d = dealer();
  d.bill([d.line(d.crate, 5)]);
  const before = d.count('journal_entry');
  refused(d.keep(3, { beside: [{ itemId: d.crate, qty: 3 }] }), 'containers_not_out', { stillOut: 5, inDrafts: 0, free: 2 });
  refused(d.keep(1, { beside: [{ itemId: d.crate, qty: 6 }] }), 'containers_not_out', { beside: true });
  refused(d.keep(1, { beside: 'all' }), 'invalid_input', { field: 'beside' });
  assert.equal(d.count('journal_entry'), before);
  must(d.keep(2, { beside: [{ itemId: d.crate, qty: 3 }] }));
});

test('a slip names what the act would refuse: too many, the missing code, the day, the loss', () => {
  const d = dealer();
  d.bill([d.line(d.crate, 5)]);
  assert.equal(slipOf(d, 6, 0).back.refusal.error, 'containers_not_out');
  const noCode = slipOf(d, 0, 2).kept;
  assert.deepEqual([noCode.refusal.error, noCode.amountMinor, noCode.taxMinor, noCode.taxCodes], ['needs_tax_code', 2400, null, [null]]);
  const early = slipOf(d, 0, 2, { onDay: '2026-01-05', taxCode: 'none' }).kept;
  assert.deepEqual([early.refusal.error, early.refusal.reason, early.amountMinor], ['invalid_input', 'before_the_invoice', 2400]);
  assert.ok(early.refusal.firstDay);
  refused(d.w.run('container_balance', { back: [] }), 'invalid_input', { field: 'contactId' });
  refused(d.w.run('container_balance', { contactId: d.w.contactId, back: [], asOf: '2026-07-01' }), 'invalid_input', { field: 'asOf' });
  refused(d.w.run('container_balance', { contactId: d.w.contactId, kept: [], onDay: '2999-01-01' }), 'invalid_input', { field: 'onDay' });
  assert.equal(d.balance({ contactId: d.w.contactId }).plan, undefined);
});

test('beside a loss a slip books what it says in either order, and the kept ones leave payable what goes back', () => {
  for (const rule of ['cap', 'refuse'])
    for (const first of ['back', 'keep']) {
      const d = dealer({ settings: { 'containers.return_note': 'issue', 'payments.credit_after_write_off': rule } });
      const old = d.bill([d.line(d.crate, 10)]);
      const fresh = d.bill([d.line(d.crate, 4, { unitPriceMinor: 1000 })]);
      must(d.pay(old, 12000 - 3600, 3600)); // three crates were never paid
      const plan = slipOf(d, rule === 'cap' ? 7 : 4, 2, { taxCode: 'none' });
      assert.deepEqual([plan.back.refusal, plan.kept.refusal], [null, null], `${rule} ${first}`);
      assert.deepEqual(plan.back.creditNotes.map((n) => n.invoiceId), [rule === 'cap' ? old : fresh]);
      const back = () => assert.deepEqual(must(d.back(rule === 'cap' ? 7 : 4)).creditNotes.map((n) => [n.invoiceId, n.amountMinor]), plan.back.creditNotes.map((n) => [n.invoiceId, n.amountMinor]));
      if (first === 'back') back();
      const keep = must(d.keep(2, first === 'keep' ? { beside: [{ itemId: d.crate, qty: rule === 'cap' ? 7 : 4 }] } : {})).keep;
      if (first === 'keep') {
        assert.equal(keep.amountMinor, plan.kept.amountMinor);
        back();
      }
      d.agrees(`${rule} ${first}`);
    }
});

test('a slip after a loss that forbids every credit note is refused as the act refuses it', () => {
  const d = dealer({ settings: { 'payments.credit_after_write_off': 'refuse' } });
  const old = d.bill([d.line(d.crate, 10)]);
  must(d.pay(old, 11000, 1000));
  assert.equal(slipOf(d, 1, 0).back.refusal.error, d.back(1).error);
  refused(d.back(1), 'invoice_not_creditable', { reason: 'written_off' });
});

test('random slips: both acts, in either order, book the amounts the slip said', () => {
  let seed = 7;
  const next = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let round = 0; round < 12; round += 1) {
    const d = dealer({ settings: { 'containers.return_note': round % 2 ? 'issue' : 'draft' } });
    const invoices = Array.from({ length: 4 }, () => {
      const qty = 1 + next(8);
      const unitPriceMinor = 1000 + 100 * next(4);
      return { id: d.bill([d.line(d.crate, qty, { unitPriceMinor })]), gross: qty * unitPriceMinor };
    });
    if (round % 3 === 0) must(d.pay(invoices[0].id, 1, invoices[0].gross - 1));
    if (round % 3 === 1) must(d.pay(invoices[1].id, invoices[1].gross - 700, 700));
    for (let step = 0; step < 4; step += 1) {
      const row = d.balance().rows[0];
      const free = row.stillOut - row.inDrafts;
      if (free < 2) break;
      const back = 1 + next(free - 1);
      const kept = 1 + next(free - back);
      const plan = slipOf(d, back, kept, { taxCode: 'UST81' });
      const note = `round ${round} step ${step}: ${back} back, ${kept} kept`;
      const keepFirst = next(2) === 1;
      const did = {};
      const doBack = () => { did.back = d.back(back); };
      const doKeep = () => { did.keep = d.keep(kept, { taxCode: 'UST81', ...(keepFirst ? { beside: [{ itemId: d.crate, qty: back }] } : {}) }); };
      if (plan.back.refusal !== null) {
        doBack();
        assert.equal(did.back.error, plan.back.refusal.error, note);
        break;
      }
      if (plan.kept.refusal !== null) break;
      if (keepFirst) { doKeep(); doBack(); } else {
        doBack();
        // Once it is booked the slip answers anew: what stands on it is still what the next press books.
        plan.kept = slipOf(d, 0, kept, { taxCode: 'UST81' }).kept;
        doKeep();
      }
      assert.deepEqual(must(did.back).creditNotes.map((n) => [n.invoiceId, n.amountMinor]), plan.back.creditNotes.map((n) => [n.invoiceId, n.amountMinor]), note);
      assert.deepEqual([must(did.keep).keep.amountMinor, did.keep.keep.taxMinor], [plan.kept.amountMinor, plan.kept.taxMinor], note);
      d.agrees(note);
    }
  }
});

test('the history of a customer: drafts, issued and past days, none of another container or a cancelled one', () => {
  const d = dealer();
  const inv = d.bill([d.line(d.bottle, 48), d.line(d.crate, 6), d.line(d.pallet, 1)]);
  const [draft] = must(d.back(2)).creditNotes;
  const notes = (extra = {}) => d.balance({ contactId: d.w.contactId, ...extra }).notes;
  assert.deepEqual(notes().map((n) => [n.creditNoteId, n.status, n.amountMinor, n.withGoods, n.invoiceId, n.lines.map((l) => [l.position, l.qty])]), [[draft.creditNoteId, 'draft', 2400, false, inv, [[2, 2]]]]);
  assert.match(notes()[0].day, /^\d{4}-\d\d-\d\d$/);
  assert.deepEqual(d.balance({ contactId: d.w.contactId }).invoices.map((i) => i.inDrafts), [2, 0]);
  assert.deepEqual(notes({ asOf: '2026-07-31' }), [], 'a draft of today says nothing about a day');
  assert.deepEqual(notes({ itemId: d.pallet }), []);
  must(d.issueNote(draft.creditNoteId));
  assert.ok(notes()[0].number);
  assert.deepEqual(notes({ asOf: '2025-12-31' }), []);
  must(d.cancel(draft.creditNoteId));
  assert.deepEqual(notes(), []);
  const mixed = d.w.must('create_credit_note', { fromInvoiceId: inv, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000 }, { position: 2, quantityMilli: 1000 }], reason: 'x', idempotencyKey: 'mix' });
  assert.deepEqual(notes().map((n) => [n.creditNoteId, n.withGoods, n.amountMinor]), [[mixed.document.id, true, 1200]]);
  const other = d.w.must('create_contact', { name: 'Erfundene Bar', partyRole: 'customer', idempotencyKey: 'other' });
  assert.deepEqual(d.balance({ contactId: other.contact?.id ?? other.id }).notes, []);
});

test('a container is credited in whole pieces: half a one is refused on any way to a credit note', () => {
  const d = dealer();
  const id = d.bill([d.line(d.crate, 4)]);
  const note = (quantityMilli) => d.w.run('create_credit_note', { fromInvoiceId: id, mode: 'partial', orderEffect: 'none', reason: 'Leergut', lines: [{ position: 1, quantityMilli }], idempotencyKey: d.w.key('cn') });
  const before = d.count('document');
  refused(note(500), 'invalid_input', { field: 'lines[0].quantityMilli' });
  refused(note(1500), 'invalid_input', { field: 'lines[0].quantityMilli' });
  assert.equal(d.count('document'), before);
  must(d.issueNote(must(note(1000)).document.id));
  assert.equal(d.balance().stillOut, 3);
  d.agrees();
});

test('a slip on a locked day says so before the press, as the act does', () => {
  const d = dealer();
  at(d, '2026-07-10');
  d.bill([d.line(d.crate, 4)]);
  at(d, '2026-08-10');
  d.w.must('lock_period', { period: '2026-07', kind: 'hard', idempotencyKey: 'lock' });
  const slip = { onDay: '2026-07-20', taxCode: 'UST81' };
  const plan = slipOf(d, 0, 1, slip);
  assert.equal(plan.kept.refusal.error, 'period_locked');
  refused(d.keep(1, slip), 'period_locked', { nextOpenDate: plan.kept.refusal.nextOpenDate });
  assert.equal(slipOf(d, 0, 1, { taxCode: 'UST81' }).kept.refusal, null);
});

test('beside a return that is refused a slip refuses the loss of another container too, as the act does', () => {
  const d = dealer({ settings: { 'payments.credit_after_write_off': 'refuse' } });
  const inv = d.bill([d.line(d.crate, 4)]);
  d.bill([d.line(d.pallet, 2)]);
  must(d.pay(inv, 3600, 1200));
  const back = [{ itemId: d.crate, qty: 4 }];
  const kept = [{ itemId: d.pallet, qty: 1 }];
  const plan = d.balance({ contactId: d.w.contactId, back, kept, taxCode: 'none' }).plan;
  assert.ok(plan.back.refusal);
  assert.deepEqual([plan.kept.refusal.error, plan.kept.refusal.beside], [plan.back.refusal.error, true]);
  refused(d.w.run('container_keep', { contactId: d.w.contactId, lines: kept, beside: back, taxCode: 'none', idempotencyKey: 'kb' }), plan.back.refusal.error, { beside: true });
  assert.equal(d.balance({ contactId: d.w.contactId, back: [], kept, taxCode: 'none' }).plan.kept.refusal, null);
});
