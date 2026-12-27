// US-A14 (sales error S1): money that arrives for a cancelled invoice is refused for what it is, on the bank line too, and
// nothing is booked. An invoice that is paid keeps its own reason. Synthetic by construction.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { bookBankLine } from '../../dist/core/banking/index.js';
import { matchIncomingByQrr } from '../../dist/core/banking/qrMatch.js';
import { transitionDocument } from '../../dist/core/sales/index.js';
import { assertClaimInvariantHolds, importLines, issueInvoice, must, refused, rowCounts, world } from './bank-inbox-support.mjs';

afterEach(assertClaimInvariantHolds);

test('a cancelled invoice is named as cancelled, alone and in a split, and books nothing; a paid one as paid', () => {
  const t = world();
  const [cancelled, paid] = [1, 2].map(() => issueInvoice(t.ctx, { contactId: t.customerId, netMinor: 10000, taxCode: 'none' }).id);
  must(transitionDocument(t.ctx, { documentId: cancelled, to: 'cancelled', idempotencyKey: 'cancel' }));
  const { lines } = importLines(t, { statementId: 'S1', entries: ['L1', 'L2', 'L3'].map((ref) => ({ ref, amountMinor: 10000, date: '2026-07-19', cd: 'CRDT' })) });
  must(bookBankLine(t.ctx, { bankTxnId: lines.L1, target: { kind: 'open_item', documentId: paid }, idempotencyKey: 'b1' }));
  const before = rowCounts(t.store, t.workspaceId);
  const book = (documentId, k) => bookBankLine(t.ctx, { bankTxnId: lines.L2, target: { kind: 'open_item', documentId }, idempotencyKey: k });
  assert.equal(refused(book(cancelled, 'b2'), 'document_cancelled').status, 'cancelled');
  refused(book(paid, 'b3'), 'already_paid');
  const split = (documentId, k) => bookBankLine(t.ctx, { bankTxnId: lines.L3, target: { kind: 'open_item', allocations: [{ documentId, amountMinor: 10000 }] }, idempotencyKey: k });
  refused(split(cancelled, 'b4'), 'document_cancelled');
  refused(split(paid, 'b5'), 'already_paid');
  assert.deepEqual(rowCounts(t.store, t.workspaceId), before);

  const reference = (id) => t.store.db.prepare('SELECT qrr_reference AS r FROM document_snapshot WHERE document_id = ?').get(id).r;
  for (const [id, reason] of [[cancelled, 'document_cancelled'], [paid, 'already_paid']]) {
    const { match } = must(matchIncomingByQrr(t.ctx, { reference: reference(id), amountMinor: 10000 }));
    assert.deepEqual([match.confidence, match.reason, match.invoiceId], ['none', reason, id]);
  }
});
