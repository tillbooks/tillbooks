// @ts-nocheck
/**
 * Critic 2511 area 09 (Projects, D239), the four findings as regression tests. Synthetic book (Atelier Feldmann
 * GmbH, Gärtnerei Lindenhof), every value invented.
 *
 *  1. A credit note never gives back the hours a Mandat drew (`releaseEntriesOnLines` is the chokepoint; the
 *     verb refuses `mandate_invoice`, the `always` hook skips, the `ask` list leaves the note out).
 *  2. A Mandat's fee line counts in the project's revenue (`costing_project_pl`), joined through its invoice.
 *  3. The fixed fee and the milestone fee bill once with two writers on one book file.
 *  4. The Mandat cuts an entry's day in `time.zone`, the same day B02 uses.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { getAction } from '../../dist/api/registry.js';
import { w0World, mandat, approvedEntry, linesOf } from '../retainers/w0-support.mjs';

const entryRow = (w, id) => w.store.db.prepare('SELECT status, invoice_line_id FROM time_entry WHERE id = ?').get(id);

/** A Mandat (1 h included), a 120-minute June entry, June issued, then only its overage line credited and issued. */
function creditOverageOnly(tag, creditNoteTime, lateTime) {
  const w = w0World({ tag });
  assert.equal(w.call('settings_set', { key: 'billing.credit_note_time', value: creditNoteTime, idempotencyKey: `${tag}-cnt` }).ok, true);
  if (lateTime !== undefined) assert.equal(w.call('settings_set', { key: 'retainers.late_time', value: lateTime, idempotencyKey: `${tag}-lt` }).ok, true);
  const id = mandat(w);
  const e = approvedEntry(w, 120, '2026-06-10');
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: `${tag}-g6` });
  assert.equal(g.ok, true, JSON.stringify(g));
  const lines = linesOf(w, g.invoiceId);
  assert.ok(lines.length >= 2, 'a fee line and an overage line');
  assert.equal(w.call('issue_invoice', { invoiceId: g.invoiceId, idempotencyKey: `${tag}-i6` }).ok, true);
  const overPos = lines[lines.length - 1].position;
  const cn = w.call('create_credit_note', { fromInvoiceId: g.invoiceId, mode: 'partial', lines: [{ position: overPos }], reason: 'Overage zurück', idempotencyKey: `${tag}-cn` });
  assert.equal(cn.ok, true, JSON.stringify(cn));
  const icn = w.call('issue_credit_note', { creditNoteId: cn.document.id, idempotencyKey: `${tag}-icn` });
  assert.equal(icn.ok, true, JSON.stringify(icn));
  return { w, id, e, invoiceId: g.invoiceId, creditNoteId: cn.document.id };
}

test('finding 1 (always, late_time hourly): crediting a Mandat overage line keeps the hours billed and B02 never offers them', () => {
  const { w, e } = creditOverageOnly('f1a', 'always', 'hourly');
  assert.equal(entryRow(w, e).status, 'billed', 'hours a Mandat drew stay billed');
  assert.notEqual(entryRow(w, e).invoice_line_id, null);
  const prev = w.call('billing_unbilled_preview', { contactId: w.contactId });
  assert.equal(prev.ok, true);
  assert.equal(JSON.stringify(prev.groups).includes(e), false, 'B02 does not offer the Mandat hours again');
  const rel = w.store.db.prepare('SELECT COUNT(*) AS n FROM time_billing_release WHERE workspace_id = ? AND time_entry_id = ?').get(w.workspaceId, e).n;
  assert.equal(rel, 0, 'no give-back was recorded');
});

test('finding 1 (always, late_time next_period): the July Mandat does not draw the credited entry again', () => {
  const { w, id, e } = creditOverageOnly('f1b', 'always');
  assert.equal(entryRow(w, e).status, 'billed');
  w.state.t = '2026-08-03T09:00:00.000Z';
  w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'f1b-g7' });
  const periods = w.store.db
    .prepare('SELECT DISTINCT period_key FROM retainer_draws_live WHERE workspace_id = ? AND time_entry_id = ?')
    .all(w.workspaceId, e)
    .map((r) => r.period_key);
  assert.deepEqual(periods, ['2026-06'], 'the entry is drawn in June only');
});

