// @ts-nocheck
/**
 * US-A17.19 (kr-dup-bill): a bill that may already be there is named with its reasons, and `refuse` refuses on the
 * number only. The import keeps skipping on the exact number: a skipped bill is a missing bill.
 * Fixtures are synthetic by construction.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { setup, addVendor, billInput, billRow, secondWorkspace, seedRate, legsOf } from './support.mjs';
import {
  createVendorBill,
  recordExpense,
  postVendorBill,
  voidVendorBill,
  updateVendorBillDraft,
  updateVendorBillReference,
  importVendorBills,
  captureIntake,
  captureCommit,
} from '../../dist/core/purchase/index.js';
import { mergeContacts } from '../../dist/core/sales/contactMerge.js';
import { settingsSet } from '../../dist/core/settings/settings.js';

const fresh = () => {
  const t = setup();
  return { t, vendor: addVendor(t.ctx, 'Synthetica Druck AG', 'v-dup') };
};
const must = (r) => { assert.equal(r.ok, true, JSON.stringify(r)); return r; };
let n = 0;
const key = (p = 'k') => `${p}-${(n += 1)}`;
const mode = (t, value) => must(settingsSet(t.ctx, { key: 'bills.duplicate_check', value, idempotencyKey: key('set') }));
/** The reasons a second bill gets, `null` when nothing is named. Another amount and day unless a case says so. */
const reasons = (r) => r.possibleDuplicates?.map((d) => d.reasons) ?? null;
const other = { amountMinor: 32430, billDate: '2026-07-09' };

test('the same groups of letters and digits are the same number; without the separators it is only similar', () => {
  const { t, vendor } = fresh();
  const first = must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'RE 2026/0815' })));
  const cases = [
    ['RE 2026/0815', [['same_number']]],
    [' re-2026-0815 ', [['same_number']]],
    ['RE.2026 / 0815', [['same_number']]],
    ['RE20260815', [['similar_number']]],
    ['RE2026-0815', [['similar_number']]],
    ['RE 2026/815', null], // a leading zero counts
    ['RE 2026/0816', null],
    ['RE 20\u200B26/0815', [['same_number']]], // an invisible character from a copied text
    ['ＲＥ ２０２６/０８１５', [['same_number']]], // full-width letters and digits
    ['///', null],
    [undefined, null],
  ];
  for (const [vendorReference, expected] of cases) {
    const second = must(createVendorBill(t.ctx, billInput(t, vendor, { ...other, ...(vendorReference === undefined ? {} : { vendorReference }) })));
    assert.deepEqual(reasons(second), expected, String(vendorReference));
    if (expected !== null) {
      assert.deepEqual(second.possibleDuplicateOf, [first.vendorBillId]);
      assert.equal(second.possibleDuplicates[0].vendorReference, 'RE 2026/0815');
    } else assert.equal('possibleDuplicateOf' in second, false);
    must(voidVendorBill(t.ctx, { vendorBillId: second.vendorBillId, reason: 'nur geprüft', idempotencyKey: key('v') })); // a voided bill does not count
  }
});

test('the same amount on the same day is named, also without a number; another currency, day, amount or supplier is not', () => {
  const { t, vendor } = fresh();
  const first = must(recordExpense(t.ctx, billInput(t, vendor, {})));
  seedRate(t.ctx, { currency: 'EUR', rate: '0.94', asOf: '2026-07-01' });
  assert.deepEqual(reasons(must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'P-77' })))), [['same_amount_and_day']]);
  assert.equal(reasons(must(createVendorBill(t.ctx, billInput(t, vendor, { billDate: '2026-07-02' })))), null);
  assert.equal(reasons(must(createVendorBill(t.ctx, billInput(t, vendor, { amountMinor: 108105 })))), null);
  assert.equal(reasons(must(createVendorBill(t.ctx, billInput(t, vendor, { currency: 'EUR', fxRate: '0.94' })))), null);
  assert.equal(reasons(must(createVendorBill(t.ctx, billInput(t, addVendor(t.ctx, 'Andere Druckerei GmbH', 'v-o'), {})))), null);
  assert.equal(billRow(t.store, t.workspaceId, first.vendorBillId).status, 'posted');
});

