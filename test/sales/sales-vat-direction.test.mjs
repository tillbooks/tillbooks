/**
 * A10 US-A10.7 (D232, slice S3a): a sales line takes an output, zero-rated, exempt or no-VAT code, never an
 * input-side one (`input`, `reverse_charge`, `import`). ONE chokepoint (`validateLines` via
 * `refuseWrongVatDirection`) covers every path that writes document lines, the recurring template is judged
 * by the same function, and the invoice poster re-checks at issue, so a draft written before the rule never
 * posts. Fixtures are synthetic (Atelier Feldmann GmbH).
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
import { refuseWrongVatDirection, SALES_REFUSED_KINDS } from '../../dist/core/sales/lineGuards.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

function book(store, clock, ids, name) {
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  const contactId = `ct_${name.replace(/\W/g, '')}`;
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
       VALUES (?, ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)`,
    )
    .run(contactId, workspaceId, AT);
  const run = (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input });
  return { ctx, store, workspaceId, run, contactId };
}

function setup() {
  const clock = fixedClock(AT);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  return { ...book(store, clock, ids, 'Atelier Feldmann GmbH'), other: () => book(store, clock, ids, 'Zweitmandant AG') };
}

const line = (taxCode, extra = {}) => ({ description: 'Gestaltung', quantityMilli: 1000, unitPriceMinor: 120000, taxCode, ...extra });
const n = (store, sql, ...p) => store.db.prepare(sql).get(...p).n;
const journalRows = (w) => n(w.store, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?', w.workspaceId);
const memoRows = (w) => n(w.store, 'SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ?', w.workspaceId);

test('the refused kinds are exactly the input side', () => {
  assert.deepEqual([...SALES_REFUSED_KINDS].sort(), ['import', 'input', 'reverse_charge']);
});

for (const code of ['VST-M', 'VST-M26', 'BEZUG', 'IMPORT']) {
  test(`create_document refuses ${code} on a sales line, naming position, code and kind; nothing is written`, () => {
    const w = setup();
    const docsBefore = n(w.store, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?', w.workspaceId);
    const memoBefore = memoRows(w);
    const res = w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [line('UST81'), line(code)], idempotencyKey: `c-${code}` });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'wrong_vat_direction');
    assert.equal(res.position, 2);
    assert.equal(res.taxCode, code);
    assert.ok(['input', 'reverse_charge', 'import'].includes(res.kind));
    assert.equal(n(w.store, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?', w.workspaceId), docsBefore);
    assert.equal(memoRows(w), memoBefore, 'a refused write memoises nothing (idempotent on rows)');
    assert.equal(journalRows(w), 0);
  });
}

test('output, zero-rated, exempt, no-VAT and no code at all pass', () => {
  const w = setup();
  for (const code of ['UST81', 'UST26', 'EXPORT0', 'AUSGENOMMEN', null]) {
    const res = w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [line(code)] });
    assert.equal(res.ok, true, `${code}: ${JSON.stringify(res)}`);
  }
});

test('update_document, quotes_create and quotes_update refuse the same way', () => {
  const w = setup();
  const draft = w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [line('UST81')] });
  assert.equal(draft.ok, true);
  const upd = w.run('update_document', { documentId: draft.document.id, patch: { lines: [line('VST-I')] } });
  assert.equal(upd.error, 'wrong_vat_direction');
  assert.equal(w.run('get_document', { documentId: draft.document.id }).lines[0].taxCode, 'UST81', 'the draft is unchanged');

  const q = w.run('quotes_create', { contactId: w.contactId, lines: [line('VST-M')] });
  assert.equal(q.error, 'wrong_vat_direction');
  const okQuote = w.run('quotes_create', { contactId: w.contactId, lines: [line('UST81')] });
  assert.equal(okQuote.ok, true, JSON.stringify(okQuote));
  const quoteId = okQuote.quote?.id ?? okQuote.document?.id ?? okQuote.quoteId;
  const qu = w.run('quotes_update', { quoteId, patch: { lines: [line('BEZUG')] } });
  assert.equal(qu.error, 'wrong_vat_direction', JSON.stringify(qu));
});

test('a sales-order invoice refuses an order line holding an input code (the chokepoint covers createDocument callers)', () => {
  const w = setup();
  const order = w.run('sales_order_create', { contactId: w.contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 15000, taxCode: 'VST-M' }], idempotencyKey: 'so-1' });
  assert.equal(order.ok, true, JSON.stringify(order));
  const confirmed = w.run('sales_order_confirm', { salesOrderId: order.salesOrder.id, idempotencyKey: 'so-c' });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  const inv = w.run('sales_order_invoice', { salesOrderId: order.salesOrder.id, idempotencyKey: 'so-i' });
  assert.equal(inv.ok, false);
  assert.equal(inv.error, 'wrong_vat_direction');
  assert.equal(n(w.store, "SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'", w.workspaceId), 0);
});

test('a recurring schedule refuses an input code at create and at update', () => {
  const w = setup();
  const base = { contactId: w.contactId, interval: 'monthly', anchorDate: '2026-07-01' };
  const bad = w.run('create_recurring_schedule', { ...base, lines: [line('VST-M')], idempotencyKey: 'r-bad' });
  assert.equal(bad.error, 'wrong_vat_direction');
  const good = w.run('create_recurring_schedule', { ...base, lines: [line('UST81')], idempotencyKey: 'r-good' });
  assert.equal(good.ok, true, JSON.stringify(good));
  const upd = w.run('update_recurring_schedule', { scheduleId: good.schedule.id, patch: { lines: [line('IMPORT')] }, idempotencyKey: 'r-upd' });
  assert.equal(upd.error, 'wrong_vat_direction', JSON.stringify(upd));
});

test('a recurring schedule stored before the rule fails its tick by name, and posts nothing', () => {
  const w = setup();
  const s = w.run('create_recurring_schedule', { contactId: w.contactId, interval: 'monthly', anchorDate: '2026-07-01', lines: [line('UST81')], idempotencyKey: 'r-old' });
  assert.equal(s.ok, true, JSON.stringify(s));
  // The pre-rule state: a template holding an input code (written before S3a).
  w.store.db
    .prepare('UPDATE recurring_schedule SET lines_json = ? WHERE workspace_id = ? AND id = ?')
    .run(JSON.stringify([line('VST-M26')]), w.workspaceId, s.schedule.id);
  const tick = w.run('run_due_recurring', { asOf: '2026-07-16' });
  assert.equal(tick.ok, true, JSON.stringify(tick));
  const run = w.store.db.prepare('SELECT outcome, error FROM recurring_run_log WHERE workspace_id = ? AND schedule_id = ?').get(w.workspaceId, s.schedule.id);
  assert.equal(run.outcome, 'failed');
  assert.equal(run.error, 'wrong_vat_direction');
  assert.equal(n(w.store, "SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND type = 'invoice'", w.workspaceId), 0);
  assert.equal(journalRows(w), 0);
});

test('a draft written before the rule refuses at issue with the same code, and nothing posts or numbers', () => {
  const w = setup();
  const draft = w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [line('UST81')] });
  assert.equal(draft.ok, true);
  w.store.db.prepare("UPDATE document_line SET tax_code = 'VST-M26' WHERE workspace_id = ? AND document_id = ?").run(w.workspaceId, draft.document.id);
  const issued = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: 'iss-1' });
  assert.equal(issued.ok, false);
  assert.equal(issued.error, 'wrong_vat_direction', JSON.stringify(issued));
  assert.equal(issued.position, 1);
  const doc = w.store.db.prepare('SELECT status, number FROM document WHERE id = ?').get(draft.document.id);
  assert.equal(doc.status, 'draft');
  assert.equal(doc.number, null, 'no number consumed');
  assert.equal(journalRows(w), 0, 'nothing posted (append-only: no row to undo)');
});

test('a code redefined to an input kind after the write refuses at issue', () => {
  const w = setup();
  w.store.db
    .prepare("INSERT INTO tax_code (id, workspace_id, code, kind, rate_bp, esa_form_line, label, active) VALUES ('tc_x', ?, 'EIGEN', 'output', 810, '303', 'Eigen', 1)")
    .run(w.workspaceId);
  const draft = w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [line('EIGEN')] });
  assert.equal(draft.ok, true);
  w.store.db.prepare("UPDATE tax_code SET kind = 'input', esa_form_line = '400' WHERE id = 'tc_x'").run();
  const issued = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: 'iss-2' });
  assert.equal(issued.error, 'wrong_vat_direction');
});

test('§H-TENANT: the kind is read in THIS workspace only; a code another workspace defines as input is not judged here', () => {
  const w = setup();
  const b = w.other();
  b.store.db
    .prepare("INSERT INTO tax_code (id, workspace_id, code, kind, rate_bp, esa_form_line, label, active) VALUES ('tc_b', ?, 'NURB', 'input', 0, '400', 'Nur B', 1)")
    .run(b.workspaceId);
  assert.equal(refuseWrongVatDirection(b.ctx, [{ taxCode: 'NURB' }])?.error, 'wrong_vat_direction');
  assert.equal(refuseWrongVatDirection(w.ctx, [{ taxCode: 'NURB' }]), null, 'unknown in A: not judged, never read across tenants');
});

test('critic MAJOR 2: a migrated open item refuses an input-side code, writes nothing; an output code passes', async () => {
  const { createMigratedDocument } = await import('../../dist/core/sales/document.js');
  const w = setup();
  const base = { type: 'invoice', number: 'R-2025-0007', contactId: w.contactId, currency: 'CHF', issueDate: '2025-12-31' };
  const before = n(w.store, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?', w.workspaceId);
  const bad = createMigratedDocument(w.ctx, { ...base, lines: [{ netMinor: 100000, taxMinor: 8100, taxCode: 'UST81' }, { netMinor: 5000, taxMinor: 0, taxCode: 'VST-M' }] });
  assert.equal(bad.error, 'wrong_vat_direction');
  assert.equal(bad.position, 2);
  assert.equal(n(w.store, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?', w.workspaceId), before, 'nothing written');
  const good = createMigratedDocument(w.ctx, { ...base, lines: [{ netMinor: 100000, taxMinor: 8100, taxCode: 'UST81' }] });
  assert.equal(good.ok, true, JSON.stringify(good));
});

test('critic minor 4: a replay of a succeeded create or update answers its memo, even after the code was redefined', () => {
  const w = setup();
  w.store.db
    .prepare("INSERT INTO tax_code (id, workspace_id, code, kind, rate_bp, esa_form_line, label, active) VALUES ('tc_r', ?, 'EIGEN2', 'output', 810, '303', 'Eigen', 1)")
    .run(w.workspaceId);
  const input = { type: 'invoice', contactId: w.contactId, lines: [line('EIGEN2')], idempotencyKey: 'memo-c' };
  const first = w.run('create_document', input);
  assert.equal(first.ok, true, JSON.stringify(first));
  const upd = w.run('update_document', { documentId: first.document.id, patch: { lines: [line('EIGEN2'), line('UST81')] }, idempotencyKey: 'memo-u' });
  assert.equal(upd.ok, true);
  w.store.db.prepare("UPDATE tax_code SET kind = 'input' WHERE id = 'tc_r'").run();
  const docs = () => n(w.store, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ?', w.workspaceId);
  const before = docs();
  const replay = w.run('create_document', input);
  assert.equal(replay.ok, true, 'the replay answers the first result, it is not judged again');
  assert.equal(replay.document.id, first.document.id);
  assert.equal(docs(), before, 'no second document');
  const replayU = w.run('update_document', { documentId: first.document.id, patch: { lines: [line('EIGEN2'), line('UST81')] }, idempotencyKey: 'memo-u' });
  assert.equal(replayU.ok, true);
  // A NEW key is judged: the redefined code refuses.
  assert.equal(w.run('create_document', { ...input, idempotencyKey: 'memo-new' }).error, 'wrong_vat_direction');
});

test('an ordinary invoice still issues and posts once (no regression on the happy path)', () => {
  const w = setup();
  const draft = w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [line('UST81'), line('EXPORT0')] });
  const issued = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: 'iss-ok' });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const replay = w.run('issue_invoice', { invoiceId: draft.document.id, idempotencyKey: 'iss-ok' });
  assert.equal(replay.ok, true);
  assert.equal(journalRows(w), 1, 'idempotent: one entry');
});

test('U3: the Pendenz lists drafts, open quotes, open orders and active schedules holding a refused code, live', async () => {
  const { salesLineDirectionProvider } = await import('../../dist/core/sales/salesLineAttention.js');
  const { ATTENTION_PROVIDERS } = await import('../../dist/core/attention/providers.js');
  assert.ok(ATTENTION_PROVIDERS.some((p) => p.queueId === 'sales_line_wrong_vat_direction'), 'registered');
  const w = setup();
  assert.equal(salesLineDirectionProvider.count(w.ctx), 0, 'a clean book has nothing to show');

  const draft = w.run('create_document', { type: 'invoice', contactId: w.contactId, lines: [line('UST81'), line('UST81')] });
  const quote = w.run('quotes_create', { contactId: w.contactId, lines: [line('UST81')] });
  const quoteId = quote.quote?.id ?? quote.document?.id ?? quote.quoteId;
  const order = w.run('sales_order_create', { contactId: w.contactId, lines: [{ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 15000, taxCode: 'UST81' }], idempotencyKey: 'so-p' });
  const sched = w.run('create_recurring_schedule', { contactId: w.contactId, interval: 'monthly', anchorDate: '2026-08-01', lines: [line('UST81')], idempotencyKey: 'r-p' });
  for (const r of [draft, quote, order, sched]) assert.equal(r.ok, true, JSON.stringify(r));

  // The pre-rule state, written behind the guards' back.
  w.store.db.prepare("UPDATE document_line SET tax_code = 'VST-M' WHERE document_id = ? AND position = 2").run(draft.document.id);
  w.store.db.prepare("UPDATE document_line SET tax_code = 'BEZUG' WHERE document_id = ?").run(quoteId);
  w.store.db.prepare("UPDATE document SET status = 'sent' WHERE id = ?").run(quoteId);
  w.store.db.prepare("UPDATE so_line SET tax_code = 'IMPORT' WHERE sales_order_id = ?").run(order.salesOrder.id);
  w.store.db.prepare('UPDATE recurring_schedule SET lines_json = ? WHERE id = ?').run(JSON.stringify([line('VST-I')]), sched.schedule.id);

  assert.equal(salesLineDirectionProvider.count(w.ctx), 4);
  const items = salesLineDirectionProvider.list(w.ctx, { limit: 10 });
  const byKind = Object.fromEntries(items.map((i) => [`${i.entityKind}:${i.entityId}`, i.subtitleParams]));
  assert.deepEqual(byKind[`document:${draft.document.id}`], { position: 2, taxCode: 'VST-M' });
  assert.deepEqual(byKind[`document:${quoteId}`], { position: 1, taxCode: 'BEZUG' });
  assert.equal(byKind[`sales_order:${order.salesOrder.id}`].taxCode, 'IMPORT');
  assert.deepEqual(byKind[`recurring_schedule:${sched.schedule.id}`], { position: 1, taxCode: 'VST-I' });

  // Fixing the line clears it, live (no table to reconcile).
  assert.equal(w.run('update_document', { documentId: draft.document.id, patch: { lines: [line('UST81')] } }).ok, true);
  assert.equal(salesLineDirectionProvider.count(w.ctx), 3);

  // §H-TENANT: another workspace sees none of it.
  const b = w.other();
  assert.equal(salesLineDirectionProvider.count(b.ctx), 0);
});