test('finding 1 (ask): the preview does not list the Mandat credit note, and the verb refuses mandate_invoice', () => {
  const { w, e, creditNoteId, invoiceId } = creditOverageOnly('f1c', 'ask');
  const prev = w.call('billing_unbilled_preview', { contactId: w.contactId });
  assert.equal(prev.ok, true);
  assert.deepEqual(prev.credited, [], 'nothing to decide: Mandat hours stay billed');
  const r = w.call('billing_release_credited_time', { creditNoteId, idempotencyKey: 'f1c-rel' });
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, 'mandate_invoice');
  assert.equal(r.invoiceId, invoiceId);
  assert.equal(entryRow(w, e).status, 'billed');
});

test('finding 2: a Mandat fee invoice on the project counts in the Projekterfolg revenue', () => {
  const w = w0World({ tag: 'f2' });
  const id = mandat(w);
  approvedEntry(w, 30, '2026-06-10'); // inside the 1 h allowance: no overage line
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'f2-g6' });
  assert.equal(g.ok, true, JSON.stringify(g));
  assert.equal(w.call('issue_invoice', { invoiceId: g.invoiceId, idempotencyKey: 'f2-i6' }).ok, true);
  const pl = w.call('costing_project_pl', { projectId: w.projectId });
  assert.equal(pl.ok, true, JSON.stringify(pl));
  assert.equal(pl.revenueMinor, 250000, `revenue ${pl.revenueMinor}, expected the CHF 2500 fee`);
});