test('refuse stops the same number until it is confirmed, and never two bills that only share amount, day or digits', () => {
  const { t, vendor } = fresh();
  mode(t, 'refuse');
  const first = must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: '1-12' })));
  const refused = createVendorBill(t.ctx, billInput(t, vendor, { ...other, vendorReference: ' 1-12 ' }));
  assert.equal(refused.error, 'possible_duplicate');
  assert.deepEqual(refused.duplicateOf, [first.vendorBillId]);
  assert.equal(recordExpense(t.ctx, billInput(t, vendor, { ...other, vendorReference: '1-12' })).error, 'possible_duplicate');
  // Another spelling is named, not refused: it went in before, and not every door can confirm.
  const spelled = must(recordExpense(t.ctx, billInput(t, vendor, { ...other, amountMinor: 777, vendorReference: '1 12' })));
  assert.deepEqual(reasons(spelled), [['same_number']]);
  must(voidVendorBill(t.ctx, { vendorBillId: spelled.vendorBillId, reason: 'nur geprüft', idempotencyKey: key('v') }));
  const similar = must(createVendorBill(t.ctx, billInput(t, vendor, { ...other, vendorReference: '11-2' })));
  assert.deepEqual(reasons(similar), [['similar_number']]);
  const ticket = must(recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'T-2' })));
  assert.deepEqual(reasons(ticket), [['same_amount_and_day']]);
  must(createVendorBill(t.ctx, billInput(t, vendor, { ...other, vendorReference: '1-12', confirmDuplicate: true })));

  const draft = must(createVendorBill(t.ctx, billInput(t, vendor, { amountMinor: 5000, vendorReference: 'X-9' })));
  const edit = updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, vendorReference: '1-12', idempotencyKey: key() });
  assert.equal(edit.error, 'possible_duplicate');
  assert.equal(edit.vendorBillId, draft.vendorBillId);
  assert.equal(billRow(t.store, t.workspaceId, draft.vendorBillId).vendor_reference, 'X-9');
  must(updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, vendorReference: '1-12', confirmDuplicate: true, idempotencyKey: key() }));
  must(updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, vendorReference: 'X-9', idempotencyKey: key() }));
  // A draft is never its own duplicate.
  assert.equal(reasons(must(updateVendorBillDraft(t.ctx, { vendorBillId: draft.vendorBillId, title: 'Plakate', idempotencyKey: key() }))), null);
});

test('off names nothing anywhere', () => {
  const { t, vendor } = fresh();
  mode(t, 'off');
  must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'A-1' })));
  const second = must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'A-1' })));
  assert.equal(reasons(second), null);
  assert.equal(reasons(must(postVendorBill(t.ctx, { vendorBillId: second.vendorBillId, idempotencyKey: key() }))), null);
  assert.equal(reasons(must(updateVendorBillReference(t.ctx, { vendorBillId: second.vendorBillId, vendorReference: 'A 1', idempotencyKey: key() }))), null);
});

test('signs only: the same as itself, no similar number, and an answer names at most 20 bills', () => {
  const { t, vendor } = fresh();
  for (let i = 0; i < 22; i += 1) must(createVendorBill(t.ctx, billInput(t, vendor, { ...other, amountMinor: 1000 + i, vendorReference: '---' })));
  const next = must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: '---' })));
  assert.equal(next.possibleDuplicates.length, 20);
  assert.ok(next.possibleDuplicates.every((d) => d.reasons.join() === 'same_number'));
  assert.equal(reasons(must(createVendorBill(t.ctx, billInput(t, vendor, { ...other, vendorReference: '###' })))), null);
  mode(t, 'refuse');
  assert.equal(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: '---' })).error, 'possible_duplicate');
});

test('posting a draft names the bill that arrived since, books the same entry, and a replay answers the same', () => {
  const { t, vendor } = fresh();
  mode(t, 'refuse');
  const draft = must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'B-1' })));
  assert.equal(reasons(draft), null);
  const later = must(recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'B-1', confirmDuplicate: true })));
  const input = { vendorBillId: draft.vendorBillId, idempotencyKey: key() };
  const posted = must(postVendorBill(t.ctx, input));
  assert.deepEqual(posted.possibleDuplicateOf, [later.vendorBillId]);
  assert.deepEqual(reasons(posted), [['same_number', 'same_amount_and_day']]);
  const entry = (id) => legsOf(t.store, billRow(t.store, t.workspaceId, id).entry_id);
  const bare = (legs) => legs.map(({ id, entry_id, ...l }) => l);
  assert.deepEqual(bare(entry(draft.vendorBillId)), bare(entry(later.vendorBillId)));
  const before = t.store.db.prepare('SELECT COUNT(*) AS c FROM journal_entry').get().c;
  assert.deepEqual(postVendorBill(t.ctx, input), posted);
  assert.equal(t.store.db.prepare('SELECT COUNT(*) AS c FROM journal_entry').get().c, before);
});

