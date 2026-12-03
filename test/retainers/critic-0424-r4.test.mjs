// @ts-nocheck
/**
 * Critic 0424 round 4 (25.11.2026), the probes D1 to D4 against the Mandat lock, each asserting the FIXED behaviour.
 *  - D4 (MAJOR): one approved July entry at a EUR project rate under a CHF Mandat failed July with currency_mismatch;
 *    every later period then refused earlier_period_open and nothing inside the Mandat got out. Now the entry is left
 *    out of the Mandat (eligibility AND `mandateCoverage`), named in a `foreign_currency_time` warning, and B02 bills
 *    it by the hour; the periods bill and the Mandat closes.
 *  - D1: the same class from the other side (a EUR Mandat, a CHF entry); `retainer_update {currency}` refuses.
 *  - D2: `duplicate_document` of an uncredited Mandat draft billed the fee twice; it refuses mandate_invoice_locked
 *    until an issued credit note relieves the invoice.
 *  - D3: a credit note of an issued Mandat invoice, then July and June again (a regression: it held already).
 * Synthetic data only (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { w0World, mandat, approvedEntry, invoiceCount } from './w0-support.mjs';

const j = (x) => JSON.stringify(x).slice(0, 400);
const entry = (w, id) => w.store.db.prepare('SELECT status, invoice_line_id, rate_currency FROM time_entry WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id);
const drawsOf = (w, entryId) => w.store.db.prepare('SELECT COUNT(*) AS n FROM retainer_draws WHERE workspace_id = ? AND time_entry_id = ?').get(w.workspaceId, entryId).n;
const previewIds = (w) => {
  const p = w.call('billing_unbilled_preview', {});
  assert.equal(p.ok, true, j(p));
  return JSON.stringify(p);
};

test('D4: a EUR project rate from July under a CHF Mandat: July and August bill, the EUR hour goes to B02, the Mandat closes', () => {
  const w = w0World({ tag: 'd4', at: '2026-07-02T09:00:00.000Z' });
  // D239 P1 (pj-acct-vat-missing): a registered book bills hours only with a code, so the hours account carries one.
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  const id = mandat(w);
  const jun = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'd4-g6' });
  assert.equal(jun.ok, true, j(jun));
  const rc = w.call('rate_card_upsert', { scope: 'project', scopeRef: w.projectId, rateMinor: 15000, currency: 'EUR', validFrom: '2026-07-01', idempotencyKey: 'd4-rc' });
  assert.equal(rc.ok, true, j(rc));
  const e = approvedEntry(w, 30, '2026-07-10');
  assert.equal(entry(w, e).rate_currency, 'EUR');
  w.state.t = '2026-09-02T09:00:00.000Z';
  // Before round 4: July failed currency_mismatch and August earlier_period_open, for good.
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'd4-g7' });
  assert.equal(july.ok, true, j(july));
  assert.equal(july.overCapMinutes, 0);
  assert.deepEqual(july.warnings?.find((x) => x.code === 'foreign_currency_time'), { code: 'foreign_currency_time', entryIds: [e], currency: 'CHF', billedBy: 'billing_generate_invoice' });
  assert.equal(drawsOf(w, e), 0, 'the EUR entry is not the Mandat\'s');
  assert.equal(entry(w, e).status, 'approved');
  const due = w.call('retainer_run_due', {});
  assert.equal(due.ok, true, j(due));
  assert.deepEqual(due.failed, []);
  assert.deepEqual(due.generated.map((x) => x.periodKey), ['2026-08']);
  // B02 offers the EUR hour (coverage no longer claims it) and bills it once.
  assert.ok(previewIds(w).includes(e), 'the EUR entry is in the unbilled pile');
  const hourly = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [e], idempotencyKey: 'd4-b' });
  assert.equal(hourly.ok, true, j(hourly));
  assert.equal(entry(w, e).status, 'billed');
  const cl = w.call('retainer_close', { retainerId: id, idempotencyKey: 'd4-cl' });
  assert.equal(cl.ok, true, j(cl));
});

test('D1: a CHF entry under a EUR Mandat bills hourly; the periods bill in order; a currency patch refuses', () => {
  const w = w0World({ tag: 'd1', at: '2026-06-02T09:00:00.000Z' });
  const id = mandat(w, { currency: 'EUR' });
  const e = approvedEntry(w, 30, '2026-06-10');
  w.state.t = '2026-09-02T09:00:00.000Z';
  const jun = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'd1-g6' });
  assert.equal(jun.ok, true, j(jun));
  assert.deepEqual(jun.warnings?.find((x) => x.code === 'foreign_currency_time')?.entryIds, [e]);
  const aug = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-08', idempotencyKey: 'd1-g8' });
  assert.equal(aug.error, 'earlier_period_open', j(aug));
  assert.deepEqual(aug.openPeriodKeys, ['2026-07']);
  const due = w.call('retainer_run_due', {});
  assert.deepEqual(due.failed, [], j(due));
  assert.deepEqual(due.generated.map((x) => x.periodKey), ['2026-07', '2026-08']);
  assert.equal(invoiceCount(w), 3);
  assert.ok(previewIds(w).includes(e), 'B02 offers the CHF entry');
  const upd = w.call('retainer_update', { retainerId: id, patch: { currency: 'CHF' }, idempotencyKey: 'd1-u1' });
  assert.equal(upd.ok, false, j(upd));
  assert.equal(upd.error, 'invalid_input');
  assert.equal(upd.field, 'currency');
  assert.equal(w.store.db.prepare('SELECT currency FROM retainer WHERE id = ?').get(id).currency, 'EUR');
});

test('D2: an uncredited Mandat invoice is not duplicated; once a credit note relieves it, the copy is the manual invoice', () => {
  const w = w0World({ tag: 'd2' });
  const id = mandat(w);
  approvedEntry(w, 150, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'd2-g' });
  assert.equal(g.ok, true, j(g));
  const c = w.call('transition_document', { documentId: g.invoiceId, to: 'cancelled', overrideReason: 'weg damit', idempotencyKey: 'd2-c' });
  assert.equal(c.error, 'mandate_invoice_locked', 'an override reason does not open the lock');
  assert.equal(w.call('update_document', { documentId: g.invoiceId, patch: { lines: null }, idempotencyKey: 'd2-u' }).error, 'mandate_invoice');
  assert.equal(w.call('billing_release_time', { invoiceId: g.invoiceId, idempotencyKey: 'd2-r' }).error, 'mandate_invoice');
  // Before round 4 this copied the draft: a second fee outside the Mandat ledger.
  const d = w.call('duplicate_document', { documentId: g.invoiceId, idempotencyKey: 'd2-d' });
  assert.equal(d.ok, false, j(d));
  assert.equal(d.error, 'mandate_invoice_locked');
  assert.equal(invoiceCount(w), 1);
  const iss = w.call('issue_invoice', { invoiceId: g.invoiceId, idempotencyKey: 'd2-i' });
  assert.equal(iss.ok, true, j(iss));
  assert.equal(w.call('duplicate_document', { documentId: g.invoiceId, idempotencyKey: 'd2-d2' }).error, 'mandate_invoice_locked', 'issued, still uncredited');
  const cn = w.call('create_credit_note', { fromInvoiceId: g.invoiceId, idempotencyKey: 'd2-cn' });
  assert.equal(cn.ok, true, j(cn));
  assert.equal(w.call('duplicate_document', { documentId: g.invoiceId, idempotencyKey: 'd2-d3' }).error, 'mandate_invoice_locked', 'a draft credit relieves nothing');
  assert.equal(w.call('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: 'd2-icn' }).ok, true);
  const copy = w.call('duplicate_document', { documentId: g.invoiceId, idempotencyKey: 'd2-d4' });
  assert.equal(copy.ok, true, j(copy));
  assert.equal(invoiceCount(w), 2);
});

test('D3: a credit note of an issued Mandat invoice, then July bills and June answers its invoice (regression)', () => {
  const w = w0World({ tag: 'd3', at: '2026-07-02T09:00:00.000Z' });
  const id = mandat(w, { rollover: true });
  approvedEntry(w, 150, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'd3-g' });
  assert.equal(g.ok, true, j(g));
  const iss = w.call('issue_invoice', { invoiceId: g.invoiceId, idempotencyKey: 'd3-i' });
  assert.equal(iss.ok, true, j(iss));
  const cn = w.call('create_credit_note', { fromInvoiceId: g.invoiceId, positions: [2], idempotencyKey: 'd3-cn' });
  assert.equal(cn.ok, true, j(cn));
  approvedEntry(w, 30, '2026-06-20');
  w.state.t = '2026-08-02T09:00:00.000Z';
  const jul = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'd3-g7' });
  assert.equal(jul.ok, true, j(jul));
  assert.equal(jul.existing, false);
  const jun2 = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'd3-g6b' });
  assert.equal(jun2.ok, true, j(jun2));
  assert.equal(jun2.existing, true);
  assert.equal(jun2.invoiceId, g.invoiceId);
});