function twoWriters(tag) {
  const dir = mkdtempSync(join(tmpdir(), 'till-fee-race-'));
  const location = join(dir, 'book.db');
  const state = { t: '2026-07-16T09:00:00.000Z' };
  const clock = { now: () => state.t };
  const a = w0World({ tag, store: new SqliteStore({ location, clock }), ids: systemIdGen });
  a.state = state;
  a.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(a.workspaceId);
  const storeB = new SqliteStore({ location, clock });
  const ctxB = makeContext(storeB, { workspaceId: a.workspaceId, actor: 'user_1', clock, ids: systemIdGen, ...ledgerPorts({ store: storeB, workspaceId: a.workspaceId, ids: systemIdGen }) });
  const callB = (verb, input) => getAction(verb).run(ctxB, { workspaceId: a.workspaceId, ...input });
  const between = (other) => {
    const original = a.store.rememberIdempotent.bind(a.store);
    let armed = true;
    a.store.rememberIdempotent = (...args) => {
      if (armed) {
        armed = false;
        other();
      }
      return original(...args);
    };
  };
  const close = () => {
    a.store.close();
    storeB.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { a, callB, between, close, storeB };
}

const feeTotal = (store, ws, kind) => store.db.prepare('SELECT COALESCE(SUM(amount_minor), 0) AS s, COUNT(*) AS n FROM project_fee_billing WHERE workspace_id = ? AND kind = ?').get(ws, kind);
const memo = (store, ws, key) => store.db.prepare('SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND key = ?').get(ws, key).n;

test('finding 3: the fixed fee rest billed by another writer meanwhile is refused, retryable, nothing memoised', () => {
  const { a, callB, between, close, storeB } = twoWriters('f3a');
  try {
    a.store.db.prepare("UPDATE project SET billing_method = 'fixed', fixed_fee_minor = 500000 WHERE id = ?").run(a.projectId);
    between(() => {
      const first = callB('billing_generate_fixed_fee', { projectId: a.projectId, idempotencyKey: 'f3a-b' });
      assert.equal(first.ok, true, JSON.stringify(first));
    });
    const second = a.call('billing_generate_fixed_fee', { projectId: a.projectId, idempotencyKey: 'f3a-a' });
    assert.equal(second.ok, false, JSON.stringify(second));
    assert.equal(second.error, 'fee_billed_meanwhile');
    assert.equal(second.retryable, true);
    assert.equal(feeTotal(storeB, a.workspaceId, 'fixed').s, 500000, 'the fee is billed once');
    assert.equal(memo(a.store, a.workspaceId, 'f3a-a'), 0);
    const retry = a.call('billing_generate_fixed_fee', { projectId: a.projectId, idempotencyKey: 'f3a-a2' });
    assert.equal(retry.error, 'fee_fully_billed', 'a retry reads the settled answer');
  } finally {
    close();
  }
});

test('finding 3: the milestone fee billed by another writer meanwhile is refused, once per phase', () => {
  const { a, callB, between, close, storeB } = twoWriters('f3b');
  try {
    const ph = a.call('project_phase_add', { projectId: a.projectId, name: 'Konzept', milestoneOn: '2026-06-30', idempotencyKey: 'f3b-ph' });
    assert.equal(ph.ok, true, JSON.stringify(ph));
    const phaseId = ph.phase?.id ?? ph.phaseId;
    a.store.db.prepare('UPDATE project_phase SET fee_minor = 120000 WHERE id = ?').run(phaseId);
    assert.equal(a.call('settings_set', { key: 'billing.milestone_fees', value: 'on', idempotencyKey: 'f3b-s' }).ok, true);
    assert.equal(a.call('project_phase_done', { phaseId, idempotencyKey: 'f3b-done' }).ok, true);
    between(() => {
      const first = callB('billing_generate_milestone', { phaseId, idempotencyKey: 'f3b-b' });
      assert.equal(first.ok, true, JSON.stringify(first));
    });
    const second = a.call('billing_generate_milestone', { phaseId, idempotencyKey: 'f3b-a' });
    assert.equal(second.ok, false, JSON.stringify(second));
    assert.equal(second.error, 'fee_billed_meanwhile');
    assert.equal(second.retryable, true);
    assert.equal(feeTotal(storeB, a.workspaceId, 'milestone').n, 1, 'the milestone is billed once');
    assert.equal(memo(a.store, a.workspaceId, 'f3b-a'), 0);
  } finally {
    close();
  }
});

test('finding 4: an entry worked at 00:30 in Zurich on 1 July is July time for the Mandat and for B02 (late_time hourly)', () => {
  const w = w0World({ tag: 'f4' });
  assert.equal(w.call('settings_set', { key: 'retainers.late_time', value: 'hourly', idempotencyKey: 'f4-lt' }).ok, true);
  const id = mandat(w);
  const june = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'f4-g6' });
  assert.equal(june.ok, true, JSON.stringify(june));
  // 30.06.2026 22:30 UTC is 01.07.2026 00:30 in Zurich: the June Mandat is billed, July is open.
  const logged = w.call('time_log', { userId: 'user-f', projectId: w.projectId, startedAt: '2026-06-30T22:30:00.000Z', minutes: 30, idempotencyKey: 'f4-log' });
  assert.equal(logged.ok, true, JSON.stringify(logged));
  assert.equal(w.call('time_submit', { period: '2026-07', idempotencyKey: 'f4-sub' }).ok, true);
  assert.equal(w.call('time_approve', { entryIds: [logged.entry.id], idempotencyKey: 'f4-app' }).ok, true);
  const prev = w.call('billing_unbilled_preview', { contactId: w.contactId });
  assert.equal(prev.ok, true);
  assert.equal(JSON.stringify(prev.groups).includes(logged.entry.id), false, 'July time is the open July Mandat period, not hourly');
  w.state.t = '2026-08-03T09:00:00.000Z';
  const july = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-07', idempotencyKey: 'f4-g7' });
  assert.equal(july.ok, true, JSON.stringify(july));
  assert.equal(entryRow(w, logged.entry.id).status, 'billed', 'the July Mandat draws it (never orphaned)');
  const periods = w.store.db.prepare('SELECT DISTINCT period_key FROM retainer_draws_live WHERE workspace_id = ? AND time_entry_id = ?').all(w.workspaceId, logged.entry.id).map((r) => r.period_key);
  assert.deepEqual(periods, ['2026-07']);
});
