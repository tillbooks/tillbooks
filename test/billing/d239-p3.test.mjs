// @ts-nocheck
/**
 * D239 slice P3 (B02 US-B02.32, .33): billable expenses go onto the hours draft through the rebill seam, once, at
 * cost or with a mark-up, coded like their hours, and come back when the draft goes. The source here is a
 * synthetic one this test registers (area 10 registers the real claim lines at integration). Synthetic book
 * (Atelier Feldmann GmbH, Gärtnerei Lindenhof).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { registerRebillSource, unregisterRebillSource } from '../../dist/core/billing/index.js';
import { w0World, approvedEntry, linesOf } from '../retainers/w0-support.mjs';

let n = 0;
const key = (p) => `${p}-${++n}`;

/** A synthetic source over a table of its own, tenant-scoped like a real one must be. */
function fakeSource(w) {
  w.store.db.exec(`CREATE TABLE IF NOT EXISTS fake_expense (id TEXT PRIMARY KEY, workspace_id TEXT, project_id TEXT, day TEXT, description TEXT, cost_minor INTEGER, qty_milli INTEGER, unit_minor INTEGER, pass INTEGER, line_id TEXT)`);
  const src = {
    name: 'fake',
    list(ctx, f) {
      const rows = ctx.store.db
        .prepare(`SELECT e.*, p.contact_id FROM fake_expense e JOIN project p ON p.id = e.project_id AND p.workspace_id = e.workspace_id WHERE e.workspace_id = ? AND e.line_id IS NULL`)
        .all(ctx.workspaceId);
      return rows
        .filter((r) => (f.ids === undefined || f.ids.includes(r.id)) && (f.contactId === undefined || r.contact_id === f.contactId) && (f.projectId === undefined || r.project_id === f.projectId))
        .map((r) => ({
          source: 'fake', id: r.id, projectId: r.project_id, contactId: r.contact_id, day: r.day, description: r.description, currency: 'CHF', costMinor: r.cost_minor,
          ...(r.qty_milli !== null ? { quantityMilli: r.qty_milli, unitPriceMinor: r.unit_minor, unitLabel: 'km' } : {}),
          purchaseTaxCode: 'VST-M', passThrough: r.pass === 1,
        }));
    },
    claim(ctx, claims) {
      const lost = [];
      for (const c of claims) {
        if (ctx.store.db.prepare('UPDATE fake_expense SET line_id = ? WHERE workspace_id = ? AND id = ? AND line_id IS NULL').run(c.invoiceLineId, ctx.workspaceId, c.id).changes !== 1) lost.push(c.id);
      }
      return lost;
    },
    linked(ctx, lineIds) {
      return ctx.store.db.prepare(`SELECT id, line_id AS invoiceLineId FROM fake_expense WHERE workspace_id = ? AND line_id IN (${lineIds.map(() => '?').join(',')})`).all(ctx.workspaceId, ...lineIds);
    },
    repoint(ctx, id, lineId) {
      ctx.store.db.prepare('UPDATE fake_expense SET line_id = ? WHERE workspace_id = ? AND id = ?').run(lineId, ctx.workspaceId, id);
    },
    release(ctx, ids) {
      const out = [];
      for (const id of ids) if (ctx.store.db.prepare('UPDATE fake_expense SET line_id = NULL WHERE workspace_id = ? AND id = ? AND line_id IS NOT NULL').run(ctx.workspaceId, id).changes === 1) out.push(id);
      return out;
    },
  };
  registerRebillSource(src);
  const add = (id, extra = {}) =>
    w.store.db
      .prepare('INSERT INTO fake_expense (id, workspace_id, project_id, day, description, cost_minor, qty_milli, unit_minor, pass, line_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)')
      .run(id, w.workspaceId, extra.projectId ?? w.projectId, extra.day ?? '2026-06-11', extra.description ?? 'Material Gartenerde', extra.cost ?? 4000, extra.qty ?? null, extra.unit ?? null, extra.pass ? 1 : 0);
  const lineOf = (id) => w.store.db.prepare('SELECT line_id FROM fake_expense WHERE id = ?').get(id).line_id;
  return { add, lineOf };
}

function book(tag) {
  const w = w0World({ tag });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  return w;
}

