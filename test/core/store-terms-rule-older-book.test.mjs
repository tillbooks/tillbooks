// @ts-nocheck
/**
 * A00 §12 and US-C00.40 on a book from before both: it has no column that says how the days are counted and no table of
 * templates. Opened by this build it keeps every stored due date, its drafts fall due as they did, a proposal drafted
 * before still runs, and nothing in it names a rule or a template.
 *
 * A real file, put back to the older shape, opened by the real store. Invented parties, amounts and dates.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';

import { callTool } from '../../dist/api/mcp.js';
import { getAction } from '../../dist/api/registry.js';
import { registerAccessGate } from '../../dist/core/access/accessGate.js';
import { fixedClock } from '../../dist/core/clock.js';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { SCHEMA_GENERATION } from '../../dist/core/store/schema.js';
import { AT, book } from '../sales/so-w0-support.mjs';

const LINE = { description: 'Regal', quantityMilli: 1000, unitPriceMinor: 25000, taxCode: 'UST81' };
const RULE_COLUMN = /payment_terms_rule$/;

test('an older book opens, keeps its due dates, and counts plain days', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-terms-rule-'));
  try {
    const file = join(dir, 'till.db');
    const clock = fixedClock(AT);
    const store = new SqliteStore({ location: file, clock });
    const w = book({ store });
    w.must('update_company_profile', { defaultPaymentTermsDays: 20 });
    const party = (paymentTermsDays) => w.must('create_contact', { partyRole: 'customer', name: `Kunde ${w.key('n')}`, ...(paymentTermsDays === null ? {} : { paymentTermsDays }), idempotencyKey: w.key('c') }).contact.id;
    const draft = (contactId) => w.must('create_document', { type: 'invoice', contactId, lines: [LINE], idempotencyKey: w.key('d') }).document.id;
    const parties = [[party(30), '2026-08-15'], [party(0), '2026-07-16'], [party(null), '2026-08-05']];
    const issued = parties.map(([id, due]) => [draft(id), due]);
    for (const [id] of issued) w.must('issue_invoice', { invoiceId: id, idempotencyKey: w.key('is') });
    const waiting = parties.map(([id, due]) => [draft(id), due]);
    const order = w.must('sales_order_create', { contactId: parties[0][0], lines: [LINE], paymentTermsDays: 10, idempotencyKey: 'o' }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: order, idempotencyKey: 'k' });
    waiting.push([w.must('sales_order_invoice', { salesOrderId: order, idempotencyKey: 'i' }).invoiceId, '2026-07-26']);
    const proposed = draft(parties[0][0]);
    const deps = (s) => ({ store: s, clock, ids: w.ids });
    const asked = JSON.parse(callTool({ ...deps(store), actor: 'agent' }, 'issue_invoice', { workspaceId: w.workspaceId, invoiceId: proposed, idempotencyKey: 'a' }).content[0].text);
    assert.equal(asked.drafted, true, JSON.stringify(asked));
    store.close();

    // Back to the older shape: no rule anywhere, no template.
    const raw = new Database(file);
    registerAccessGate(raw);
    raw.pragma('foreign_keys = OFF');
    const tables = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all();
    const ruled = tables.flatMap((t) => raw.pragma(`table_info("${t}")`).filter((c) => RULE_COLUMN.test(c.name)).map((c) => [t, c.name]));
    assert.deepEqual(ruled.map(([t]) => t).sort(), ['contact', 'document', 'purchase_order', 'sales_order', 'workspace']);
    for (const [t, c] of ruled) raw.exec(`ALTER TABLE "${t}" DROP COLUMN "${c}"`);
    raw.exec('DROP TABLE contact_template');
    raw.pragma(`user_version = ${SCHEMA_GENERATION - 1}`);
    const rows = (db) => Object.fromEntries(ruled.map(([t]) => [t, db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all().map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !RULE_COLUMN.test(k))))]));
    const before = rows(raw);
    raw.close();

    const again = new SqliteStore({ location: file, clock });
    assert.equal(again.db.pragma('user_version', { simple: true }), SCHEMA_GENERATION);
    assert.deepEqual(rows(again.db), before, 'no stored row moved');
    for (const [t, c] of ruled) assert.equal(again.db.prepare(`SELECT COUNT(*) FROM "${t}" WHERE "${c}" IS NOT NULL`).pluck().get(), 0, t);

    const run = (verb, input) => {
      const r = getAction(verb).run({ ...deps(again), actor: 'user_1', embedder: true }, { workspaceId: w.workspaceId, ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 400)}`);
      return r;
    };
    const due = (documentId) => run('get_document', { documentId }).document.dueDate;
    for (const [id, day] of issued) assert.equal(due(id), day);
    for (const [id, day] of waiting) {
      run('issue_invoice', { invoiceId: id, idempotencyKey: `late-${id}` });
      assert.equal(due(id), day);
    }
    run('approve_drafted_action', { actionId: asked.actionId });
    assert.equal(due(proposed), '2026-08-15', 'a proposal drafted before still runs');
    assert.deepEqual(run('contact_templates', {}).templates, []);
    assert.equal(JSON.stringify([run('get_company_profile', {}), run('list_contacts', {}), run('get_document', { documentId: issued[0][0] })]).includes('ermsRule'), false, 'nothing names a rule');
    again.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
