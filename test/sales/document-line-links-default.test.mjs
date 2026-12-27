// @ts-nocheck
/**
 * The item change critic's second round, 22.12.2026, class sweep: what a draft invoice line bills is matched by the
 * line's id; a line sent without one is matched by the closest content first. Every book here runs on DEFAULT settings (no `settings_set`), and every call sends
 * what the Studio sends: the lines that stay, with their ids. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { book, confirmedOrder } from './so-w0-support.mjs';
import { w0World, approvedEntry } from '../retainers/w0-support.mjs';

const ok = (r) => (assert.equal(r.ok, true, JSON.stringify(r)), r);
let n = 0;
const key = (p) => `${p}-${++n}`;

/** A line as the Studio sends it back: its id and its fields. */
const send = (l) => ({ id: l.id, ...(l.itemId ? { itemId: l.itemId } : {}), description: l.description, quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, taxCode: l.taxCode, ...(l.supplyDate ? { supplyDate: l.supplyDate } : {}) });

const noId = ({ id: _id, ...rest }) => rest;

function orderBook() {
  const w = book();
  const item = w.must('create_item', { name: 'Pflanzkübel', defaultUnitPriceMinor: 10000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const orderId = confirmedOrder(w, [
    { itemId, description: 'Pflanzkübel', quantityMilli: 1000, unitPriceMinor: 10000, taxCode: 'UST81' },
    { itemId, description: 'Pflanzkübel', quantityMilli: 5000, unitPriceMinor: 8000, taxCode: 'UST81' },
  ]);
  const inv = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
  const invoiceId = inv.invoiceId ?? inv.document?.id ?? inv.invoice?.id;
  const lines = (d) => w.must('get_document', { documentId: d }).lines;
  const links = () => w.store.db.prepare('SELECT so_line_id, invoice_id, invoice_line_id, qty FROM so_line_invoice WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
  return { w, orderId, invoiceId, lines, links };
}

for (const [name, sent] of [['ids sent (the Studio)', send], ['no ids (an agent)', (l) => noId(send(l))]]) test(`order: one of two order lines with the same article and words leaves the draft, ${name}: the one that stayed keeps its own link, and its quantity cannot be billed again`, () => {
  const { w, orderId, invoiceId, lines, links } = orderBook();
  const [, second] = lines(invoiceId);
  const was = links().find((l) => l.invoice_line_id === second.id).so_line_id;
  w.must('update_document', { documentId: invoiceId, patch: { lines: [sent(second)] }, idempotencyKey: w.key('ud') });
  assert.deepEqual(links().map((l) => l.so_line_id), [was], 'the link stays on the order line this line bills');
  if (sent === send) assert.equal(lines(invoiceId)[0].id, second.id, 'the line keeps its id');

  // What is left of the order is the line that was removed: 1 at 100.00, never the 5 at 80.00 again.
  const rest = w.must('sales_order_invoice', { salesOrderId: orderId, idempotencyKey: w.key('soi') });
  const restId = rest.invoiceId ?? rest.document?.id ?? rest.invoice?.id;
  assert.deepEqual(lines(restId).map((l) => [l.quantityMilli, l.unitPriceMinor]), [[1000, 10000]]);
});

/** A book with two approved entries (1 h and 2 h, one rate, two projects) billed on one draft, each on its own line. */
function hoursBook(tag) {
  const w = w0World({ tag });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const p2 = w.call('project_create', { name: 'Baumschnitt', contactId: w.contactId, idempotencyKey: key('p2') });
  const one = approvedEntry(w, 60);
  const logged = w.call('time_log', { userId: 'user-f', projectId: p2.project.id, startedAt: '2026-06-11T09:00:00.000Z', minutes: 120, idempotencyKey: key('log') });
  w.call('time_submit', { period: '2026-06', idempotencyKey: key('sub') });
  w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: key('app') });
  const bill = (ids) => w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: ids, idempotencyKey: key('bill') });
  const billed = bill([one, logged.entry.id]);
  assert.equal(billed.ok, true, JSON.stringify(billed));
  const read = () => w.call('get_document', { documentId: billed.invoiceId }).lines;
  const entry = (id) => ({ ...w.store.db.prepare('SELECT status, invoice_line_id FROM time_entry WHERE id = ?').get(id) });
  const on = (line) => [one, logged.entry.id].find((id) => entry(id).invoice_line_id === line.id);
  const save = (lines) => {
    const r = w.call('update_document', { documentId: billed.invoiceId, patch: { lines }, idempotencyKey: key('u') });
    assert.equal(r.ok, true, JSON.stringify(r));
  };
  return { w, bill, read, entry, on, save };
}

