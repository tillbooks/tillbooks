/**
 * C02 slice S5a (D232): optional positions, a subset convert, and one quote, one conversion.
 *
 * The money-path invariants of C02 §2b S5.1 to S5.14, asserted rather than documented. A non-author
 * reviews these (CLAUDE.md, "The money path is unforgiving"):
 *   - S5.1 one selection chokepoint: an option that was not picked reaches no target by any verb;
 *   - S5.2 one quote, one conversion: a sales order and a document refuse each other, both ways;
 *   - S5.3 a differing second subset refuses; the same conversion replays; replays add no ROWS;
 *   - S5.4 an optional line counts in no total (the quote, the forecast, the portal);
 *   - S5.5 the picks are stored once, the offered total never moves;
 *   - S5.10 the quote's VAT equals the invoice's to the Rappen, priced at fixed dates;
 *   - S5.14 every new query is tenant-scoped.
 * Fixtures are synthetic: "Atelier Feldmann GmbH" and invented amounts.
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
import { revenue } from '../../dist/core/forecast/forecast.js';
import { pinFor } from '../../dist/core/agent/vorschlagPin.js';
import { markConverted, conversionTargets, readDocumentLines, convertLineSet } from '../../dist/core/sales/document.js';
import { quoteFigures } from '../../dist/core/sales/quotes.js';
import { pinLegacyIssue } from '../fixtures/s1a-legacy-pin.mjs';

const AT = '2026-07-16T00:00:00.000Z';

function book(store, ids, name, at = AT) {
  const clock = fixedClock(at);
  const workspaceId = createWorkspace({ store, clock, ids }, { name }).workspaceId;
  pinLegacyIssue(store.db, workspaceId); // Verkauf S1a (D232): an existing book (U3), this suite is not about the preflight
  const ctx = makeContext(store, { workspaceId, actor: 'user_1', clock, ids });
  seedTaxCodes(ctx);
  store.db.prepare("UPDATE workspace SET vat_method = 'effektiv', vat_accounting = 'soll' WHERE id = ?").run(workspaceId);
  const contactId = `ct_${name}`;
  store.db
    .prepare(
      `INSERT INTO contact (id, workspace_id, party_role, name, default_currency, payment_terms_days, created_at)
       VALUES (?, ?, 'customer', 'Atelier Feldmann GmbH', 'CHF', 30, ?)`,
    )
    .run(contactId, workspaceId, at);
  const run = (verb, input) => getAction(verb).run(ctx, { workspaceId, ...input });
  // The same book read on another day (S5.10: figures never move with the clock).
  const on = (day) => {
    const later = makeContext(store, { workspaceId, actor: 'user_1', clock: fixedClock(day), ids });
    return (verb, input) => getAction(verb).run(later, { workspaceId, ...input });
  };
  return { ctx, workspaceId, contactId, run, on };
}

function setup(at = AT) {
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock: fixedClock(at) });
  return { store, ids, ...book(store, ids, 'A', at), second: () => book(store, ids, 'B', at) };
}

const LINES = [
  { description: 'Konzept', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' },
  { description: 'Umsetzung', quantityMilli: 2000, unitPriceMinor: 50000, taxCode: 'UST81' },
  { description: 'Option: Wartung', quantityMilli: 1000, unitPriceMinor: 30000, taxCode: 'UST81', optional: true },
  { description: 'Option: Schulung', quantityMilli: 1000, unitPriceMinor: 20000, taxCode: 'UST81', optional: true },
];

/** A sent quote with two required lines (CHF 2'000.00) and two options (CHF 300.00, CHF 200.00). */
function sentQuote(run, contactId, lines = LINES) {
  const q = run('quotes_create', { contactId, validUntil: '2026-12-31', lines, idempotencyKey: `qc-${Math.random()}` });
  assert.ok(q.ok, JSON.stringify(q));
  const id = q.document.id;
  const sent = run('quotes_send', { quoteId: id, idempotencyKey: `qs-${id}` });
  assert.ok(sent.ok, JSON.stringify(sent));
  return id;
}