test('pj-exp-rebill: an expense appears with the hours, goes onto the draft at cost with the hours code, once', () => {
  const w = book('rb1');
  const f = fakeSource(w);
  try {
    f.add('ex1');
    const e = approvedEntry(w, 60);
    const p = w.call('billing_unbilled_preview', { contactId: w.contactId });
    assert.equal(p.expenses.length, 1);
    assert.equal(p.expenses[0].priceMinor, 4000);
    const b = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [e], rebill: [{ source: 'fake', id: 'ex1' }], idempotencyKey: key('b') });
    assert.equal(b.ok, true, JSON.stringify(b));
    const lines = linesOf(w, b.invoiceId);
    assert.equal(lines.length, 2);
    assert.deepEqual({ d: lines[1].description, p: lines[1].unit_price_minor, c: lines[1].tax_code, day: lines[1].supply_date }, { d: 'Material Gartenerde', p: 4000, c: 'UST81', day: '2026-06-11' });
    assert.equal(f.lineOf('ex1'), b.lineIds[1]);
    assert.equal(b.totalRappen, 16000 + 4000);
    const again = w.call('billing_generate_invoice', { contactId: w.contactId, rebill: [{ source: 'fake', id: 'ex1' }], idempotencyKey: key('b2') });
    assert.equal(again.error, 'expense_not_billable', 'once');
  } finally {
    unregisterRebillSource('fake');
  }
});

test('pj-exp-rebill: a mark-up rounds once; kilometres bill units x price; a pass-through item carries no VAT', () => {
  const w = book('rb2');
  const f = fakeSource(w);
  try {
    f.add('ex1', { cost: 3333 });
    f.add('km', { cost: 5600, qty: 80000, unit: 70, description: 'Fahrt Baustelle' });
    f.add('fee', { cost: 1500, pass: true, description: 'Gebühr Bauamt' });
    w.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'billing.expense_markup_percent', '10', '2026-07-16T09:00:00.000Z', 'user_1')").run(w.workspaceId);
    // 80 km at 70 + 10 % = 77: 6160.
    assert.equal(w.call('billing_unbilled_preview', { contactId: w.contactId }).expenses.find((x) => x.id === 'km').priceMinor, 6160);
    const b = w.call('billing_generate_invoice', { contactId: w.contactId, selection: 'all_open', idempotencyKey: key('b') });
    assert.equal(b.ok, true, JSON.stringify(b));
    const lines = linesOf(w, b.invoiceId);
    const byText = Object.fromEntries(lines.map((l) => [l.description, l]));
    assert.equal(byText['Material Gartenerde'].unit_price_minor, 3666, '3333 + 10 % = 3666.3, rounded once');
    assert.deepEqual({ q: byText['Fahrt Baustelle (km)'].quantity_milli, p: byText['Fahrt Baustelle (km)'].unit_price_minor }, { q: 80000, p: 77 });
    assert.equal(byText['Gebühr Bauamt'].unit_price_minor, 1650);
    assert.notEqual(byText['Gebühr Bauamt'].tax_code, 'UST81', 'a durchlaufender Posten carries no VAT');
  } finally {
    unregisterRebillSource('fake');
  }
});

test('pj-exp-rebill: cancelling or rewriting the draft gives the expense back; a kept line keeps it', () => {
  const w = book('rb3');
  const f = fakeSource(w);
  try {
    f.add('ex1');
    const e = approvedEntry(w, 60);
    const b = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [e], rebill: [{ source: 'fake', id: 'ex1' }], idempotencyKey: key('b') });
    const lines = linesOf(w, b.invoiceId);
    // Rewrite: keep both lines unchanged; the expense follows its line.
    const keep = lines.map((l) => ({ description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, supplyDate: l.supply_date }));
    const u = w.call('update_document', { documentId: b.invoiceId, patch: { lines: keep }, idempotencyKey: key('u') });
    assert.equal(u.ok, true, JSON.stringify(u));
    const after = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ? ORDER BY position').all(b.invoiceId);
    assert.equal(f.lineOf('ex1'), after[1].id);
    const c = w.call('transition_document', { documentId: b.invoiceId, to: 'cancelled', idempotencyKey: key('c') });
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.equal(f.lineOf('ex1'), null, 'back to open');
  } finally {
    unregisterRebillSource('fake');
  }
});

test('pj-exp-close: with the guard on, a project with an open billable expense does not close', () => {
  const w = book('rb4');
  const f = fakeSource(w);
  try {
    f.add('ex1');
    w.call('project_set_status', { projectId: w.projectId, status: 'active', idempotencyKey: key('a') });
    w.call('settings_set', { key: 'billing.expense_close_guard', value: 'on', idempotencyKey: key('s') });
    const closed = w.call('project_set_status', { projectId: w.projectId, status: 'closed', idempotencyKey: key('cl') });
    assert.equal(closed.ok, false, JSON.stringify(closed));
    assert.equal(closed.error, 'project_has_unbilled_expenses');
  } finally {
    unregisterRebillSource('fake');
  }
});
