// @ts-nocheck
/**
 * Critic 0424 round 3 (24.11.2026): the void of a Mandat draft is PARKED after three FAILs (B04 US-B04.2, "Parked:
 * void of Mandat drafts"). Each case asserts the fixed behaviour:
 *  - P1 (the round 3 probe): under feeTiming advance the July fee draft mints June's carry into July and a time-only
 *    July draft bills against it; neither can be deleted (`mandate_invoice_locked`), nothing is written;
 *  - P3: an ISSUED Mandat invoice cannot be cancelled either; the credit note is the correction, and it leaves the
 *    draws and the time entries as they were;
 *  - hole 3: a line, currency, contact or Leistungsdatum patch of a Mandat draft refuses `mandate_invoice`;
 *  - hole 7: a period is not generated while an earlier one is open (`earlier_period_open`), nothing is written.
 * Synthetic data only (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { w0World, mandat, approvedEntry, invoiceCount } from './w0-support.mjs';

const live = (w, sql = '') =>
  w.store.db.prepare(`SELECT period_key, kind, minutes, invoice_id FROM retainer_draws_live WHERE workspace_id = ? ${sql} ORDER BY created_at, id`).all(w.workspaceId);
const allDraws = (w) => w.store.db.prepare('SELECT * FROM retainer_draws WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
const allSettled = (w) => w.store.db.prepare('SELECT * FROM retainer_time_settlement WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
const entries = (w) => w.store.db.prepare('SELECT id, status, invoice_line_id FROM time_entry WHERE workspace_id = ? ORDER BY id').all(w.workspaceId);
const lines = (w, id) => w.store.db.prepare('SELECT id, description, unit_price_minor FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, id);
const cancel = (w, documentId, key) => w.call('transition_document', { documentId, to: 'cancelled', idempotencyKey: key });
const sumIn = (w, p) => live(w, `AND kind='carryover_in' AND period_key='${p}'`).reduce((s, d) => s + d.minutes, 0);
const snapshot = (w) => ({ draws: allDraws(w), settled: allSettled(w), entries: entries(w), docs: invoiceCount(w) });

test('P1 advance: neither the July fee draft nor the time-only July draft that consumed its carry can be deleted', () => {
  const w = w0World({ tag: 'r3p1', at: '2026-06-05T09:00:00.000Z' });
  const id = mandat(w, { feeTiming: 'advance', rollover: true });
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r3p1-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  approvedEntry(w, 30, '2026-06-10');
  w.state.t = '2026-07-05T09:00:00.000Z';
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'r3p1-g7' });
  assert.equal(july.ok, true, JSON.stringify(july));
  assert.equal(sumIn(w, '2026-07'), 30, 'the July fee draft minted June\'s carry into July');
  approvedEntry(w, 120, '2026-07-10');
  w.state.t = '2026-08-02T09:00:00.000Z';
  const jt = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'r3p1-g7t' });
  assert.equal(jt.ok, true, JSON.stringify(jt));
  assert.notEqual(jt.invoiceId, null);
  assert.equal(jt.overCapMinutes, 30, '120 used vs 60 + 30 carry');

  const before = snapshot(w);
  for (const [doc, key] of [[july.invoiceId, 'r3p1-c7'], [jt.invoiceId, 'r3p1-c7t'], [june.invoiceId, 'r3p1-c6']]) {
    const c = cancel(w, doc, key);
    assert.equal(c.ok, false, JSON.stringify(c));
    assert.equal(c.error, 'mandate_invoice_locked');
    assert.deepEqual(snapshot(w), before, 'nothing written');
  }
  assert.equal(sumIn(w, '2026-07'), 30, 'the carry July billed against is still live');
});

test('P3: an issued Mandat invoice is not cancelled; a credit note corrects it and leaves draws and time as they were', () => {
  const w = w0World({ tag: 'r3p3' });
  const id = mandat(w, { rollover: true });
  approvedEntry(w, 90, '2026-06-10');
  const jun = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r3p3-g6' });
  assert.equal(jun.ok, true, JSON.stringify(jun));
  const iss = w.call('issue_invoice', { invoiceId: jun.invoiceId, idempotencyKey: 'r3p3-i6' });
  assert.equal(iss.ok, true, JSON.stringify(iss).slice(0, 300));
  const before = snapshot(w);

  const c = cancel(w, jun.invoiceId, 'r3p3-c6');
  assert.equal(c.ok, false, JSON.stringify(c));
  assert.equal(c.error, 'mandate_invoice_locked');
  assert.deepEqual(c.correction, ['credit_note', 'manual_invoice']);
  assert.match(c.message, /Gutschrift/);
  assert.deepEqual(snapshot(w), before);
  assert.equal(w.store.db.prepare('SELECT status FROM document WHERE id = ?').get(jun.invoiceId).status, 'issued');

  const cn = w.call('create_credit_note', { fromInvoiceId: jun.invoiceId, idempotencyKey: 'r3p3-cn' });
  assert.equal(cn.ok, true, JSON.stringify(cn).slice(0, 300));
  const icn = w.call('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: 'r3p3-icn' });
  assert.equal(icn.ok, true, JSON.stringify(icn).slice(0, 300));
  assert.equal(icn.document.totalMinor, iss.document.totalMinor, 'the full credit mirrors the invoice');
  // The Mandat ledger is untouched: same draws, same settlements, the time stays billed on the invoice's lines.
  assert.deepEqual(allDraws(w), before.draws);
  assert.deepEqual(allSettled(w), before.settled);
  assert.deepEqual(entries(w), before.entries);
  assert.ok(entries(w).every((e) => e.status === 'billed'));
  // The period stays billed once: asking again answers the issued invoice and writes nothing.
  const again = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r3p3-g6b' });
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.existing, true);
  assert.equal(again.invoiceId, jun.invoiceId);
  assert.deepEqual(allDraws(w), before.draws);
});

test('hole 3: a Mandat draft refuses a line, currency, contact or date patch (mandate_invoice); notes and due date stay free', () => {
  const w = w0World({ tag: 'r3h3' });
  const id = mandat(w);
  const e = approvedEntry(w, 150, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r3h3-g' });
  assert.equal(g.ok, true, JSON.stringify(g));
  const beforeLines = lines(w, g.invoiceId);
  const before = snapshot(w);
  const patches = [
    { lines: [{ description: 'Pauschale', quantityMilli: 1000, unitPriceMinor: 100, taxCode: 'UST81' }] },
    { currency: 'EUR' },
    { contactId: w.contactId },
    { supplyDate: '2026-06-15' },
  ];
  for (const [i, patch] of patches.entries()) {
    const u = w.call('update_document', { documentId: g.invoiceId, patch, idempotencyKey: `r3h3-u${i}` });
    assert.equal(u.ok, false, JSON.stringify(u));
    assert.equal(u.error, 'mandate_invoice');
    assert.equal(u.field, Object.keys(patch)[0]);
  }
  assert.deepEqual(lines(w, g.invoiceId), beforeLines, 'the lines (and their ids) are unchanged');
  assert.deepEqual(snapshot(w), before);
  const lineIds = new Set(beforeLines.map((l) => l.id));
  assert.ok(lineIds.has(w.store.db.prepare('SELECT invoice_line_id FROM time_entry WHERE id = ?').get(e).invoice_line_id));
  const notes = w.call('update_document', { documentId: g.invoiceId, patch: { notes: 'Danke für den Auftrag.', dueDate: '2026-08-31' }, idempotencyKey: 'r3h3-n' });
  assert.equal(notes.ok, true, JSON.stringify(notes).slice(0, 300));
  assert.deepEqual(lines(w, g.invoiceId), beforeLines);
});

test('hole 7: August is not generated while July is open (earlier_period_open); in order every period bills once', () => {
  const w = w0World({ tag: 'r3h7', at: '2026-09-02T09:00:00.000Z' });
  const id = mandat(w, { rollover: true });
  approvedEntry(w, 30, '2026-06-10');
  // Not even July before June.
  const early = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'r3h7-g7a' });
  assert.equal(early.ok, false, JSON.stringify(early));
  assert.equal(early.error, 'earlier_period_open');
  assert.deepEqual(early.openPeriodKeys, ['2026-06']);
  const jun = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r3h7-g6' });
  assert.equal(jun.ok, true, JSON.stringify(jun));
  const before = snapshot(w);
  const aug = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-08', idempotencyKey: 'r3h7-g8' });
  assert.equal(aug.ok, false, JSON.stringify(aug));
  assert.equal(aug.error, 'earlier_period_open');
  assert.deepEqual(aug.openPeriodKeys, ['2026-07']);
  assert.deepEqual(snapshot(w), before, 'nothing written');
  // The refusal was not memoised: once July is billed the same key drafts August.
  const jul = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'r3h7-g7' });
  assert.equal(jul.ok, true, JSON.stringify(jul));
  assert.equal(sumIn(w, '2026-08'), 90, 'July hands its whole hour plus June\'s 30 on to August');
  const aug2 = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-08', idempotencyKey: 'r3h7-g8' });
  assert.equal(aug2.ok, true, JSON.stringify(aug2));
  assert.equal(aug2.existing, false);
  assert.equal(invoiceCount(w), 3);
});

test('hole 7: the tick walks in order and bills every due period once', () => {
  const w = w0World({ tag: 'r3h7t', at: '2026-09-02T09:00:00.000Z' });
  const id = mandat(w);
  const due = w.call('retainer_run_due', {});
  assert.equal(due.ok, true, JSON.stringify(due));
  assert.deepEqual(due.failed, []);
  assert.deepEqual(due.generated.filter((x) => x.retainerId === id).map((x) => x.periodKey), ['2026-06', '2026-07', '2026-08']);
});
