/**
 * D235 W0, US-D03.8 (row use-quote-closes): an accepted quote raised into a D03 order closes, so it can never
 * also be invoiced directly, and generation 23 closes the quotes written before the fix.
 *   - the order flips the quote to `converted` in its own transaction; `quotes_convert to='invoice'` refuses;
 *   - the migration marks every legacy `accepted` quote with an order `converted` once, with a status-trail row;
 *   - a quote converted on two paths raises exactly ONE task "Offerte zweimal verrechnet?", never a credit;
 *   - a replay of the migration writes nothing.
 * Synthetic data only (Atelier Feldmann GmbH, invented amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { makeContext } from '../../dist/core/context.js';
import { fixedClock } from '../../dist/core/clock.js';
import { sequenceIdGen } from '../../dist/core/ids.js';
import { createWorkspace } from '../../dist/core/setup/index.js';
import { seedTaxCodes } from '../../dist/core/vat/index.js';
import { getAction } from '../../dist/api/registry.js';
import { DATA_MIGRATIONS, QUOTE_TWICE_TASK_TITLE } from '../../dist/core/store/migrations.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';
const LINES = [{ description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' }];

function setup() {
  const ids = sequenceIdGen();
  const clock = fixedClock(AT);
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  pinLegacyIssue(store.db, workspaceId);
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  const contactId = 'ct_feldmann';
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
       VALUES (?, ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)`,
    )
    .run(contactId, workspaceId, AT);
  const run = (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input });
  return { store, ctx, workspaceId, contactId, run };
}

let seq = 0;
function acceptedQuote(run, contactId) {
  seq += 1;
  const q = run('quotes_create', { contactId, validUntil: '2026-12-31', lines: LINES, idempotencyKey: `qc-${seq}` });
  assert.ok(q.ok, JSON.stringify(q));
  const id = q.document.id;
  assert.ok(run('quotes_send', { quoteId: id, idempotencyKey: `qs-${seq}` }).ok);
  const a = run('quotes_accept', { quoteId: id, actor: 'Studio', idempotencyKey: `qa-${seq}` });
  assert.ok(a.ok, JSON.stringify(a));
  return id;
}

const statusOf = (store, id) => store.db.prepare('SELECT status FROM document WHERE id = ?').get(id).status;
const tasksOn = (store, id) =>
  store.db.prepare("SELECT title, status, entity_kind FROM task WHERE entity_kind = 'quote' AND entity_id = ?").all(id);
const migration = () => {
  const m = DATA_MIGRATIONS.find((x) => x.generation === 23);
  assert.ok(m, 'generation 23 is registered');
  return m;
};

test('US-D03.8: the order flips the quote to converted; quotes_convert to invoice then refuses', () => {
  const { store, run, contactId } = setup();
  const id = acceptedQuote(run, contactId);
  const so = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so-1' });
  assert.ok(so.ok, JSON.stringify(so));
  assert.equal(statusOf(store, id), 'converted');
  const inv = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'inv-1' });
  assert.equal(inv.ok, false);
  assert.equal(inv.error, 'already_converted');
  assert.equal(inv.target.kind, 'sales_order');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM document WHERE type = 'invoice'").get().n, 0, 'no invoice was written');
});

test('US-D03.8 vice versa: a quote invoiced directly cannot be raised into an order', () => {
  const { store, run, contactId } = setup();
  const id = acceptedQuote(run, contactId);
  assert.ok(run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'inv-2' }).ok);
  const so = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so-2' });
  assert.equal(so.ok, false);
  assert.equal(so.error, 'already_converted');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM sales_order').get().n, 0);
});

test('generation 23: a legacy accepted quote with an order reads converted once, with its trail row', () => {
  const { store, run, contactId } = setup();
  const id = acceptedQuote(run, contactId);
  assert.ok(run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so-3' }).ok);
  // The state a book written before C02 S5.2 holds: the order exists, the quote still reads accepted.
  store.db.prepare("UPDATE document SET status = 'accepted' WHERE id = ?").run(id);
  const trailBefore = store.db.prepare('SELECT COUNT(*) AS n FROM document_status_history WHERE document_id = ?').get(id).n;
  migration().apply(store.db);
  assert.equal(statusOf(store, id), 'converted');
  const trailAfter = store.db.prepare('SELECT COUNT(*) AS n FROM document_status_history WHERE document_id = ?').get(id).n;
  assert.equal(trailAfter, trailBefore + 1, 'one status-trail row');
  assert.deepEqual(tasksOn(store, id), [], 'one path only: no task');
  migration().apply(store.db);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM document_status_history WHERE document_id = ?').get(id).n, trailAfter, 'a replay writes nothing');
});

test('generation 23: a quote converted on two paths raises exactly one task, and no money moves', () => {
  const { store, run, contactId, workspaceId } = setup();
  const twice = acceptedQuote(run, contactId);
  // Legacy pair: the order was raised while the quote stayed accepted, then the quote was invoiced too.
  assert.ok(run('sales_order_create', { contactId, quoteId: twice, lines: LINES, idempotencyKey: 'so-legacy' }).ok);
  store.db.prepare("UPDATE document SET status = 'converted' WHERE id = ?").run(twice);
  store.db
    .prepare(
      `INSERT INTO document (id, workspace_id, type, status, contact_id, currency, issue_date, subtotal_minor, total_minor, source_document_id, created_at)
       SELECT 'doc_legacy_inv', workspace_id, 'invoice', 'draft', contact_id, currency, issue_date, subtotal_minor, total_minor, id, created_at FROM document WHERE id = ?`,
    )
    .run(twice);
  const once = acceptedQuote(run, contactId);
  assert.ok(run('quotes_convert', { quoteId: once, to: 'invoice', idempotencyKey: 'inv-once' }).ok);
  const journal = store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n;

  migration().apply(store.db);
  const tasks = tasksOn(store, twice);
  assert.equal(tasks.length, 1, 'one Pendenz per quote');
  assert.ok(tasks[0].title.startsWith(QUOTE_TWICE_TASK_TITLE));
  assert.equal(tasks[0].status, 'open');
  assert.deepEqual(tasksOn(store, once), [], 'a quote billed once raises nothing');
  migration().apply(store.db);
  assert.equal(tasksOn(store, twice).length, 1, 'exactly once, also on a replay');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n, journal, 'nothing posted');
  assert.equal(store.db.prepare("SELECT status FROM document WHERE id = 'doc_legacy_inv'").get().status, 'draft', 'never a silent credit or cancel');
});
