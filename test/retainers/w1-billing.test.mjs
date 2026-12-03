// @ts-nocheck
/**
 * D234 W1, what a Mandat period bills and when (B04 US-B04.15, US-B04.19 to US-B04.22). The money invariants
 * are asserted on every path: one fee per period, every entry consumed once, the rollover conserved in minutes
 * (each carryover_out has its carryover_in), and a Kostendach never billed above.
 * Synthetic book (Atelier Feldmann GmbH, rate CHF 160 per hour, fee CHF 2'500, 1 h included).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { entryValueMinor } from '../../dist/core/time/index.js';
import { w0World, mandat, approvedEntry, invoiceCount, linesOf } from './w0-support.mjs';

const feeCount = (w, id) => w.store.db.prepare("SELECT COUNT(*) AS n, COUNT(DISTINCT period_key) AS d FROM retainer_draws WHERE workspace_id = ? AND retainer_id = ? AND kind = 'fee'").get(w.workspaceId, id);
const timeMinutes = (w, entryId) =>
  w.store.db.prepare("SELECT COALESCE(SUM(minutes), 0) AS m FROM retainer_draws WHERE workspace_id = ? AND time_entry_id = ? AND kind IN ('time', 'written_off')").get(w.workspaceId, entryId).m;
const carries = (w, id) =>
  w.store.db
    .prepare("SELECT period_key, kind, minutes FROM retainer_draws WHERE workspace_id = ? AND retainer_id = ? AND kind IN ('carryover_out', 'carryover_in') ORDER BY period_key, kind")
    .all(w.workspaceId, id);

/** §8 rollover conservation: every carryover_out of P equals the carryover_in of the period after P. */
function assertConserved(w, id) {
  const out = w.store.db.prepare("SELECT COALESCE(SUM(minutes), 0) AS m FROM retainer_draws WHERE workspace_id = ? AND retainer_id = ? AND kind = 'carryover_out'").get(w.workspaceId, id).m;
  const inn = w.store.db.prepare("SELECT COALESCE(SUM(minutes), 0) AS m FROM retainer_draws WHERE workspace_id = ? AND retainer_id = ? AND kind = 'carryover_in'").get(w.workspaceId, id).m;
  assert.equal(out, inn, 'rollover conserved in minutes');
}

function assertOneFeePerPeriod(w, id) {
  const f = feeCount(w, id);
  assert.equal(f.n, f.d, 'never two fees for one period');
}

test('US-B04.19 advance: the fee bills on the first day, the period just ended rides the next invoice, once', () => {
  const w = w0World({ tag: 'wb1', at: '2026-06-02T09:00:00.000Z' });
  const id = mandat(w, { feeTiming: 'advance' });
  const june = w.call('retainer_run_due', {});
  assert.equal(june.generated.length, 1, JSON.stringify(june));
  const juneLines = linesOf(w, june.generated[0].invoiceId);
  assert.deepEqual(juneLines.map((l) => l.unit_price_minor), [250000], 'June fee alone, in advance');
  assert.equal(w.store.db.prepare("SELECT fee_timing FROM retainer_draws WHERE retainer_id = ? AND kind = 'fee'").get(id).fee_timing, 'advance');

  const e = approvedEntry(w, 150, '2026-06-10');
  // The period still runs: the time half waits, the run drafts nothing new.
  assert.equal(w.call('retainer_run_due', {}).generated.length, 0);

  w.state.t = '2026-07-01T07:00:00.000Z';
  const july = w.call('retainer_run_due', {});
  assert.equal(july.generated.length, 1, JSON.stringify(july));
  const lines = linesOf(w, july.generated[0].invoiceId);
  assert.equal(lines.length, 2, 'July fee plus June over-cap time');
  assert.equal(lines[0].unit_price_minor, 250000);
  assert.match(lines[0].description, /Juli 2026/);
  assert.equal(lines[1].unit_price_minor, entryValueMinor(90, 16000), 'June: 150 min, 60 covered, 90 over');
  assert.equal(lines[1].supply_date, '2026-06-10');
  assert.equal(timeMinutes(w, e), 150, 'the entry consumed once');
  assert.equal(w.store.db.prepare('SELECT status FROM time_entry WHERE id = ?').get(e).status, 'billed');

  // Twice, three times: nothing more.
  assert.equal(w.call('retainer_run_due', {}).generated.length, 0);
  const again = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'wb1-again' });
  assert.equal(again.existing, true, JSON.stringify(again));
  assert.equal(invoiceCount(w), 2);
  assertOneFeePerPeriod(w, id);
  assert.equal(timeMinutes(w, e), 150);
});

test('US-B04.19 default arrears keeps today: no fee for a running period', () => {
  const w = w0World({ tag: 'wb2', at: '2026-06-02T09:00:00.000Z' });
  const id = mandat(w);
  const r = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'wb2-g' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'period_not_closed');
});