for (const [name, reword, sent, after] of [
  ['the same words, ids sent (the Studio)', 'Arbeit', send, {}],
  ['the same words, no ids (an agent)', 'Arbeit', (l) => noId(send(l)), {}],
  ['their own words, ids sent (the Studio)', null, send, {}],
  ['their own words, no ids (an agent)', null, (l) => noId(send(l)), {}],
  ['their own words, ids sent, the one that stays reworded in the same save', null, send, { description: 'Baumschnitt im Juni' }],
]) {
  test(`hours: two lines at one rate, the first leaves the draft, ${name}: the hours of the one that stayed stay billed, once`, () => {
    const { bill, read, entry, on, save } = hoursBook('ll');
    if (reword !== null) save(read().map((l) => ({ ...send(l), description: reword })));
    const [first, second] = read();
    const removed = on(first);
    const stayed = on(second);
    assert.ok(removed && stayed && removed !== stayed, 'each entry on its own line');
    save([{ ...sent(second), ...after }]);

    const [line] = read();
    assert.deepEqual(entry(stayed), { status: 'billed', invoice_line_id: line.id }, 'the hours the invoice still bills');
    assert.deepEqual(entry(removed), { status: 'approved', invoice_line_id: null }, 'the hours that left');
    assert.equal(bill([stayed]).ok, false, 'hours an invoice bills are never billed a second time');
    assert.equal(bill([removed]).ok, true, 'the hours that left can be billed');
  });
}

test('a save only its caller can explain is refused, names the lines and writes nothing; the answer is enough to send it right', () => {
  const { w, bill, read, entry, on } = hoursBook('fig');
  const lines = read();
  const documentId = w.store.db.prepare('SELECT document_id AS d FROM document_line WHERE id = ?').get(lines[0].id).d;
  const stays = on(lines[0]);
  const call = (next, idempotencyKey) => w.call('update_document', { documentId, patch: { lines: next }, idempotencyKey });
  const reworded = lines.map((l) => ({ ...noId(send(l)), description: `Neu: ${l.description}` }));
  const no = call(reworded, key('fg'));
  assert.deepEqual([no.ok, no.error, no.positions], [false, 'line_ids_needed', [1, 2]]);
  assert.deepEqual(no.stored.map((l) => [l.id, l.position, l.description, l.bills]), lines.map((l) => [l.id, l.position, l.description, ['hours', 'account']]));
  assert.deepEqual(read(), lines);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM idempotency WHERE verb = 'update_document'").get().n, 0, 'the refusal is not remembered');
  // The same lines with the ids of the answer: the hours stay.
  ok(call(reworded.map((l, i) => ({ ...l, id: no.stored[i].id })), key('fg')));
  assert.deepEqual([entry(stays).status, read().map((l) => l.id)], ['billed', lines.map((l) => l.id)]);
  // One line leaves for a flat fee of the same figures, said to be new: its hours are open again, and that is told.
  const [first, second] = read();
  const fee = ok(call([send(second), { id: null, description: 'Anfahrt pauschal', quantityMilli: first.quantityMilli, unitPriceMinor: first.unitPriceMinor, taxCode: first.taxCode }], key('fg')));
  assert.deepEqual(fee.warnings.map((x) => x.code), ['time_released']);
  assert.equal(entry(stays).status, 'approved');
  assert.equal(bill([stays]).ok, true);
});

test('an invoice whose lines bill nothing linked is saved without any id, as before', () => {
  const { w } = orderBook();
  const d = w.must('create_document', { type: 'invoice', contactId: w.contactId, lines: [{ description: 'Beratung', unitPriceMinor: 10000, taxCode: 'UST81' }, { description: 'Reise', unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: w.key('d') });
  const r = w.must('update_document', { documentId: d.document.id, patch: { lines: [{ description: 'Reise nach Bern', unitPriceMinor: 6000, taxCode: 'UST81' }] }, idempotencyKey: w.key('ud') });
  assert.deepEqual([r.lines.map((l) => l.description), r.warnings ?? []], [['Reise nach Bern'], []]);
});
