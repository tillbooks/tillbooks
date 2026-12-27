// @ts-nocheck
/**
 * D00 US-D00.54 (row use-draft-hint, R1): an open draft shows «Stammdaten geändert» per field when the item's
 * price, VAT code or account moved away from what the line was FILLED with, and takes it with one versioned write.
 * A typed price, VAT code or account is never hinted and never overwritten.
 *
 * The three R6 assertions: a replayed take writes once, another workspace is refused and unchanged, and the
 * journal does not move. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { WAY_BACK } from '../../dist/core/agent/wayBack.js';
import { book as baseBook } from '../sales/so-w0-support.mjs';

// D278: the default is off (a one-person book shows no badge), so these tests switch the hint on first.
function book(opts) {
  const w = baseBook(opts);
  w.must('settings_set', { key: 'masterdata.drafts', value: 'hint', idempotencyKey: w.key('s0') });
  return w;
}

// journal_line carries no workspace_id: its rows are counted through their entry.
const count = (w, table) =>
  table === 'journal_line'
    ? w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ?').get(w.workspaceId).n
    : w.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(w.workspaceId).n;

function draftWithFilledLine(w, extraLines = []) {
  const item = w.must('create_item', { name: 'Hocker Eiche', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const doc = w.must('create_document', {
    type: 'invoice',
    contactId: w.contactId,
    currency: 'CHF',
    lines: [{ itemId, fillFromItem: true, quantityMilli: 2000 }, ...extraLines.map((l) => ({ itemId, fillFromItem: true, ...l }))],
    idempotencyKey: w.key('cd'),
  });
  return { itemId, documentId: doc.document.id, doc: doc.document };
}

const hints = (w, documentId) => w.must('document_item_changes', { documentId });

test('a filled, untouched line shows the price change; no change shows nothing', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  assert.deepEqual(hints(w, documentId).changes, [], 'no change: no badge');
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  assert.equal(h.mode, 'hint');
  assert.deepEqual(h.changes.map((c) => [c.position, c.field, c.from, c.to]), [[1, 'unitPriceMinor', 12000, 13000]]);
});

test('a typed price and a typed VAT code are never hinted nor overwritten by «alle übernehmen»', () => {
  const w = book();
  // Line 2 typed its price at fill (explicit wins: nothing filled for the price).
  const { itemId, documentId } = draftWithFilledLine(w, [{ unitPriceMinor: 11500 }]);
  // Line 1: filled at 120.00, then the person types 115.00 and UST26 (the Studio sends the filled values back).
  const lines = w.must('get_document', { documentId }).lines;
  const rewritten = lines.map((l, i) => {
    const { id: _id, lineTotalMinor: _t, position: _p, creditedLinePosition: _c, sourceLinePosition: _s, optional: _o, ...rest } = l;
    return i === 0 ? { ...rest, unitPriceMinor: 11500, taxCode: 'UST26' } : rest;
  });
  w.must('update_document', { documentId, patch: { lines: rewritten }, idempotencyKey: w.key('ud') });
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000, defaultTaxCode: 'UST38' }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  assert.deepEqual(
    h.changes.map((c) => [c.position, c.field]),
    [[2, 'taxCode']],
    'line 1 typed both, line 2 typed its price: only line 2 code was filled and untouched',
  );
  w.must('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') });
  const after = w.must('get_document', { documentId }).lines;
  assert.deepEqual(after.map((l) => [l.unitPriceMinor, l.taxCode]), [[11500, 'UST26'], [11500, 'UST38']]);
});

test('übernehmen writes the price and the totals; a replay writes once; a stale version is refused draft_changed', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  const journal = [count(w, 'journal_entry'), count(w, 'journal_line')];
  const input = { documentId, version: h.version, idempotencyKey: w.key('ap') };
  const a = w.must('document_item_changes_apply', input);
  const got = w.must('get_document', { documentId });
  assert.equal(got.lines[0].unitPriceMinor, 13000);
  assert.deepEqual(a.applied, [{ lineId: got.lines[0].id, position: 1, field: 'unitPriceMinor', from: 12000, to: 13000 }], 'the take names the stored line, as the read does');
  assert.equal(h.changes[0].lineId, got.lines[0].id);
  assert.equal(got.lines[0].lineTotalMinor, 26000);
  assert.equal(got.document.subtotalMinor, 26000);
  assert.deepEqual(w.must('document_item_changes_apply', input), a, 'replay answers the first result');
  assert.equal(w.must('get_document', { documentId }).lines[0].unitPriceMinor, 13000);
  assert.deepEqual(hints(w, documentId).changes, [], 'taken: no badge');
  assert.deepEqual([count(w, 'journal_entry'), count(w, 'journal_line')], journal, 'posts nothing');
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 14000 }, idempotencyKey: w.key('up2') });
  const stale = w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap2') });
  assert.equal(stale.error, 'draft_changed');
  assert.equal(w.must('get_document', { documentId }).lines[0].unitPriceMinor, 13000);
});

// G0 code critic, finding 1: the take writes only what the hint showed, never a value recomputed at take time.
test('the item moves after the hint was read: the take with the old version is refused draft_changed and writes nothing', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  assert.deepEqual(h.changes.map((c) => [c.field, c.from, c.to]), [['unitPriceMinor', 12000, 13000]], 'the hint shows 120.00 to 130.00');
  // The item moves again; the draft's lines do not.
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 14000 }, idempotencyKey: w.key('up2') });
  const rows = () => JSON.stringify(w.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, documentId));
  const before = [rows(), w.must('get_document', { documentId }).document.subtotalMinor];
  const key = w.key('ap');
  const r = w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: key });
  assert.equal(r.error, 'draft_changed', JSON.stringify(r));
  assert.deepEqual([rows(), w.must('get_document', { documentId }).document.subtotalMinor], before, 'nothing written: still 120.00');
  // The refusal is thrown, never remembered: the same key with the fresh version takes what the new hint shows.
  const fresh = hints(w, documentId);
  assert.deepEqual(fresh.changes.map((c) => [c.field, c.from, c.to]), [['unitPriceMinor', 12000, 14000]]);
  assert.notEqual(fresh.version, h.version, 'a moved new value is a new version');
  w.must('document_item_changes_apply', { documentId, version: fresh.version, idempotencyKey: key });
  assert.equal(w.must('get_document', { documentId }).lines[0].unitPriceMinor, 14000);
});

test('a moved VAT code or account after the read is refused draft_changed too', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  w.must('update_item', { itemId, patch: { defaultTaxCode: 'UST26' }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  assert.deepEqual(h.changes.map((c) => [c.field, c.to]), [['taxCode', 'UST26']]);
  w.must('update_item', { itemId, patch: { defaultTaxCode: 'UST38' }, idempotencyKey: w.key('up2') });
  assert.equal(w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') }).error, 'draft_changed');
  assert.equal(w.must('get_document', { documentId }).lines[0].taxCode, 'UST81');
});

// G0 code critic, finding 2: the filled stamp is the engine's; a caller-sent stamp is ignored, never stored.
const bare = (l) => {
  const { id: _id, lineTotalMinor: _t, position: _p, creditedLinePosition: _c, sourceLinePosition: _s, optional: _o, ...rest } = l;
  return rest;
};
const stampRow = (w, documentId) =>
  w.store.db.prepare('SELECT unit_price_minor AS p, filled_price_minor AS fp, filled_tax_code AS ft, filled_account_id AS fa FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, documentId);

test('an agent sends a stamp equal to its typed price: the stamp is ignored and the take never overwrites the typed price', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  // The line was filled at 120.00; the agent types 115.00 and forges the stamp to match.
  const lines = w.must('get_document', { documentId }).lines.map((l) => ({ ...bare(l), unitPriceMinor: 11500, filledPriceMinor: 11500 }));
  w.must('update_document', { documentId, patch: { lines }, idempotencyKey: w.key('ud') });
  // G0 code critic r2 (LOW 3): a sent stamp that differs from the stored one is cleared, never stored.
  assert.equal(stampRow(w, documentId)[0].fp, null, 'the caller\'s stamp is never stored; a differing one clears it');
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  assert.deepEqual(h.changes.filter((c) => c.field === 'unitPriceMinor'), [], 'a typed price is never hinted');
  w.must('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') });
  assert.equal(w.must('get_document', { documentId }).lines[0].unitPriceMinor, 11500, 'the typed price stays');
});

test('a create that sends stamps stores none; a text-only rewrite of a typed line gains none', () => {
  const w = book();
  const item = w.must('create_item', { name: 'Hocker Eiche', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const typed = { itemId, unitPriceMinor: 11500, taxCode: 'UST81', filledPriceMinor: 11500, filledTaxCode: 'UST81', filledAccountId: 'acc_forged' };
  const plain = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [typed], idempotencyKey: w.key('c1') });
  assert.deepEqual(stampRow(w, plain.document.id), [{ p: 11500, fp: null, ft: null, fa: null }], 'legacy line: no stamp');
  // A fill that states its price fills only the VAT code: the caller's price stamp is ignored there too.
  const filled = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ ...typed, taxCode: undefined, fillFromItem: true }], idempotencyKey: w.key('c2') });
  const row = stampRow(w, filled.document.id)[0];
  assert.equal(row.fp, null, 'a typed price at fill carries no price stamp');
  assert.equal(row.ft, 'UST81', 'the filled code is stamped by the filler');
  assert.notEqual(row.fa, 'acc_forged');
  // A rewrite of the typed line that sends stamps back gains none: there is no stored stamp to carry.
  const lines = w.must('get_document', { documentId: plain.document.id }).lines.map((l) => ({ ...bare(l), filledPriceMinor: 11500 }));
  w.must('update_document', { documentId: plain.document.id, patch: { lines }, idempotencyKey: w.key('ud') });
  assert.deepEqual(stampRow(w, plain.document.id), [{ p: 11500, fp: null, ft: null, fa: null }]);
});

test('quotes: a filled quote line keeps the stamps its fill set (C02 hands them over as fresh)', () => {
  const w = book();
  const item = w.must('create_item', { name: 'Hocker Eiche', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const q = w.must('quotes_create', { contactId: w.contactId, lines: [{ itemId, fillFromItem: true }, { itemId, unitPriceMinor: 9000, filledPriceMinor: 9000 }], idempotencyKey: w.key('qc') });
  const quoteId = q.quote?.id ?? q.document?.id ?? q.id;
  const rows = stampRow(w, quoteId);
  assert.deepEqual([rows[0].p, rows[0].fp, rows[0].ft], [12000, 12000, 'UST81']);
  assert.equal(rows[1].fp, null, 'the typed quote line carries no stamp');
});

test('an archived item shows the reason and refuses übernehmen; off shows nothing; an issued document shows nothing', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  w.store.db.prepare('UPDATE item SET archived = 1 WHERE id = ?').run(itemId);
  const h = hints(w, documentId);
  assert.equal(h.changes[0].blocked, 'item_archived');
  assert.equal(w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') }).error, 'item_archived');
  assert.equal(w.must('get_document', { documentId }).lines[0].unitPriceMinor, 12000);
  w.store.db.prepare('UPDATE item SET archived = 0 WHERE id = ?').run(itemId);
  w.must('settings_set', { key: 'masterdata.drafts', value: 'off', idempotencyKey: w.key('s') });
  assert.deepEqual(hints(w, documentId).changes, []);
  w.must('settings_set', { key: 'masterdata.drafts', value: 'hint', idempotencyKey: w.key('s') });
  w.must('issue_invoice', { invoiceId: documentId, idempotencyKey: w.key('ii') });
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 15000 }, idempotencyKey: w.key('up3') });
  assert.deepEqual(hints(w, documentId).changes, [], 'issued documents never show it');
});

test('§H-TENANT: another workspace cannot read or take the hint, and nothing changes', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  const other = book({ name: 'Schreinerei Baden GmbH', store: w.store, ids: w.ids });
  assert.equal(other.run('document_item_changes', { documentId }).error, 'not_found');
  assert.equal(other.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: other.key('x') }).error, 'not_found');
  assert.equal(w.must('get_document', { documentId }).lines[0].unitPriceMinor, 12000);
});

// Security review on G0, finding 1: the hint's target is what THE filler would write now, never the raw item default.
const listOf = (w) => {
  const list = w.must('price_lists_upsert', { name: 'Moser', contactId: w.contactId, idempotencyKey: w.key('pl') });
  return list.priceList?.id ?? list.priceListId ?? list.id;
};
const lineAfter = (w, documentId) => w.must('get_document', { documentId }).lines[0];

test('a contact with a price list: the item default moving is no change; the list price moving is the change', () => {
  const w = book();
  const item = w.must('create_item', { name: 'Hocker Eiche', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const priceListId = listOf(w);
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 10000, currency: 'CHF', validFrom: '2020-01-01', idempotencyKey: w.key('pp') });
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId, fillFromItem: true }], idempotencyKey: w.key('cd') });
  const documentId = doc.document.id;
  assert.equal(lineAfter(w, documentId).unitPriceMinor, 10000);
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  assert.deepEqual(hints(w, documentId).changes, [], 'the contact pays the list price: the base moving changes nothing for this draft');
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 9500, currency: 'CHF', validFrom: '2021-01-01', idempotencyKey: w.key('pp2') });
  const h = hints(w, documentId);
  assert.deepEqual(h.changes.map((c) => [c.field, c.from, c.to]), [['unitPriceMinor', 10000, 9500]]);
  w.must('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') });
  assert.equal(lineAfter(w, documentId).unitPriceMinor, 9500);
});

test('a EUR draft whose price now resolves in CHF is blocked currency_mismatch and keeps its price', () => {
  const w = book();
  const item = w.must('create_item', { name: 'Hocker Eiche', defaultUnitPriceMinor: 12000, defaultTaxCode: 'UST81', idempotencyKey: w.key('it') });
  const itemId = item.item?.id ?? item.itemId;
  const priceListId = listOf(w);
  w.must('price_lists_set_price', { priceListId, itemId, priceMinor: 9000, currency: 'EUR', validFrom: '2020-01-01', idempotencyKey: w.key('pp') });
  const doc = w.must('create_document', { type: 'invoice', contactId: w.contactId, currency: 'EUR', lines: [{ itemId, fillFromItem: true }], idempotencyKey: w.key('cd') });
  const documentId = doc.document.id;
  assert.equal(lineAfter(w, documentId).unitPriceMinor, 9000);
  // The EUR row goes: the resolver now answers the CHF base price, which a EUR draft must never take.
  w.store.db.prepare('DELETE FROM price_list_item WHERE workspace_id = ? AND item_id = ?').run(w.workspaceId, itemId);
  const h = hints(w, documentId);
  assert.deepEqual(h.changes.map((c) => [c.field, c.to, c.blocked]), [['unitPriceMinor', null, 'currency_mismatch']]);
  assert.equal(w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') }).error, 'currency_mismatch');
  assert.equal(lineAfter(w, documentId).unitPriceMinor, 9000);
});

test('an item code that is now archived or purchase-only is blocked by the filler checks, never written', () => {
  for (const [code, setup, expected] of [
    ['UST38', (w) => w.store.db.prepare("UPDATE tax_code SET active = 0 WHERE workspace_id = ? AND code = 'UST38'").run(w.workspaceId), 'archived_tax_code'],
    ['VST-M', () => {}, 'tax_code_wrong_direction'],
  ]) {
    const w = book();
    const { itemId, documentId } = draftWithFilledLine(w);
    setup(w);
    w.store.db.prepare('UPDATE item SET default_tax_code = ? WHERE workspace_id = ? AND id = ?').run(code, w.workspaceId, itemId);
    const h = hints(w, documentId);
    assert.ok(h.changes.length > 0 && h.changes.every((c) => c.blocked === expected && c.to === null), `${code}: ${JSON.stringify(h.changes)}`);
    assert.equal(w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') }).error, expected);
    assert.equal(lineAfter(w, documentId).taxCode, 'UST81');
  }
});

// Security review on G0, finding 2: the same line locks as update_document.
test('a derived credit note and a Mandat draft show no hint and refuse the take; no row changes', () => {
  const rows = (w, documentId) => JSON.stringify(w.store.db.prepare('SELECT * FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, documentId));
  // A Gutschrift derived from an issued invoice.
  {
    const w = book();
    const { itemId, documentId: invoiceId } = draftWithFilledLine(w);
    w.must('issue_invoice', { invoiceId, idempotencyKey: w.key('ii') });
    const cn = w.must('create_credit_note', { fromInvoiceId: invoiceId, idempotencyKey: w.key('cn') });
    const documentId = cn.document.id;
    // Even a credit line that carries a fill stamp is never re-priced from the item.
    w.store.db.prepare('UPDATE document_line SET filled_price_minor = unit_price_minor, item_id = ? WHERE workspace_id = ? AND document_id = ?').run(itemId, w.workspaceId, documentId);
    w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
    const h = hints(w, documentId);
    assert.deepEqual(h.changes, []);
    const before = rows(w, documentId);
    assert.equal(w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') }).error, 'credit_note_lines_derived');
    assert.equal(rows(w, documentId), before);
  }
  // A Mandat draft (a live retainer draw points at it; synthetic row).
  {
    const w = book();
    const { itemId, documentId } = draftWithFilledLine(w);
    w.store.db.pragma('foreign_keys = OFF');
    w.store.db
      .prepare("INSERT INTO retainer_draws (id, workspace_id, retainer_id, period_key, kind, invoice_id, created_at) VALUES ('rd_t1', ?, 'rt_none', '2026-07', 'fee', ?, '2026-07-16T00:00:00.000Z')")
      .run(w.workspaceId, documentId);
    w.store.db.pragma('foreign_keys = ON');
    w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
    const h = hints(w, documentId);
    assert.deepEqual(h.changes, []);
    const before = rows(w, documentId);
    assert.equal(w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') }).error, 'mandate_invoice');
    assert.equal(rows(w, documentId), before);
  }
});

test('D278: the default is off: a fresh book shows no hint and refuses the take', () => {
  const w = baseBook();
  const { itemId, documentId } = draftWithFilledLine(w);
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  assert.equal(h.mode, 'off');
  assert.deepEqual(h.changes, []);
  assert.equal(w.run('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') }).error, 'setting_off');
});

test('D159 way back: update_document patches the taken line back to its earlier price, and the totals follow', () => {
  assert.deepEqual([...WAY_BACK.document_item_changes_apply], ['update_document']);
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  const earlier = w.must('get_document', { documentId }).lines.map((l) => {
    const { id: _id, lineTotalMinor: _t, position: _p, creditedLinePosition: _c, sourceLinePosition: _s, optional: _o, ...rest } = l;
    return rest;
  });
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  const h = hints(w, documentId);
  w.must('document_item_changes_apply', { documentId, version: h.version, idempotencyKey: w.key('ap') });
  assert.equal(lineAfter(w, documentId).unitPriceMinor, 13000, 'taken');
  const journal = [count(w, 'journal_entry'), count(w, 'journal_line')];
  w.must('update_document', { documentId, patch: { lines: earlier }, idempotencyKey: w.key('back') });
  const back = w.must('get_document', { documentId });
  assert.deepEqual(back.lines.map((l) => [l.unitPriceMinor, l.taxCode, l.lineTotalMinor]), [[12000, 'UST81', 24000]]);
  assert.equal(back.document.subtotalMinor, 24000);
  assert.equal(back.document.status, 'draft');
  assert.deepEqual([count(w, 'journal_entry'), count(w, 'journal_line')], journal, 'the way back posts nothing');
});

// G0 code critic r2, LOW 2: a draft's currency change clears every line stamp (the lines count as typed), so no take
// writes a price from the old currency.
test('a currency change clears the carried stamps: with a line rewrite, and with a currency-only patch', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  // The rewrite drops filledFromItemAt (so the filled-line refusal does not fire) but sends the stamps back.
  const noFillAt = () => w.must('get_document', { documentId }).lines.map((l) => {
    const { filledFromItemAt: _f, ...rest } = bare(l);
    return rest;
  });
  w.must('update_document', { documentId, patch: { currency: 'EUR', lines: noFillAt() }, idempotencyKey: w.key('u1') });
  assert.deepEqual(stampRow(w, documentId), [{ p: 12000, fp: null, ft: null, fa: null }], 'the rewrite in the new currency carries no stamp');

  // A second draft: the stamps carry on a same-currency rewrite, then a currency-only patch clears them.
  const second = draftWithFilledLine(w);
  const lines2 = w.must('get_document', { documentId: second.documentId }).lines.map((l) => {
    const { filledFromItemAt: _f, ...rest } = bare(l);
    return rest;
  });
  w.must('update_document', { documentId: second.documentId, patch: { lines: lines2 }, idempotencyKey: w.key('u2') });
  assert.equal(stampRow(w, second.documentId)[0].fp, 12000, 'a same-currency rewrite carries the stamp');
  w.must('update_document', { documentId: second.documentId, patch: { currency: 'EUR' }, idempotencyKey: w.key('u3') });
  assert.deepEqual(stampRow(w, second.documentId), [{ p: 12000, fp: null, ft: null, fa: null }], 'the currency-only patch clears the stamps');

  // No hint and no take on either draft: the CHF item price never reaches a EUR line.
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up') });
  w.must('update_item', { itemId: second.itemId, patch: { defaultUnitPriceMinor: 13000 }, idempotencyKey: w.key('up2') });
  for (const id of [documentId, second.documentId]) {
    const h = hints(w, id);
    assert.deepEqual(h.changes, [], 'a typed line is never hinted');
    w.must('document_item_changes_apply', { documentId: id, version: h.version, idempotencyKey: w.key('ap') });
    assert.equal(w.must('get_document', { documentId: id }).lines[0].unitPriceMinor, 12000);
  }
});

// G0 code critic r2, LOW 3: a rewrite may reorder or delete lines, so a stamp follows its line id, never its position.
test('a reorder: the stamps follow the line id; without ids a stamp that does not match the stored one is cleared', () => {
  const w = book();
  const { itemId, documentId } = draftWithFilledLine(w);
  // Line 2 is filled after the item moved to 90.00: two lines of the same item with different stamps.
  w.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 9000 }, idempotencyKey: w.key('up') });
  const first = w.must('get_document', { documentId }).lines.map(bare);
  w.must('update_document', { documentId, patch: { lines: [...first, { itemId, fillFromItem: true }] }, idempotencyKey: w.key('u1') });
  assert.deepEqual(stampRow(w, documentId).map((r) => [r.p, r.fp]), [[12000, 12000], [9000, 9000]]);

  // Swap the two lines, each sending its own id back: the stamps travel with their lines.
  const withIds = w.must('get_document', { documentId }).lines.map((l) => ({ ...bare(l), id: l.id }));
  w.must('update_document', { documentId, patch: { lines: [withIds[1], withIds[0]] }, idempotencyKey: w.key('u2') });
  assert.deepEqual(stampRow(w, documentId).map((r) => [r.p, r.fp]), [[9000, 9000], [12000, 12000]], 'each stamp stays on its own line');

  // Swap again without ids (the position fallback): a stamp that differs from the stored one at that position is
  // cleared, never moved onto the other line.
  const noIds = w.must('get_document', { documentId }).lines.map(bare);
  w.must('update_document', { documentId, patch: { lines: [noIds[1], noIds[0]] }, idempotencyKey: w.key('u3') });
  assert.deepEqual(stampRow(w, documentId).map((r) => [r.p, r.fp]), [[12000, null], [9000, null]], 'no stamp lands on another line');

});