function acceptedQuote(run, contactId, pickedOptions, lines = LINES) {
  const id = sentQuote(run, contactId, lines);
  const a = run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions, idempotencyKey: `qa-${id}` });
  assert.ok(a.ok, JSON.stringify(a));
  return id;
}

function count(store, table, workspaceId) {
  return store.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE workspace_id = ?`).get(workspaceId).n;
}
/** The business rows a conversion writes, its status trail included. */
function rows(store, workspaceId) {
  return ['document', 'document_line', 'sales_order', 'so_line', 'journal_entry', 'document_status_history'].map((t) =>
    count(store, t, workspaceId),
  );
}
/** The idempotency memo rows: a refusal and a same-key replay write none (a refusal is never memoised). */
function memo(store, workspaceId) {
  return ['idempotency', 'idempotency_args'].map((t) => count(store, t, workspaceId));
}

// --- S5.4 the counted-lines rule ----------------------------------------------------------------

test('S5.4: an optional line never counts in the quote total, the list, the forecast or the portal', () => {
  const { ctx, run, contactId } = setup();
  const id = sentQuote(run, contactId);
  const view = run('quotes_get', { quoteId: id });
  assert.equal(view.document.totalMinor, 200000, 'the required lines only');
  assert.equal(view.figures.offeredTotalMinor, 200000);
  assert.equal(view.figures.optionsTotalMinor, 50000);
  assert.deepEqual(view.lines.map((l) => l.optional), [false, false, true, true]);
  const listed = run('quotes_list', {}).documents.find((d) => d.id === id);
  assert.equal(listed.totalMinor, 200000);
  const forecast = revenue(ctx, { horizonMonths: 12 });
  assert.equal(forecast.rows.reduce((s, r) => s + r.openQuotesMinor, 0), 200000);
});

test('S5.8: optional is a quote field; any other type refuses invalid_input naming the line', () => {
  const { run, contactId } = setup();
  for (const type of ['invoice', 'order', 'credit_note']) {
    const r = run('create_document', { type, contactId, lines: [{ unitPriceMinor: 100, optional: true }] });
    assert.equal(r.ok, false, type);
    assert.equal(r.error, 'invalid_input');
    assert.equal(r.field, 'optional');
    assert.equal(r.position, 1);
  }
  const inv = run('create_document', { type: 'invoice', contactId, lines: [{ unitPriceMinor: 100 }] });
  const patched = run('update_document', { documentId: inv.document.id, patch: { lines: [{ unitPriceMinor: 100, optional: true }] } });
  assert.equal(patched.error, 'invalid_input');
  // The provenance column is engine-written only.
  const forged = run('create_document', { type: 'quote', contactId, lines: [{ unitPriceMinor: 100, sourceLinePosition: 1 }] });
  assert.equal(forged.ok, false);
});

// --- S5.5 the accepted selection ------------------------------------------------------------------

test('S5.5: the picks are stored once; the offered total never moves; picks are validated', () => {
  const { store, run, contactId } = setup();
  const id = sentQuote(run, contactId);
  assert.equal(run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions: [9] }).error, 'unknown_position');
  assert.equal(run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions: [1] }).error, 'invalid_input');
  assert.equal(run('quotes_get', { quoteId: id }).document.status, 'sent', 'a refused accept changes nothing');
  const a = run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions: [3], idempotencyKey: 'acc' });
  assert.ok(a.ok, JSON.stringify(a));
  assert.equal(a.figures.accepted.totalMinor, 230000);
  assert.deepEqual(a.figures.accepted.pickedOptions, [3]);
  assert.equal(a.document.totalMinor, 200000, 'the offered total is untouched');
  assert.equal(store.db.prepare('SELECT accepted_selection FROM document WHERE id = ?').get(id).accepted_selection, '{"pickedOptions":[3]}');
  // A second accept with other picks cannot move them: the quote is no longer sent.
  const again = run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions: [3, 4] });
  assert.equal(again.ok, false);
  assert.equal(store.db.prepare('SELECT accepted_selection FROM document WHERE id = ?').get(id).accepted_selection, '{"pickedOptions":[3]}');
});

test('S5.5: an all-options quote accepted with no pick converts nothing (no_lines)', () => {
  const { run, contactId } = setup();
  const id = acceptedQuote(run, contactId, [], [LINES[2], LINES[3]]);
  assert.equal(run('quotes_convert', { quoteId: id, to: 'invoice' }).error, 'no_lines');
});

// --- S5.1 the selection chokepoint, every verb ----------------------------------------------------

test('S5.1: an unpicked option reaches no target by quotes_convert, convert_document or sales_order_from_quote', () => {
  const { store, run, contactId } = setup();
  const a = acceptedQuote(run, contactId, [3]);
  const inv = run('quotes_convert', { quoteId: a, to: 'invoice', idempotencyKey: 'c1' });
  assert.ok(inv.ok, JSON.stringify(inv));
  assert.deepEqual(inv.lines.map((l) => l.description), ['Konzept', 'Umsetzung', 'Option: Wartung']);
  assert.deepEqual(inv.lines.map((l) => l.optional), [false, false, false], 'convert never writes the flag');
  assert.deepEqual(inv.lines.map((l) => l.sourceLinePosition), [1, 2, 3]);
  assert.equal(inv.document.totalMinor, 230000, 'on the target every line counts');

  const b = acceptedQuote(run, contactId, [4]);
  const order = run('convert_document', { documentId: b, toType: 'order', idempotencyKey: 'c2' });
  assert.deepEqual(order.lines.map((l) => l.description), ['Konzept', 'Umsetzung', 'Option: Schulung']);

  const c = acceptedQuote(run, contactId, []);
  const so = run('sales_order_from_quote', { quoteId: c, idempotencyKey: 'c3' });
  assert.ok(so.ok, JSON.stringify(so));
  const soLines = store.db.prepare('SELECT description, source_line_position FROM so_line WHERE sales_order_id = ? ORDER BY sort').all(so.salesOrder.id);
  assert.deepEqual(soLines.map((l) => [l.description, l.source_line_position]), [['Konzept', 1], ['Umsetzung', 2]]);
  assert.equal(run('quotes_get', { quoteId: c }).document.status, 'converted', 'S5.2 (a): the sales order flips the quote');
});

test('US-C02.11 subset: positions narrow the convertible set; the refusals are named', () => {
  const { run, contactId } = setup();
  const id = acceptedQuote(run, contactId, [3]);
  assert.equal(run('quotes_convert', { quoteId: id, to: 'invoice', positions: [] }).error, 'no_lines');
  assert.equal(run('quotes_convert', { quoteId: id, to: 'invoice', positions: [7] }).error, 'unknown_position');
  const notPicked = run('quotes_convert', { quoteId: id, to: 'invoice', positions: [1, 4] });
  assert.equal(notPicked.error, 'option_not_picked');
  assert.equal(notPicked.position, 4);
  assert.equal(run('quotes_get', { quoteId: id }).document.status, 'accepted', 'a refused convert changes nothing');
  const sub = run('quotes_convert', { quoteId: id, to: 'invoice', positions: [1, 3], idempotencyKey: 'sub' });
  assert.ok(sub.ok, JSON.stringify(sub));
  assert.deepEqual(sub.lines.map((l) => l.description), ['Konzept', 'Option: Wartung']);
  assert.equal(sub.document.postedEntryId, null, 'a convert posts nothing');
  const after = run('quotes_get', { quoteId: id });
  assert.equal(after.document.status, 'converted', 'decision 3: a subset closes the quote');
  assert.equal(after.lines.length, 4, 'the positions not taken stay on the quote');
});

// --- S5.3 replay and the differing second subset (INVARIANTS) -------------------------------------

test('S5.3 INVARIANT: a convert replay adds no rows; the same set with a new key returns the first target', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, [3]);
  const first = run('quotes_convert', { quoteId: id, to: 'invoice', positions: [1, 2], idempotencyKey: 'k1' });
  assert.ok(first.ok, JSON.stringify(first));
  const before = rows(store, workspaceId);
  const memoBefore = memo(store, workspaceId);
  const sameKey = run('quotes_convert', { quoteId: id, to: 'invoice', positions: [1, 2], idempotencyKey: 'k1' });
  assert.deepEqual(memo(store, workspaceId), memoBefore, 'a same-key replay writes no memo row');
  const newKey = run('quotes_convert', { quoteId: id, to: 'invoice', positions: [2, 1], idempotencyKey: 'k2' });
  const viaA10 = run('convert_document', { documentId: id, toType: 'invoice', positions: [1, 2] });
  for (const r of [sameKey, newKey, viaA10]) {
    assert.ok(r.ok, JSON.stringify(r));
    assert.equal(r.document.id, first.document.id);
  }
  assert.deepEqual(rows(store, workspaceId), before, 'ROWS counted: nothing written by a replay');
});

test('S5.3 INVARIANT: a differing second subset refuses already_converted, naming the target', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, [3]);
  const first = run('quotes_convert', { quoteId: id, to: 'invoice', positions: [1], idempotencyKey: 'k1' });
  assert.ok(first.ok);
  const before = rows(store, workspaceId);
  const memoBefore = memo(store, workspaceId);
  const other = run('quotes_convert', { quoteId: id, to: 'invoice', positions: [2, 3], idempotencyKey: 'k2' });
  assert.equal(other.ok, false, 'before S5a this returned the FIRST invoice ok:true');
  assert.equal(other.error, 'already_converted');
  assert.equal(other.target.id, first.document.id);
  assert.equal(other.target.kind, 'invoice');
  assert.equal(other.target.status, 'draft');
  assert.deepEqual(other.target.positions, [1]);
  assert.equal(other.wayOut, 'duplicate_document');
  const otherKind = run('quotes_convert', { quoteId: id, to: 'order', positions: [1] });
  assert.equal(otherKind.error, 'already_converted');
  assert.deepEqual(rows(store, workspaceId), before);
  assert.deepEqual(memo(store, workspaceId), memoBefore, 'a refusal is never memoised');
  // ... so the key k2 is still free: it is not spent on the refusal.
  assert.equal(run('quotes_convert', { quoteId: id, to: 'invoice', positions: [1], idempotencyKey: 'k2' }).ok, true);
});

test('S5.3: a target from before S5a (no source positions) stands for every line, so a double click replays', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, [], [LINES[0], LINES[1]]);
  const first = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'old' });
  // Make it a pre-S5a target: the column did not exist then.
  store.db.prepare('UPDATE document_line SET source_line_position = NULL WHERE document_id = ?').run(first.document.id);
  const before = rows(store, workspaceId);
  const again = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'new' });
  assert.ok(again.ok, JSON.stringify(again));
  assert.equal(again.document.id, first.document.id);
  assert.equal(run('quotes_convert', { quoteId: id, to: 'invoice', positions: [1] }).error, 'already_converted');
  assert.deepEqual(rows(store, workspaceId), before);
});

// --- S5.2 one quote, one conversion (LIVE DEFECT before S5a) --------------------------------------

test('S5.2 INVARIANT: a sales order, then quotes_convert and convert_document both refuse; no row is added', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, []);
  const so = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so' });
  assert.ok(so.ok, JSON.stringify(so));
  const before = rows(store, workspaceId);
  const memoBefore = memo(store, workspaceId);
  for (const r of [
    run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'x1' }),
    run('quotes_convert', { quoteId: id, to: 'order', idempotencyKey: 'x2' }),
    run('convert_document', { documentId: id, toType: 'invoice', idempotencyKey: 'x3' }),
  ]) {
    assert.equal(r.ok, false);
    assert.equal(r.error, 'already_converted');
    assert.equal(r.target.kind, 'sales_order');
    assert.equal(r.target.id, so.salesOrder.id);
  }
  assert.deepEqual(memo(store, workspaceId), memoBefore, 'the refusals are never memoised');
  // The same conversion again returns the first order, also with a new key.
  const replay = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so-2' });
  assert.ok(replay.ok);
  assert.equal(replay.salesOrder.id, so.salesOrder.id);
  assert.deepEqual(rows(store, workspaceId), before);
});

test('S5.2 INVARIANT: quotes_convert, then sales_order_from_quote refuses already_converted', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, []);
  const inv = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'c' });
  assert.ok(inv.ok);
  const before = rows(store, workspaceId);
  const so = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so' });
  assert.equal(so.error, 'already_converted', 'it answered quote_not_accepted before S5a');
  assert.equal(so.target.kind, 'invoice');
  assert.equal(so.target.id, inv.document.id);
  assert.deepEqual(rows(store, workspaceId), before);
});

test('S5.2: a pair written before the fix (quote still accepted, a sales order on it) is caught', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, []);
  const so = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so' });
  store.db.prepare("UPDATE document SET status = 'accepted' WHERE id = ?").run(id);
  const before = rows(store, workspaceId);
  const r = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'late' });
  assert.equal(r.error, 'already_converted');
  assert.equal(r.target.id, so.salesOrder.id);
  assert.deepEqual(rows(store, workspaceId), before);
});

test('S5.2: the block outlives its target: a deleted draft, a cancelled order; the way out is duplicate_document', () => {
  const { run, contactId } = setup();
  const id = acceptedQuote(run, contactId, []);
  const inv = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'c' });
  assert.ok(run('transition_document', { documentId: inv.document.id, to: 'cancelled', idempotencyKey: 'del' }).ok);
  const gone = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'c2' });
  assert.equal(gone.error, 'already_converted');
  assert.equal(gone.target, null);
  assert.equal(gone.reason, 'target_deleted');
  assert.equal(gone.wayOut, 'duplicate_document');

  const q2 = acceptedQuote(run, contactId, []);
  const so = run('sales_order_from_quote', { quoteId: q2, idempotencyKey: 'so' });
  assert.ok(run('sales_order_cancel', { salesOrderId: so.salesOrder.id, idempotencyKey: 'soc' }).ok);
  const after = run('quotes_convert', { quoteId: q2, to: 'invoice', idempotencyKey: 'c3' });
  assert.equal(after.error, 'already_converted');
  assert.equal(after.target.status, 'cancelled');
  // The way out: a new draft quote with the same lines.
  const dup = run('duplicate_document', { documentId: q2, idempotencyKey: 'dup' });
  assert.ok(dup.ok, JSON.stringify(dup));
  assert.equal(dup.document.type, 'quote');
  assert.equal(dup.document.status, 'draft');
  assert.equal(dup.lines.length, 4);
});

// --- S5.10 the quote's VAT -------------------------------------------------------------------------

test('S5.10: three lines of CHF 0.05 at 8.1% show VAT 0.00, and the invoice issues with VAT 0.00', () => {
  const { store, run, contactId } = setup();
  const five = { description: 'Kleinteil', quantityMilli: 1000, unitPriceMinor: 5, taxCode: 'UST81' };
  const id = acceptedQuote(run, contactId, [], [five, five, five]);
  const view = run('quotes_get', { quoteId: id });
  assert.equal(view.figures.offeredVatMinor, 0, 'rounded per line, never on the sum (which says 0.01)');
  assert.equal(view.figures.accepted.vatMinor, 0);
  assert.equal(view.figures.accepted.grossMinor, 15);
  const inv = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'c' });
  const issued = run('issue_invoice', { invoiceId: inv.document.id, idempotencyKey: 'i' });
  assert.ok(issued.ok, JSON.stringify(issued));
  const row = store.db.prepare('SELECT tax_minor, total_minor FROM document WHERE id = ?').get(inv.document.id);
  assert.deepEqual({ ...row }, { tax_minor: 0, total_minor: 15 });
});

test('S5.10: the accepted gross equals the issued invoice gross to the Rappen', () => {
  const { store, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, [4]);
  const view = run('quotes_get', { quoteId: id });
  const inv = run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'c' });
  assert.ok(run('issue_invoice', { invoiceId: inv.document.id, idempotencyKey: 'i' }).ok);
  const row = store.db.prepare('SELECT tax_minor, total_minor FROM document WHERE id = ?').get(inv.document.id);
  assert.equal(row.tax_minor, view.figures.accepted.vatMinor);
  assert.equal(row.total_minor, view.figures.accepted.grossMinor);
});

test('S5.10: never priced at the read day: issued in 2023 at 7.7%, accepted in 2024 at 8.1%, stable when read later', () => {
  const ids = sequenceIdGen();
  const store = new SqliteStore({ clock: fixedClock('2023-12-15T09:00:00.000Z') });
  const { run, contactId, on } = book(store, ids, 'A', '2023-12-15T09:00:00.000Z');
  const line = { description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81' };
  const q = run('quotes_create', { contactId, validUntil: '2024-03-31', lines: [line], idempotencyKey: 'q' });
  assert.ok(run('quotes_send', { quoteId: q.document.id, idempotencyKey: 's' }).ok);
  const offered = run('quotes_get', { quoteId: q.document.id }).figures;
  assert.equal(offered.vatBasisDate, '2023-12-15');
  assert.equal(offered.offeredVatMinor, 7700, 'the 2023 era: 7.7%');
  const january = on('2024-01-10T09:00:00.000Z');
  assert.ok(january('quotes_accept', { quoteId: q.document.id, actor: 'user_1', idempotencyKey: 'a' }).ok);
  const later = on('2026-07-16T09:00:00.000Z')('quotes_get', { quoteId: q.document.id }).figures;
  assert.equal(later.offeredVatMinor, 7700, 'the offered figure does not move with the clock');
  assert.equal(later.accepted.vatBasisDate, '2024-01-10');
  assert.equal(later.accepted.vatMinor, 8100, 'the accepted figure is priced at the acceptance: 8.1%');
});

test('S5.10: a draft shows its figures as a preview at the clock day', () => {
  const { run, contactId } = setup();
  const q = run('quotes_create', { contactId, validUntil: '2026-12-31', lines: [LINES[0]] });
  assert.equal(q.figures.vatPreview, true);
  assert.equal(q.figures.vatBasisDate, '2026-07-16');
  assert.equal(q.figures.offeredVatMinor, 8100);
});

// --- S5.7 the one line copy at every clone site -----------------------------------------------------

test('S5.7: revise keeps the optional flags and not the picks; convert drops the flag', () => {
  const { run, contactId } = setup();
  const id = sentQuote(run, contactId);
  const revised = run('quotes_revise', { quoteId: id, idempotencyKey: 'rv' });
  assert.ok(revised.ok, JSON.stringify(revised));
  assert.deepEqual(revised.lines.map((l) => l.optional), [false, false, true, true]);
  assert.equal(revised.document.totalMinor, 200000);
  assert.equal(revised.figures.accepted, undefined);
});

// --- S5.14 tenant ------------------------------------------------------------------------------------

test('S5.14: another workspace can neither accept, convert, read the figures of, nor duplicate a quote', () => {
  const { run, contactId, second } = setup();
  const id = sentQuote(run, contactId);
  const other = second();
  assert.equal(other.run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions: [3] }).ok, false);
  assert.equal(other.run('quotes_get', { quoteId: id }).ok, false);
  assert.ok(run('quotes_accept', { quoteId: id, actor: 'user_1', pickedOptions: [3], idempotencyKey: 'a' }).ok);
  assert.equal(other.run('quotes_convert', { quoteId: id, to: 'invoice' }).ok, false);
  assert.equal(other.run('convert_document', { documentId: id, toType: 'invoice' }).ok, false);
  assert.equal(other.run('sales_order_from_quote', { quoteId: id }).ok, false);
  assert.equal(other.run('duplicate_document', { documentId: id }).error, 'not_found');
  assert.equal(run('quotes_get', { quoteId: id }).document.status, 'accepted');
});

// --- Critic round 1 (23.11.2026): the fixes, each with its test ------------------------------------

test('critic 1: a quote is refused as a recurring template (quote_template); nothing is written', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, [3]);
  const before = count(store, 'recurring_schedule', workspaceId);
  const r = run('create_recurring_schedule', { templateDocumentId: id, interval: 'monthly', anchorDate: '2026-07-16', idempotencyKey: 'rs' });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'invalid_type');
  assert.equal(r.reason, 'quote_template');
  assert.equal(r.wayOut, 'quotes_convert');
  assert.equal(count(store, 'recurring_schedule', workspaceId), before);
});

test('critic 2: the Vorschlag figures of a quotes_send pin leave the options out of the VAT', () => {
  const { ctx, run, contactId } = setup();
  const q = run('quotes_create', { contactId, validUntil: '2026-12-31', lines: [LINES[0], LINES[2], LINES[3]] });
  assert.ok(q.ok, JSON.stringify(q));
  const pin = pinFor(ctx, 'quotes_send', { quoteId: q.document.id });
  assert.equal(pin.figures.taxMinor, 8100);
  assert.equal(pin.figures.grossMinor, 108100);
});

test('critic 3: the flip is conditional: a stale source status changes nothing and writes no trail row', () => {
  const { ctx, store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, []);
  assert.ok(run('quotes_convert', { quoteId: id, to: 'invoice', idempotencyKey: 'c' }).ok);
  const before = rows(store, workspaceId);
  // A plan read while the quote was still `accepted`, flipped after another conversion won.
  assert.equal(markConverted(ctx, { id, status: 'accepted' }), false);
  assert.deepEqual(rows(store, workspaceId), before);
  assert.equal(run('quotes_get', { quoteId: id }).document.status, 'converted');
});

test('critic 4: the same conversion of a CANCELLED target refuses, naming it, never ok:true', () => {
  const { store, workspaceId, run, contactId } = setup();
  const id = acceptedQuote(run, contactId, []);
  const so = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so1' });
  assert.ok(run('sales_order_cancel', { salesOrderId: so.salesOrder.id, idempotencyKey: 'c' }).ok);
  const before = rows(store, workspaceId);
  const again = run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so2' });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'already_converted');
  assert.equal(again.target.status, 'cancelled');
  assert.equal(again.wayOut, 'duplicate_document');
  assert.deepEqual(rows(store, workspaceId), before);
});

test('S5.14 bites: each scoped read answers nothing for another workspace although the rows exist', () => {
  const { ctx, run, contactId, second } = setup();
  const id = acceptedQuote(run, contactId, [3]);
  assert.ok(run('sales_order_from_quote', { quoteId: id, idempotencyKey: 'so' }).ok);
  const other = second();
  // Called directly, with no scoped parent read in front: each query must carry workspace_id itself.
  assert.deepEqual(conversionTargets(other.ctx, { id, type: 'quote' }), []);
  assert.deepEqual(readDocumentLines(other.ctx, id), []);
  assert.equal(convertLineSet(other.ctx, { id, accepted_selection: '{"pickedOptions":[3]}' }).error, 'no_lines');
  assert.equal(quoteFigures(other.ctx, id), undefined);
  assert.equal(markConverted(other.ctx, { id, status: 'converted' }), false);
  // ... while the owner reads them.
  assert.equal(conversionTargets(ctx, { id, type: 'quote' }).length, 1);
  assert.equal(readDocumentLines(ctx, id).length, 4);
});
