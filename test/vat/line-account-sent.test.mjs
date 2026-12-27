// @ts-nocheck
/**
 * V8 of the VAT benchmark (26.12.2026), second cut: a line that names a revenue account.
 *
 * A line books on its item's account, else on what TILL stored for it (billed hours), else on the default. A caller
 * cannot choose it, and `revenueAccountId` inside a line was taken in silence: three Reparatur invoices booked as
 * Handel. The first cut answered with a warning of its own and named the account the line would book on; its check
 * (docs/critics/line-account-r1.md) found that name wrong for billed hours, the quote verbs silent and a number
 * instead of a text dropped. This cut says nothing about accounts any more: the field is one the verb does not have,
 * so the door judges it like every other unknown field inside a line (`mcp.unknown_nested_fields`, refuse by default).
 *
 * The first check's test file tested the answer of the first cut, which is gone. Its cases are measured here again
 * (named R1.1 to R1.5), written by the author of the repair: the second check judges them.
 *
 * Invented data only: Velowerk Sihl (Saldo, Reparatur on 3400, Handel on 3200, default revenue account 3200) and
 * Atelier Feldmann GmbH (hours of a project, billed through B02).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import { handleRest } from '../../dist/api/rest.js';
import { callTool } from '../../dist/api/mcp.js';
import { velowerk } from './velowerk-world.mjs';
import { w0World, approvedEntry, linesOf } from '../retainers/w0-support.mjs';

const line = (more = {}) => ({ description: 'Reparatur frei', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', ...more });
const FIELD = 'revenueAccountId';

let seq = 0;
const key = () => `las-${(seq += 1)}`;
function doors(w) {
  const rest = (name, input, actor = 'studio') => handleRest(name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.deps(actor)).body;
  const mcp = (name, input, actor = 'agent') => JSON.parse(callTool(w.deps(actor), name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }).content[0].text);
  return { rest, mcp };
}
const bookedOn = (store, documentId) =>
  store.db
    .prepare(
      `SELECT a.number AS n FROM document d JOIN journal_line l ON l.entry_id = d.posted_entry_id JOIN account a ON a.id = l.account_id
        WHERE d.id = ? AND a.number LIKE '3%' ORDER BY l.rowid`,
    )
    .all(documentId)
    .map((r) => r.n);
const TRACE = new Set(['agent_session', 'agent_turn', 'agent_call']);
function digest(db) {
  const h = createHash('sha256');
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
    if (TRACE.has(name)) continue;
    h.update(name);
    for (const row of db.prepare(`SELECT * FROM "${name}"`).all()) h.update(JSON.stringify(row));
  }
  return h.digest('hex');
}
const refusedAt = (r, field) => assert.deepEqual([r.ok, r.error, r.field], [false, 'unknown_field', field], JSON.stringify(r).slice(0, 300));

test('the case: a free line that names 3400 is refused and names the field; nothing is written', () => {
  const w = velowerk();
  const { rest, mcp } = doors(w);
  for (const [door, actor] of [[rest, 'studio'], [rest, 'agent'], [mcp, 'studio'], [mcp, 'agent']]) {
    const before = digest(w.store.db);
    refusedAt(door('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [line({ [FIELD]: '3400' })] }, actor), `lines[0].${FIELD}`);
    assert.equal(digest(w.store.db), before, 'no table changed');
  }
  const id = w.draft([[null, 100_000]]);
  const before = digest(w.store.db);
  refusedAt(rest('update_document', { documentId: id, patch: { lines: [line(), line({ [FIELD]: w.acc('3400') })] } }), `patch.lines[1].${FIELD}`);
  assert.equal(digest(w.store.db), before, 'the draft stands as it was');
  // The refusal does not point at another field as if the account could be chosen there.
  const r = rest('create_document', { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: '3400' })] });
  assert.equal(r.didYouMean ?? null, null);
});

test('R1.3: the value may be anything (a number, an object, a list, true, null): the field is refused all the same', () => {
  const w = velowerk();
  const { rest } = doors(w);
  for (const v of [3400, { number: '3400' }, ['3400'], true, null, '']) {
    const before = digest(w.store.db);
    refusedAt(rest('create_document', { type: 'invoice', contactId: w.customer, lines: [line({ [FIELD]: v })] }), `lines[0].${FIELD}`);
    assert.equal(digest(w.store.db), before);
  }
});

test('R1.4: every verb that takes lines refuses it: quotes, document_edit, a Serie', () => {
  const w = velowerk();
  const { rest } = doors(w);
  refusedAt(rest('sales_order_create', { contactId: w.customer, lines: [line({ [FIELD]: '3400' })] }), `lines[0].${FIELD}`);
  refusedAt(rest('quotes_create', { contactId: w.customer, lines: [line({ [FIELD]: '3400' })] }), `lines[0].${FIELD}`);
  const q = rest('quotes_create', { contactId: w.customer, lines: [line()] });
  assert.equal(q.ok, true, JSON.stringify(q));
  refusedAt(rest('quotes_update', { quoteId: q.document.id, patch: { lines: [line({ [FIELD]: '3400' })] } }), `patch.lines[0].${FIELD}`);
  refusedAt(rest('create_document', { type: 'quote', contactId: w.customer, lines: [line({ [FIELD]: '3400' })] }), `lines[0].${FIELD}`);
  const id = w.draft([[null, 100_000]]);
  const lineId = w.store.db.prepare('SELECT id FROM document_line WHERE document_id = ?').get(id).id;
  refusedAt(rest('document_edit', { documentId: id, ops: [{ op: 'line_add', line: line({ [FIELD]: '3400' }) }] }), `ops[0].line.${FIELD}`);
  refusedAt(rest('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId, fields: { [FIELD]: '3400' } }] }), `ops[0].fields.${FIELD}`);
  refusedAt(rest('create_recurring_schedule', { contactId: w.customer, name: 'Abo', interval: 'monthly', startDate: '2026-07-01', lines: [line({ [FIELD]: '3400' })] }), `lines[0].${FIELD}`);
});

test('R1.5: no read answers the field on a line, so a draft sent back as read is taken whole', () => {
  const w = velowerk();
  const { rest } = doors(w);
  const id = w.draft([['3400', 300_000], [null, 100_000]]);
  const read = rest('get_document', { documentId: id });
  assert.equal(read.ok, true, JSON.stringify(read).slice(0, 300));
  for (const l of read.lines) assert.equal(FIELD in l, false, 'a read line carries no revenueAccountId');
  const back = rest('update_document', { documentId: id, patch: { lines: read.lines } });
  assert.equal(back.ok, true, JSON.stringify(back).slice(0, 400));
  assert.equal(rest('issue_invoice', { invoiceId: id }).ok, true);
  assert.deepEqual(bookedOn(w.store, id), ['3400', '3200'], 'the item line on its item\'s account, the free line on the default');
});

test('R1.1 and R1.2: billed hours keep the account TILL stored, with or without the line id, and no answer names an account', () => {
  const w = w0World({ tag: 'las-h' });
  w.store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3400'").run(w.workspaceId);
  w.call('settings_set', { key: 'invoices.issue_without_payment_part', value: 'allow', idempotencyKey: 'las-h-pp' });
  const b = w.call('billing_generate_invoice', { contactId: w.contactId, timeEntryIds: [approvedEntry(w, 60)], idempotencyKey: 'las-h-bill' });
  assert.equal(b.ok, true, JSON.stringify(b));
  const [l] = linesOf(w, b.invoiceId);
  const same = { description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor, taxCode: l.tax_code, supplyDate: l.supply_date };
  const rest = (name, input) => handleRest(name, { workspaceId: w.workspaceId, idempotencyKey: key(), ...input }, w.ctx).body;
  // Sent with the account: refused, whether the id is there or not, and whichever account is named.
  refusedAt(rest('update_document', { documentId: b.invoiceId, patch: { lines: [{ ...same, [FIELD]: '3400' }] } }), `patch.lines[0].${FIELD}`);
  refusedAt(rest('update_document', { documentId: b.invoiceId, patch: { lines: [{ id: b.lineIds[0], ...same, [FIELD]: '3200' }] } }), `patch.lines[0].${FIELD}`);
  // Sent with its id and without the account: taken, and it books on the hours' account as before.
  const u = rest('update_document', { documentId: b.invoiceId, patch: { lines: [{ id: b.lineIds[0], ...same }] } });
  assert.equal(u.ok, true, JSON.stringify(u).slice(0, 300));
  assert.equal(JSON.stringify(u).includes('booksOn'), false);
  assert.equal(w.call('issue_invoice', { invoiceId: b.invoiceId, idempotencyKey: 'las-h-issue' }).ok, true);
  assert.deepEqual(bookedOn(w.store, b.invoiceId), ['3400']);
});

test('the setting carries it on a create: warn writes the draft and names the field, ignore says nothing; the line books on the default either way', () => {
  const w = velowerk();
  const { rest } = doors(w);
  w.do('settings_set', { key: 'mcp.unknown_nested_fields', value: 'warn' });
  const c = rest('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [line({ [FIELD]: '3400' })] });
  assert.equal(c.ok, true, JSON.stringify(c).slice(0, 300));
  assert.equal(JSON.stringify(c.warnings ?? []).includes(`lines[0].${FIELD}`), true, JSON.stringify(c.warnings));
  assert.equal(rest('issue_invoice', { invoiceId: c.document.id }).ok, true);
  assert.deepEqual(bookedOn(w.store, c.document.id), ['3200']);
  w.do('settings_set', { key: 'mcp.unknown_nested_fields', value: 'ignore' });
  const i = rest('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [line({ [FIELD]: '3400' })] });
  assert.equal(i.ok, true, JSON.stringify(i).slice(0, 300));
  assert.equal(JSON.stringify(i.warnings ?? []).includes(FIELD), false);
});

test('the copies TILL makes itself (duplicate, credit note, quote to invoice) are not touched', () => {
  const w = velowerk();
  const { rest } = doors(w);
  const id = w.invoice([['3400', 300_000], [null, 100_000]]);
  assert.equal(rest('duplicate_document', { documentId: id }).ok, true);
  assert.equal(rest('create_credit_note', { fromInvoiceId: id, mode: 'full', reason: 'Muster' }).ok, true);
  const q = rest('quotes_create', { contactId: w.customer, lines: [line()] });
  assert.equal(rest('quotes_send', { quoteId: q.document.id }).ok, true);
  assert.equal(rest('quotes_accept', { quoteId: q.document.id }).ok, true);
  const c = rest('quotes_convert', { quoteId: q.document.id, to: 'invoice' });
  assert.equal(c.ok, true, JSON.stringify(c).slice(0, 300));
});