test('US-B04.19 switching advance to arrears never bills a fee twice and settles the open time', () => {
  const w = w0World({ tag: 'wb3', at: '2026-06-02T09:00:00.000Z' });
  const id = mandat(w, { feeTiming: 'advance' });
  w.call('retainer_run_due', {});
  const e = approvedEntry(w, 120, '2026-06-12');
  const sw = w.call('retainer_update', { retainerId: id, patch: { feeTiming: 'arrears' }, idempotencyKey: 'wb3-sw' });
  assert.equal(sw.ok, true, JSON.stringify(sw));
  w.state.t = '2026-07-02T07:00:00.000Z';
  const run = w.call('retainer_run_due', {});
  assert.equal(run.ok, true, JSON.stringify(run));
  // June's fee is drawn (advance); its time settles alone, with the one over-cap hour.
  assertOneFeePerPeriod(w, id);
  assert.equal(feeCount(w, id).n, 1);
  assert.equal(timeMinutes(w, e), 120);
  const overLines = w.store.db.prepare("SELECT COUNT(*) AS n FROM retainer_draws WHERE retainer_id = ? AND kind = 'time' AND invoice_line_id IS NOT NULL").get(id).n;
  assert.equal(overLines, 1);
  assert.equal(w.call('retainer_run_due', {}).generated.length, 0);
});

test('US-B04.21 overuse carry: over-cap minutes reduce the next period; the last period before an end bills them', () => {
  const w = w0World({ tag: 'wb4', at: '2026-07-02T09:00:00.000Z' });
  const id = mandat(w, { overuse: 'carry' });
  approvedEntry(w, 90, '2026-06-10');
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'wb4-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  assert.deepEqual(linesOf(w, june.invoiceId).map((l) => l.unit_price_minor), [250000], 'no over-cap line');
  assert.deepEqual(carries(w, id), [
    { period_key: '2026-06', kind: 'carryover_out', minutes: -30 },
    { period_key: '2026-07', kind: 'carryover_in', minutes: -30 },
  ]);
  // The Mandat ends on 31 July: July is the last period, so its overuse is billed (no next period).
  const close = w.call('retainer_close', { retainerId: id, endsOn: '2026-07-31', idempotencyKey: 'wb4-close' });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.retainer.status, 'active', 'runs until its last day');
  approvedEntry(w, 60, '2026-07-08');
  w.state.t = '2026-08-03T09:00:00.000Z';
  const run = w.call('retainer_run_due', {});
  assert.equal(run.generated.length, 1, JSON.stringify(run));
  const lines = linesOf(w, run.generated[0].invoiceId);
  // July: 60 included minus the 30 carried = 30 covered, 30 over the cap, billed in the last period.
  assert.deepEqual(lines.map((l) => l.unit_price_minor), [250000, entryValueMinor(30, 16000)]);
  assert.deepEqual(run.ended, [id], 'past its last day with nothing left, the Mandat ends');
  assertConserved(w, id);
  assertOneFeePerPeriod(w, id);
});

test('US-B04.21 the rollover limit caps what carries', () => {
  const w = w0World({ tag: 'wb5' });
  const id = mandat(w, { rollover: true, rolloverMaxMinutes: 20 });
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'wb5-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  assert.deepEqual(carries(w, id), [
    { period_key: '2026-06', kind: 'carryover_out', minutes: 20 },
    { period_key: '2026-07', kind: 'carryover_in', minutes: 20 },
  ]);
  assertConserved(w, id);
  const neg = w.call('retainer_update', { retainerId: id, patch: { rolloverMaxMinutes: -1 }, idempotencyKey: 'wb5-neg' });
  assert.equal(neg.error, 'invalid_input');
  assert.equal(neg.field, 'rolloverMaxMinutes');
});

test('US-B04.22 Kostendach: the period never bills above the cap; the rest is written off, recorded', () => {
  const w = w0World({ tag: 'wb6' });
  const noCap = w.call('retainer_create', { contactId: w.contactId, period: 'monthly', feeRappen: 250000, includedHours: 1, startsOn: '2026-06-01', taxCode: 'UST81', capMode: 'ceiling', idempotencyKey: 'wb6-nocap' });
  assert.equal(noCap.error, 'invalid_input');
  assert.equal(noCap.field, 'capRappen');
  const cap = 260000;
  const id = mandat(w, { capMode: 'ceiling', capRappen: cap });
  const e = approvedEntry(w, 180, '2026-06-10');
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'wb6-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  const lines = linesOf(w, june.invoiceId);
  const total = lines.reduce((s, l) => s + l.unit_price_minor, 0);
  assert.ok(total <= cap, `billed ${total} within the Kostendach ${cap}`);
  const billedMinutes = w.store.db.prepare("SELECT COALESCE(SUM(minutes),0) AS m FROM retainer_draws WHERE time_entry_id = ? AND kind = 'time' AND invoice_line_id IS NOT NULL").get(e).m;
  assert.ok(250000 + entryValueMinor(billedMinutes + 1, 16000) > cap, 'billed up to the cap, not below it');
  assert.equal(june.writtenOffMinutes, 120 - billedMinutes);
  assert.equal(timeMinutes(w, e), 180, 'covered + billed + written off = the entry, once');
  const bd = w.call('retainer_burndown', { retainerId: id, periodKey: '2026-06' });
  assert.equal(bd.writtenOffMinutes, 120 - billedMinutes);
  assert.equal(bd.capMode, 'ceiling');
});