test('a corrected number is compared by number only', () => {
  const { t, vendor } = fresh();
  const first = must(recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'C-1' })));
  const second = must(recordExpense(t.ctx, billInput(t, vendor, { vendorReference: 'C-2' })));
  assert.equal(reasons(must(updateVendorBillReference(t.ctx, { vendorBillId: second.vendorBillId, vendorReference: 'C-3', idempotencyKey: key() }))), null);
  const hit = must(updateVendorBillReference(t.ctx, { vendorBillId: second.vendorBillId, vendorReference: 'c/1', idempotencyKey: key() }));
  assert.deepEqual(hit.possibleDuplicateOf, [first.vendorBillId]);
  assert.deepEqual(reasons(hit), [['same_number']]);
});

test('a merged supplier is the same supplier; another workspace is never looked at (§H-TENANT)', () => {
  const { t, vendor } = fresh();
  const old = addVendor(t.ctx, 'Synthetica Druck (alt)', 'v-old');
  // Posted: a merge moves a draft to the survivor, a posted bill keeps the old id.
  const first = must(recordExpense(t.ctx, billInput(t, old, { vendorReference: 'D-1' })));
  must(mergeContacts(t.ctx, { sourceId: old, targetId: vendor, idempotencyKey: key('m') }));
  assert.deepEqual(must(createVendorBill(t.ctx, billInput(t, vendor, { ...other, vendorReference: 'D 1' }))).possibleDuplicateOf, [first.vendorBillId]);

  const b = secondWorkspace(t);
  // A bill of the other workspace that names this very supplier id (a draft moved by hand: a posted row is immutable).
  const foreign = must(createVendorBill(t.ctx, billInput(t, vendor, { ...other, vendorReference: 'T-1' })));
  t.store.db.pragma('foreign_keys = OFF');
  t.store.db.prepare('UPDATE vendor_bill SET workspace_id = ? WHERE id = ?').run(b.workspaceId, foreign.vendorBillId);
  assert.equal(reasons(must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'T-1', billDate: '2026-07-20' })))), null);
});

test('the import skips the exact number only; a row that looks like an earlier bill is imported and named', () => {
  const { t, vendor } = fresh();
  const first = must(createVendorBill(t.ctx, billInput(t, vendor, { vendorReference: 'SD-2026-7' })));
  const csv = [
    'supplier;invoice_number;bill_date;due_date;amount;tax_code;account;text',
    'Synthetica Druck AG; sd-2026-7;2026-07-09;;324.30;VST-M;6500;',
    'Synthetica Druck AG;SD-2026/7;2026-07-10;;324.30;VST-M;6500;',
    'Synthetica Druck AG;;2026-07-01;;1081.00;VST-M;6500;',
    'Synthetica Druck AG;SD-2026-8;2026-07-11;;324.30;VST-M;6500;',
  ].join('\n');
  mode(t, 'refuse'); // the strictest setting must not shut a lookalike out
  const res = must(importVendorBills(t.ctx, { csv, idempotencyKey: key('imp') }));
  assert.deepEqual(res.refused, []);
  assert.deepEqual(res.skipped.map((s) => s.line), [2]);
  assert.deepEqual(res.created.map((c) => [c.line, reasons(c)]), [[3, [['same_number']]], [4, [['same_amount_and_day']]], [5, null]]);
  assert.deepEqual(res.created[0].possibleDuplicates[0].vendorBillId, first.vendorBillId);
});

test('a captured bill names the earlier one as a typed bill does, under refuse too', () => {
  const { t, vendor } = fresh();
  mode(t, 'refuse');
  const first = must(createVendorBill(t.ctx, billInput(t, vendor, { billDate: '2026-03-01', vendorReference: 'CAP-1' })));
  const captureId = must(captureIntake(t.ctx, { contentBase64: Buffer.from('synthetischer Beleg').toString('base64'), mime: 'application/pdf', filename: 'beleg.pdf', idempotencyKey: key('cap') })).captureId;
  const input = {
    captureId,
    target: { kind: 'vendor_bill', vendorId: vendor, billDate: '2026-03-01', taxCode: 'VST-M', expenseAccountId: t.acc('6500') },
    corrections: [{ key: 'amount', value: { minor: 108100, currency: 'CHF' } }],
    idempotencyKey: key('commit'),
  };
  const done = must(captureCommit(t.ctx, input));
  assert.deepEqual(done.possibleDuplicateOf, [first.vendorBillId]);
  assert.deepEqual(reasons(done), [['same_amount_and_day']]);
  assert.deepEqual(captureCommit(t.ctx, input).possibleDuplicateOf, [first.vendorBillId]);
});
