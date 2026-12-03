// @ts-nocheck
/**
 * Critic 0424 round 2 probes (24.11.2026), re-asserted after the void was PARKED (round 3, three FAILs, B04 US-B04.2
 * "Parked: void of Mandat drafts"). Mandat periods are chained (a carry, an overuse carry, an advance fee, the periods
 * a later draft settles), so a Mandat invoice is never voided: its delete or cancel refuses `mandate_invoice_locked`
 * and writes nothing, and every later draft keeps the inputs it billed against. Probes T2 and T4, the advance fee
 * timing, and m1 (the run log). Synthetic data only (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { w0World, mandat, approvedEntry, invoiceCount } from './w0-support.mjs';

const live = (w, sql = '') =>
  w.store.db.prepare(`SELECT period_key, kind, minutes, invoice_id FROM retainer_draws_live WHERE workspace_id = ? ${sql} ORDER BY created_at, id`).all(w.workspaceId);
const allDraws = (w) => w.store.db.prepare('SELECT * FROM retainer_draws WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
const allSettled = (w) => w.store.db.prepare('SELECT * FROM retainer_time_settlement WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId);
const entries = (w) => w.store.db.prepare('SELECT id, status, invoice_line_id FROM time_entry WHERE workspace_id = ? ORDER BY id').all(w.workspaceId);
const docExists = (w, id) => w.store.db.prepare('SELECT 1 AS one FROM document WHERE workspace_id = ? AND id = ?').get(w.workspaceId, id) !== undefined;
const cancel = (w, documentId, key) => w.call('transition_document', { documentId, to: 'cancelled', idempotencyKey: key });
const carryIn = (w, p) => live(w, `AND kind='carryover_in' AND period_key='${p}'`).reduce((s, d) => s + d.minutes, 0);

/** The delete or cancel refuses mandate_invoice_locked, names the correction path, and writes nothing. */
function lockedWithNothingWritten(w, documentId, key) {
  const before = { draws: allDraws(w), settled: allSettled(w), entries: entries(w), docs: invoiceCount(w) };
  const c = cancel(w, documentId, key);
  assert.equal(c.ok, false, JSON.stringify(c));
  assert.equal(c.error, 'mandate_invoice_locked');
  assert.match(c.message, /Gutschrift/);
  assert.ok(c.correction.includes('credit_note'), JSON.stringify(c));
  assert.deepEqual(allDraws(w), before.draws, 'no draw written');
  assert.deepEqual(allSettled(w), before.settled, 'no settlement written');
  assert.deepEqual(entries(w), before.entries, 'no time entry released');
  assert.equal(invoiceCount(w), before.docs);
  assert.equal(docExists(w, documentId), true);
  // A replay of the refused key is still the refusal (nothing was memoised).
  assert.equal(cancel(w, documentId, key).error, 'mandate_invoice_locked');
  return c;
}

test('T2 rollover carry: neither June nor July can be deleted; July keeps the carry it billed against', () => {
  const w = w0World({ tag: 'r2t2' });
  const id = mandat(w, { rollover: true });
  approvedEntry(w, 30, '2026-06-10');
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r2t2-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  w.state.t = '2026-08-02T09:00:00.000Z';
  approvedEntry(w, 90, '2026-07-10');
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'r2t2-g7' });
  assert.equal(july.ok, true, JSON.stringify(july));
  assert.equal(july.overCapMinutes, 0, 'July covered 90 with 60 included plus June\'s 30');

  lockedWithNothingWritten(w, june.invoiceId, 'r2t2-c6');
  lockedWithNothingWritten(w, july.invoiceId, 'r2t2-c7');
  assert.equal(carryIn(w, '2026-07'), 30);
  assert.equal(invoiceCount(w), 2);
});

test('T4 overuse carry: June\'s -30 taken off July stays; neither draft can be deleted', () => {
  const w = w0World({ tag: 'r2t4' });
  const id = mandat(w, { overuse: 'carry' });
  approvedEntry(w, 90, '2026-06-10');
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r2t4-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  assert.equal(june.carriedOverMinutes, -30);
  w.state.t = '2026-08-02T09:00:00.000Z';
  approvedEntry(w, 60, '2026-07-10');
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'r2t4-g7' });
  assert.equal(july.ok, true, JSON.stringify(july));

  lockedWithNothingWritten(w, june.invoiceId, 'r2t4-c6');
  lockedWithNothingWritten(w, july.invoiceId, 'r2t4-c7');
  assert.deepEqual(live(w, "AND kind='carryover_in' AND period_key='2026-07'").map((d) => [d.minutes, d.invoice_id]), [[-30, june.invoiceId]]);
});

test('advance fee: June\'s fee draft cannot be deleted after July\'s draft settled June\'s time', () => {
  const w = w0World({ tag: 'r2adv', at: '2026-06-05T09:00:00.000Z' });
  const id = mandat(w, { feeTiming: 'advance' });
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r2adv-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  assert.deepEqual(june.settledPeriods, [], 'an advance fee leaves June\'s time open');
  // Even alone (nothing built on it yet) a Mandat draft is locked.
  lockedWithNothingWritten(w, june.invoiceId, 'r2adv-c6a');
  w.state.t = '2026-07-05T09:00:00.000Z';
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'r2adv-g7' });
  assert.equal(july.ok, true, JSON.stringify(july));
  assert.deepEqual(july.settledPeriods, ['2026-06']);
  lockedWithNothingWritten(w, june.invoiceId, 'r2adv-c6');
  lockedWithNothingWritten(w, july.invoiceId, 'r2adv-c7');
  assert.equal(w.store.db.prepare('SELECT COUNT(*) AS n FROM retainer_time_settlement_live WHERE workspace_id = ?').get(w.workspaceId).n, 1);
});

test('m1: a refused cancel leaves the run log drafted and the period out of the liquidity forecast', () => {
  const w = w0World({ tag: 'r2m1' });
  const id = mandat(w);
  const ref = `retainer:${id}@2026-06`;
  const ledger = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id;
  const bank = w.call('create_bank_account', { name: 'Kantonalbank', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: ledger, idempotencyKey: 'r2m1-bank' });
  assert.equal(bank.ok, true, JSON.stringify(bank));
  const forecastHas = () => {
    const f = w.call('liquidity_forecast', {});
    assert.equal(f.ok, true, JSON.stringify(f).slice(0, 300));
    return f.flows.some((x) => x.ref === ref);
  };
  assert.equal(forecastHas(), true, 'an unbilled June is projected');
  w.call('retainer_run_due', {});
  const run = () => w.store.db.prepare('SELECT outcome, invoice_id FROM retainer_run WHERE workspace_id = ? AND retainer_id = ? AND period_key = ?').get(w.workspaceId, id, '2026-06');
  const drafted = run();
  assert.equal(drafted.outcome, 'drafted');
  assert.equal(forecastHas(), false, 'a drafted June is a receivable, not a projection');
  lockedWithNothingWritten(w, drafted.invoice_id, 'r2m1-c');
  assert.deepEqual({ ...run() }, { ...drafted });
  assert.equal(forecastHas(), false);
});
