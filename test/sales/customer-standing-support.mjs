// @ts-nocheck
// D343 (C00 §2d): one synthetic book for the suites about whether a customer may still order. Invented names and
// amounts only. Every call crosses the registry, the boundary a person and an agent use alike.
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { fixedClock } from '../../dist/core/clock.js';
import { makeContext } from '../../dist/core/context.js';
import { recordPayment, PAYMENT_INTENTS } from '../../dist/core/payments/index.js';
import { book } from './so-w0-support.mjs';

export function world(options = {}) {
  const w = book({ name: 'Schreinerei Talbach GmbH', ...options });
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key(`set-${key}`) });
  /** The same book as somebody else, or on another day. */
  const as = (actor, at) => {
    const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor, clock: at === undefined ? w.ctx.clock : fixedClock(at), ids: w.ids });
    return (verb, input) => getAction(verb).run({ ...ctx, origin: undefined }, { workspaceId: w.workspaceId, ...input });
  };
  const customer = (name = 'Hotel Birkenhof AG', extra = {}) => w.must('create_contact', { partyRole: 'customer', name, idempotencyKey: w.key('contact'), ...extra }).contact.id;
  const line = (unitPriceMinor = 100000, extra = {}) => ({ description: 'Tisch, Eiche', quantityMilli: 1000, unitPriceMinor, taxCode: 'UST81', ...extra });
  const doc = (type, contactId, extra = {}) => ({ type, contactId, lines: [line()], idempotencyKey: w.key('doc'), ...extra });
  const invoice = (contactId, minor = 100000) => {
    const d = w.must('create_document', doc('invoice', contactId, { lines: [line(minor)] }));
    w.must('issue_invoice', { invoiceId: d.document.id, idempotencyKey: w.key('issue') });
    return d.document.id;
  };
  /** An issued invoice whose due date lies `days` before the book's today (2026-07-16). */
  const late = (contactId, days = 20, minor = 100000) => {
    const id = invoice(contactId, minor);
    const due = new Date(Date.parse('2026-07-16T00:00:00Z') - days * 86400000).toISOString().slice(0, 10);
    w.store.db.prepare('UPDATE document SET due_date = ? WHERE workspace_id = ? AND id = ?').run(due, w.workspaceId, id);
    return id;
  };
  const block = (contactId, blockScope = 'invoices', blockReason = 'Zahlt nicht') => w.must('contacts_set_standing', { contactId, blockScope, blockReason, idempotencyKey: w.key('block') });
  /** A payment into account 1020, allocated or parked. */
  const pay = (counterpartyId, amountMinor, allocations = [], extra = {}) => {
    const bankAccountId = w.store.db.prepare("SELECT id FROM account WHERE workspace_id = ? AND number = '1020'").get(w.workspaceId).id;
    const r = recordPayment(w.ctx, { direction: 'incoming', date: '2026-07-16', amountMinor, bankAccountId, counterpartyId, allocations, intent: PAYMENT_INTENTS.record, idempotencyKey: w.key('pay'), ...extra });
    assert.ok(r.ok, JSON.stringify(r));
    return r;
  };
  /** What account 1100 says, straight from the posted journal. */
  const receivables = () =>
    w.store.db
      .prepare(
        `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id JOIN journal_entry e ON e.id = l.entry_id
          WHERE a.workspace_id = ? AND a.number = '1100' AND e.status = 'posted'`,
      )
      .get(w.workspaceId).n;
  const count = (sql, ...args) => w.store.db.prepare(sql).get(...args).n;
  const rows = {
    documents: () => count('SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?', w.workspaceId),
    orders: () => count('SELECT COUNT(*) AS n FROM sales_order WHERE workspace_id = ?', w.workspaceId),
    entries: () => count('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', w.workspaceId),
    overrides: () => w.store.db.prepare('SELECT * FROM customer_override WHERE workspace_id = ? ORDER BY rowid').all(w.workspaceId),
    notes: (contactId) => w.store.db.prepare('SELECT body, user_id FROM contact_activity WHERE workspace_id = ? AND contact_id = ? ORDER BY rowid').all(w.workspaceId, contactId),
    audit: (action) => w.store.db.prepare('SELECT * FROM audit_log WHERE workspace_id = ? AND action = ? ORDER BY rowid').all(w.workspaceId, action),
  };
  return { ...w, set, as, customer, line, doc, invoice, late, block, pay, receivables, count, rows };
}

export const codes = (r) => (r.reasons ?? []).map((x) => x.code);
export const told = (r) => (r.warnings ?? []).map((x) => x.code).filter((c) => String(c).startsWith('customer_'));

export function refused(r, code) {
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.equal(r.error, code, JSON.stringify(r));
  return r;
}