test('US-B04.22 the default coverage cap keeps today: the cap bounds the covered time', () => {
  const w = w0World({ tag: 'wb7' });
  const id = mandat(w, { capRappen: 8000 });
  approvedEntry(w, 60, '2026-06-10');
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'wb7-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  assert.equal(linesOf(w, june.invoiceId).length, 2, 'half the hour over the value cap, billed');
  assert.equal(june.writtenOffMinutes, 0);
});

test('US-B04.20 an end inside the notice period asks once and records the reason, never refuses', () => {
  const w = w0World({ tag: 'wb8' });
  const id = mandat(w, { noticeDays: 30 });
  w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'wb8-g6' });
  const asked = w.call('retainer_close', { retainerId: id, idempotencyKey: 'wb8-c1' });
  assert.equal(asked.error, 'needs_confirmation', JSON.stringify(asked));
  const noReason = w.call('retainer_close', { retainerId: id, confirm: true, idempotencyKey: 'wb8-c2' });
  assert.equal(noReason.error, 'invalid_input');
  assert.equal(noReason.field, 'reason');
  const done = w.call('retainer_close', { retainerId: id, confirm: true, reason: 'Kunde hat das Geschäft aufgegeben', idempotencyKey: 'wb8-c3' });
  assert.equal(done.ok, true, JSON.stringify(done));
  assert.equal(done.retainer.status, 'ended');
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'retainer_close_before_notice'").get(w.workspaceId).n, 1);
  // The reason is on the trail: the contact's timeline names the Mandat, the end day and the reason.
  const notes = w.store.db.prepare("SELECT body, user_id FROM contact_activity WHERE workspace_id = ? AND contact_id = ? AND body LIKE ?").all(w.workspaceId, w.contactId, "Mandat%: endet am%");
  assert.equal(notes.length, 1);
  assert.match(notes[0].body, /endet am 2026-07-16/);
  assert.match(notes[0].body, /Grund: Kunde hat das Geschäft aufgegeben/);
  assert.equal(notes[0].user_id, 'user_1');
});

test('US-B04.20 a refused close before notice records no reason (the note rides the close transaction)', () => {
  const w = w0World({ tag: 'wb8b' });
  const id = mandat(w, { noticeDays: 30 });
  // June still waits to be billed: the confirmed close is refused period_pending and writes nothing.
  const refused = w.call('retainer_close', { retainerId: id, confirm: true, reason: 'Kunde zieht weg', idempotencyKey: 'wb8b-c' });
  assert.equal(refused.error, 'period_pending', JSON.stringify(refused));
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM contact_activity WHERE workspace_id = ? AND body LIKE ?').get(w.workspaceId, 'Mandat%: endet am%').n, 0);
  assert.equal(w.store.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE workspace_id = ? AND action = 'retainer_close_before_notice'").get(w.workspaceId).n, 0);
});

test('US-B04.20 time after the agreed last day is not the Mandat\'s', () => {
  const w = w0World({ tag: 'wb9' });
  const id = mandat(w);
  const close = w.call('retainer_close', { retainerId: id, endsOn: '2026-06-15', skipFinal: true, idempotencyKey: 'wb9-c' });
  assert.equal(close.ok, true, JSON.stringify(close));
  assert.equal(close.retainer.endsOn, '2026-06-15');
});

test('US-B04.15 name, the fee text with {Periode} and the payment terms', () => {
  const w = w0World({ tag: 'wb10' });
  const id = mandat(w, { name: 'Treuhandmandat Gärtnerei Lindenhof', feeText: 'Buchhaltung und MWST-Abrechnung, {Periode}', dueDays: 30 });
  const list = w.call('retainer_list', {});
  assert.equal(list.retainers.find((r) => r.id === id).name, 'Treuhandmandat Gärtnerei Lindenhof');
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'wb10-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  assert.equal(linesOf(w, june.invoiceId)[0].description, 'Buchhaltung und MWST-Abrechnung, Juni 2026');
  assert.equal(w.store.db.prepare('SELECT due_date FROM document WHERE id = ?').get(june.invoiceId).due_date, '2026-08-15');
  const plain = mandat(w, { feeText: 'Buchhaltung' });
  const p = w.call('retainer_generate_invoice', { retainerId: plain, periodKey: '2026-06', idempotencyKey: 'wb10-g6b' });
  assert.equal(linesOf(w, p.invoiceId)[0].description, 'Buchhaltung, Juni 2026', 'the period appended once');
  const long = w.call('retainer_update', { retainerId: id, patch: { feeText: 'x'.repeat(501) }, idempotencyKey: 'wb10-long' });
  assert.equal(long.field, 'feeText');
  const negative = w.call('retainer_update', { retainerId: id, patch: { dueDays: -1 }, idempotencyKey: 'wb10-neg' });
  assert.equal(negative.field, 'dueDays');
});
