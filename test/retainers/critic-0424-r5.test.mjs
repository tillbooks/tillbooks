// @ts-nocheck
/**
 * Critic 0424 round 5 (25.11.2026), probe P2: one issued credit note of ANY amount unlocked `duplicate_document` of a
 * Mandat invoice, so a CHF 10 partial credit of a CHF 2'500 invoice let the copy bill the full fee a second time.
 * Only issued credit notes that sum to the invoice's net unlock the copy; otherwise mandate_invoice_locked names the
 * uncredited remainder. Synthetic data only (Atelier Feldmann GmbH).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { w0World, mandat, invoiceCount } from './w0-support.mjs';

const j = (x) => JSON.stringify(x).slice(0, 400);

test('P2: a partial credit note does not unlock the copy of a Mandat invoice; the full credit does', () => {
  const w = w0World({ tag: 'r5p2', at: '2026-07-02T09:00:00.000Z' });
  const id = mandat(w);
  const g = w.call('retainer_generate_invoice', { retainerId: id, periodKey: '2026-06', idempotencyKey: 'r5-g' });
  assert.equal(g.ok, true, j(g));
  const net = w.store.db.prepare('SELECT SUM(line_total_minor) AS n FROM document_line WHERE workspace_id = ? AND document_id = ?').get(w.workspaceId, g.invoiceId).n;
  assert.ok(net > 1000, j({ net }));
  assert.equal(w.call('issue_invoice', { invoiceId: g.invoiceId, idempotencyKey: 'r5-i' }).ok, true);

  const part = w.call('create_credit_note', { fromInvoiceId: g.invoiceId, mode: 'partial', amountMinor: 1000, reason: 'Rabatt', idempotencyKey: 'r5-cn1' });
  assert.equal(part.ok, true, j(part));
  assert.equal(w.call('issue_credit_note', { creditNoteId: part.document.id, idempotencyKey: 'r5-icn1' }).ok, true);

  const before = invoiceCount(w);
  const d1 = w.call('duplicate_document', { documentId: g.invoiceId, idempotencyKey: 'r5-d1' });
  assert.equal(d1.ok, false, `a CHF 10 credit must not unlock the copy: ${j(d1)}`);
  assert.equal(d1.error, 'mandate_invoice_locked');
  assert.equal(d1.uncreditedMinor, net - 1000, j(d1));
  assert.equal(invoiceCount(w), before, 'nothing written');

  // The rest as a second partial credit (a 'full' credit after a partial one refuses over_credit).
  const rest = w.call('create_credit_note', { fromInvoiceId: g.invoiceId, mode: 'partial', amountMinor: net - 1000, reason: 'Rest', idempotencyKey: 'r5-cn2' });
  assert.equal(rest.ok, true, j(rest));
  assert.equal(w.call('issue_credit_note', { creditNoteId: rest.document.id, idempotencyKey: 'r5-icn2' }).ok, true);
  const d2 = w.call('duplicate_document', { documentId: g.invoiceId, idempotencyKey: 'r5-d2' });
  assert.equal(d2.ok, true, j(d2));
});
