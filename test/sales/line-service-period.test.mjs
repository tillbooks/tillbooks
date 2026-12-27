/**
 * A10 US-A10.14 (D232, slice S3a): a service period on a line ("01.10.2026 bis 31.12.2026"). The start is
 * resolved, never assumed (`line ?? document ?? issue date`, D164), so the checks run at write against what
 * is known and again at issue against the full start. A period across a change of the line's OWN rate
 * refuses; zero-rated and exempt lines never do; a proposed era only warns; `new_rate` waits for S3b.
 * Fixtures are synthetic (Atelier Feldmann GmbH).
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
import { settingsSet } from '../../dist/core/settings/settings.js';
import { createMigratedDocument } from '../../dist/core/sales/document.js';
import { judgeLinePeriod } from '../../dist/core/sales/lineGuards.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

function setup(at = AT) {
  const clock = fixedClock(at);
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock });
  const workspaceId = createWorkspace({ store, clock, ids }, { name: 'Atelier Feldmann GmbH' }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
       VALUES ('ct_af', ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)`,
    )
    .run(workspaceId, at);
  const run = (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input });
  const journalRows = () => store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(workspaceId).n;
  return { ctx, store, workspaceId, run, journalRows };
}

const wartung = (taxCode, extra) => ({ description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode, ...extra });
const create = (w, lines, extra = {}) => w.run('create_document', { type: 'invoice', contactId: 'ct_af', lines, ...extra });

test('a period inside one era is stored, read back and posts at the start rate with the start as its trace date', () => {
  const w = setup();
  const doc = create(w, [wartung('UST81', { supplyDate: '2026-07-01', supplyPeriodEnd: '2026-09-30' })]);
  assert.equal(doc.ok, true, JSON.stringify(doc));
  assert.equal(doc.warnings, undefined, 'no warning inside one era');
  const read = w.run('get_document', { documentId: doc.document.id });
  assert.equal(read.lines[0].supplyDate, '2026-07-01');
  assert.equal(read.lines[0].supplyPeriodEnd, '2026-09-30');
  const issued = w.run('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'p-1' });
  assert.equal(issued.ok, true, JSON.stringify(issued));
  const vat = w.store.db
    .prepare("SELECT l.credit_minor AS credit FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = '2200'")
    .get(w.workspaceId);
  assert.equal(vat.credit, 8100, '8.1 % of 1000.00');
});

test('a period across 1.1.2024 on a UST81 line refuses at write, naming the change date and both rates', () => {
  const w = setup();
  const res = create(w, [wartung('UST81', { supplyDate: '2023-10-01', supplyPeriodEnd: '2024-09-30' })]);
  assert.equal(res.ok, false);
  assert.equal(res.error, 'period_spans_rate_change');
  assert.equal(res.position, 1);
  assert.equal(res.changeDate, '2024-01-01');
  assert.equal(res.rateBeforeBp, 770);
  assert.equal(res.rateAfterBp, 810);
});

test('the start comes from the document date when the line has none', () => {
  const w = setup();
  const res = create(w, [wartung('UST81', { supplyPeriodEnd: '2024-03-31' })], { supplyDate: '2023-12-01' });
  assert.equal(res.error, 'period_spans_rate_change');
});

test('zero-rated and exempt lines are never refused across a rate change', () => {
  const w = setup();
  for (const code of ['EXPORT0', 'AUSGENOMMEN', 'AUSLAND0']) {
    const res = create(w, [wartung(code, { supplyDate: '2023-10-01', supplyPeriodEnd: '2024-09-30' })]);
    assert.equal(res.ok, true, `${code}: ${JSON.stringify(res)}`);
  }
});

test('an end before the start refuses invalid_period; a malformed end refuses invalid_date', () => {
  const w = setup();
  assert.equal(create(w, [wartung('UST81', { supplyDate: '2026-07-01', supplyPeriodEnd: '2026-06-30' })]).error, 'invalid_period');
  assert.equal(create(w, [wartung('UST81', { supplyDate: '2026-07-01', supplyPeriodEnd: '31.12.2026' })]).error, 'invalid_date');
});

test('with no line or document date the write waits, and the issue judges against the issue date: nothing posts', () => {
  const w = setup();
  const doc = create(w, [wartung('UST81', { supplyPeriodEnd: '2026-07-10' })]);
  assert.equal(doc.ok, true, 'the start is not known at write');
  const issued = w.run('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'p-2' });
  assert.equal(issued.ok, false);
  assert.equal(issued.error, 'invalid_period', JSON.stringify(issued));
  assert.equal(issued.start, '2026-07-16', 'the issue date is the start');
  const row = w.store.db.prepare('SELECT status, number FROM document WHERE id = ?').get(doc.document.id);
  assert.deepEqual({ ...row }, { status: 'draft', number: null }, 'no number consumed');
  assert.equal(w.journalRows(), 0, 'nothing posted');
});

test('critic minor 3: period_spans_rate_change AT ISSUE: issued on 20.12.2023, a dateless line ending 31.01.2024 refuses, nothing posts', () => {
  const w = setup('2023-12-20T09:00:00.000Z');
  const doc = create(w, [wartung('UST81', { supplyPeriodEnd: '2024-01-31' })]);
  assert.equal(doc.ok, true, 'no start is known at write, so the write waits');
  const issued = w.run('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'p-issue-era' });
  assert.equal(issued.ok, false);
  assert.equal(issued.error, 'period_spans_rate_change', JSON.stringify(issued));
  assert.equal(issued.start, '2023-12-20', 'the issue date is the start');
  assert.equal(issued.changeDate, '2024-01-01');
  assert.equal(w.journalRows(), 0, 'zero journal rows');
  assert.equal(w.store.db.prepare('SELECT number FROM document WHERE id = ?').get(doc.document.id).number, null);
});

test('critic minor 5: a timestamp end is stored as its day (YYYY-MM-DD)', () => {
  const w = setup();
  const doc = create(w, [wartung('UST81', { supplyDate: '2026-07-01', supplyPeriodEnd: '2026-09-30T23:00:00.000Z' })]);
  assert.equal(doc.ok, true, JSON.stringify(doc));
  assert.equal(w.run('get_document', { documentId: doc.document.id }).lines[0].supplyPeriodEnd, '2026-09-30');
  const stored = w.store.db.prepare('SELECT supply_period_end AS e FROM document_line WHERE document_id = ?').get(doc.document.id).e;
  assert.equal(stored, '2026-09-30');
});

test('a document date patched after the write is re-judged at issue', () => {
  const w = setup();
  const doc = create(w, [wartung('UST81', { supplyPeriodEnd: '2026-07-31' })], { supplyDate: '2026-07-01' });
  assert.equal(doc.ok, true);
  assert.equal(w.run('update_document', { documentId: doc.document.id, patch: { supplyDate: '2026-08-15' } }).ok, true);
  const issued = w.run('issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'p-3' });
  assert.equal(issued.error, 'invalid_period');
  assert.equal(w.journalRows(), 0);
});

test('nothing is proposed since the vote of 29.11.2026: a period across 01.01.2028 is written without a word', () => {
  const w = setup();
  const res = create(w, [wartung('UST81', { supplyDate: '2027-10-01', supplyPeriodEnd: '2028-03-31' }), wartung('UST26', { supplyDate: '2027-10-01', supplyPeriodEnd: '2028-03-31' })]);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.deepEqual(res.warnings ?? [], []);
});

test('a proposal warns and never refuses; a reduced line it would not change does not warn (an invented proposal)', () => {
  const w = setup();
  const invented = [{ effectiveFrom: '2031-07-01', normalBp: 830, reducedBp: 260, accommodationBp: 380, saldoLadderBp: [], source: 'invented for this test' }];
  const warnings = [];
  const judge = (taxCode, position) => judgeLinePeriod(w.ctx, { taxCode, supplyPeriodEnd: '2031-12-31' }, '2031-01-01', position, warnings, invented);
  assert.equal(judge('UST81', 1), null);
  assert.equal(judge('UST26', 2), null);
  assert.deepEqual(warnings, [{ code: 'period_spans_proposed_rate_change', position: 1, proposedFrom: '2031-07-01', rateBp: 810, proposedRateBp: 830 }]);
});

test('new_rate is refused by settings_set until S3b, and a stored new_rate row still reads as refuse', () => {
  const w = setup();
  const set = settingsSet(w.ctx, { key: 'invoices.period_across_rate_change', value: 'new_rate', idempotencyKey: 's-1' });
  assert.equal(set.ok, false);
  assert.equal(set.error, 'invalid_input');
  assert.equal(set.reason, 'needs_s3b');
  assert.equal(settingsSet(w.ctx, { key: 'invoices.period_across_rate_change', value: 'refuse', idempotencyKey: 's-2' }).ok, true);

  // A row that bypassed settings_set (a restore, a direct write).
  w.store.db
    .prepare('INSERT OR REPLACE INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(w.workspaceId, 'invoices.period_across_rate_change', JSON.stringify('new_rate'), AT, 'restore');
  const res = create(w, [wartung('UST81', { supplyDate: '2023-10-01', supplyPeriodEnd: '2024-09-30' })]);
  assert.equal(res.error, 'period_spans_rate_change', 'the stored new_rate acts as refuse');
});

test('a migrated open item stores its period and is checked for order only', () => {
  const w = setup();
  const base = { type: 'invoice', number: 'R-2025-0001', contactId: 'ct_af', currency: 'CHF', issueDate: '2025-12-31' };
  const bad = createMigratedDocument(w.ctx, { ...base, lines: [{ netMinor: 100000, taxMinor: 8100, taxCode: 'UST81', supplyDate: '2025-10-01', supplyPeriodEnd: '2025-09-30' }] });
  assert.equal(bad.error, 'invalid_period');
  const good = createMigratedDocument(w.ctx, { ...base, lines: [{ netMinor: 100000, taxMinor: 8100, taxCode: 'UST81', supplyDate: '2023-10-01', supplyPeriodEnd: '2024-09-30' }] });
  assert.equal(good.ok, true, JSON.stringify(good));
  assert.equal(w.run('get_document', { documentId: good.documentId }).lines[0].supplyPeriodEnd, '2024-09-30');
  assert.equal(w.journalRows(), 0, 'a migrated item posts nothing');
});
