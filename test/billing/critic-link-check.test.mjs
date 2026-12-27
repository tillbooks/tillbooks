// @ts-nocheck
/**
 * The line link critic, 22.12.2026 (head 47d4e92d2, not the author): `billing_link_check` on healthy books. Each book is
 * made through the verbs only. The findings C1 and C2 were `todo` there and are repaired. Synthetic data only.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { bare, full, hoursDraft, key, orderDraft } from '../sales/critic-line-links-support.mjs';

const check = (w, input = {}) => {
  const r = w.call ? w.call('billing_link_check', input) : w.run('billing_link_check', input);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r;
};
const kinds = (r) => r.findings.map((f) => `${f.kind}/${f.certainty}`);
const certain = (r) => kinds(r).filter((k) => k.endsWith('certain'));

test('C1 an hour taken off the draft on purpose, beside a hand-typed line of the same figures: nothing is certain', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]], [{ description: 'Anfahrt pauschal', quantityMilli: 1000, unitPriceMinor: 16000 }]);
  b.save(b.read().slice(1).map(full));
  assert.deepEqual(b.placed(), [null, 1], 'the save itself is right');
  assert.deepEqual(certain(check(b.w)), [], 'hours_open_again');
  assert.equal(b.bill([b.ids[0]]).ok, true);
  assert.deepEqual(certain(check(b.w)), [], 'hours_billed_twice');
});

test('C2 a draft whose order quantity was raised on purpose is no contradiction yet', () => {
  const b = orderDraft([{ quantityMilli: 2000, unitPriceMinor: 10000 }]);
  b.save([{ ...full(b.read()[0]), quantityMilli: 3000 }]);
  assert.deepEqual(certain(check(b.w)), []);
});

test('C3 healthy hours: lump lines, grouped lines, an odd minute, a changed rounding, a changed text and rate: never certain', () => {
  const lump = hoursDraft([['2026-06-10', 50], ['2026-06-11', 70]], [], { 'billing.line_style': 'lump', 'billing.group_by': 'project' });
  assert.deepEqual(kinds(check(lump.w)), []);
  const odd = hoursDraft([['2026-06-10', 50], ['2026-06-11', 7], ['2026-06-11', 90]], [], { 'billing.group_by': 'day' });
  assert.deepEqual(kinds(check(odd.w)), []);
  const r = odd.w.call('settings_set', { key: 'time.rounding_step', value: '15', idempotencyKey: key('s') });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(certain(check(odd.w)), []);
  const edited = hoursDraft([['2026-06-10', 60], ['2026-06-11', 90]]);
  edited.save(edited.read().map((l) => ({ ...full(l), description: 'Beratung', unitPriceMinor: 15000 })));
  assert.deepEqual(kinds(check(edited.w)), ['hours_differ/look', 'hours_differ/look']);
});

test('C4 healthy orders: partial and full credit notes, a draft credit note, a cancelled draft, the rest billed after: no finding', () => {
  const b = orderDraft([{ quantityMilli: 2000, unitPriceMinor: 10000 }, { quantityMilli: 5000, unitPriceMinor: 8000 }]);
  assert.deepEqual(kinds(check(b.w)), []);
  b.save([full(b.read()[0]), { ...full(b.read()[1]), quantityMilli: 3000 }]);
  b.w.must('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: key('i') });
  const rest = b.invoice();
  assert.equal(typeof rest, 'string');
  assert.deepEqual(kinds(check(b.w)), []);
  const credit = b.w.run('create_credit_note', { fromInvoiceId: b.invoiceId, mode: 'partial', lines: [{ position: 2, quantityMilli: 1000, soLineId: b.so[1] }], reason: 'Rückgabe', idempotencyKey: key('c') });
  assert.equal(credit.ok, true, JSON.stringify(credit));
  assert.deepEqual(kinds(check(b.w)), []);
  b.w.must('transition_document', { documentId: rest, to: 'cancelled', idempotencyKey: key('x') });
  assert.deepEqual(kinds(check(b.w)), []);
  const again = b.invoice();
  assert.equal(typeof again, 'string', JSON.stringify(again));
  assert.deepEqual(kinds(check(b.w)), []);
});

test('C5 the read names the loss of finding 3, writes nothing', () => {
  const b = hoursDraft([['2026-06-10', 60], ['2026-06-11', 60], ['2026-06-12', 60]]);
  b.save(b.read().slice(1).map(bare));
  const dump = () => JSON.stringify(['document', 'document_line', 'time_entry', 'time_billing_release'].map((t) => b.w.store.db.prepare(`SELECT * FROM ${t}`).all()));
  const before = dump();
  const changes = b.w.store.db.prepare('SELECT total_changes() AS n').get().n;
  const r = check(b.w);
  if (b.placed()[2] === null) assert.ok(certain(r).includes('hours_open_again/certain'), JSON.stringify(kinds(r)));
  assert.equal(dump(), before);
  assert.equal(b.w.store.db.prepare('SELECT total_changes() AS n').get().n, changes);
});
