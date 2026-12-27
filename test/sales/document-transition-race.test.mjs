// @ts-nocheck
/**
 * K0 fix-transition-race (configuration benchmark, finding F1): two connections on one SQLite file (the Studio and
 * `till mcp`, D12) moving the same document. Synthetic data only, every name invented.
 *
 * `transitionDocument` judged the move (`assertTransition`, the three cancel guards) on a row it read BEFORE the
 * transaction, then wrote `UPDATE document SET status = ? WHERE workspace_id = ? AND id = ?` with no prior-status
 * predicate. A second connection that moved the document, or issued a credit note against it, in that window was
 * overwritten: a declined quote over an accepted one, an invoice cancelled (its revenue reversed) after a Gutschrift
 * had already reversed it (the double reversal and the unowed VAT refund A13 F1 describes).
 *
 * Now every move is judged again on the row re-read under the write lock, and every writer of `document.status`
 * goes through ONE guarded write (`documentStatusWrite.ts`: `... AND status = ?` on the expected from-status), which
 * refuses `status_changed` with the current status when no row changed. The census in
 * `document-status-writers-census.test.mjs` holds every writer to that helper.
 *
 * The interloper runs the moment A opens its transaction (`atNextTransaction`, the payment-race precedent): that is
 * exactly the window between A's guard read and A's write lock.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { createDocument, transitionDocument, createCreditNote, issueCreditNote } from '../../dist/core/sales/index.js';
import { setup, issueInvoice } from '../payments/support.mjs';
import { tryMoveDocumentStatus, deleteDraftDocument } from '../../dist/core/sales/documentStatusWrite.js';

const on = (store, t, actor) =>
  makeContext(store, { workspaceId: t.workspaceId, actor, clock: t.clock, ids: systemIdGen, ...ledgerPorts({ store, workspaceId: t.workspaceId, ids: systemIdGen }) });
const one = (t, sql, ...args) => t.store.db.prepare(sql).get(t.workspaceId, ...args);
const all = (t, sql, ...args) => t.store.db.prepare(sql).all(t.workspaceId, ...args);

/** Run `interloper` once, the moment `store` opens its next transaction (before the caller's own read in it). */
function atNextTransaction(store, interloper) {
  const orig = store.tx.bind(store);
  let armed = true;
  store.tx = (fn) => {
    if (armed) {
      armed = false;
      interloper();
    }
    return orig(fn);
  };
  return () => {
    store.tx = orig;
  };
}

function twoConnections() {
  const dir = mkdtempSync(join(tmpdir(), 'till-doc-race-'));
  const location = join(dir, 'book.db');
  const t = setup({ location });
  const storeB = new SqliteStore({ location, clock: t.clock });
  return {
    t,
    b: on(storeB, t, 'user_1'),
    close: () => {
      t.store.close();
      storeB.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function sentQuote(t, key) {
  const created = createDocument(t.ctx, {
    type: 'quote',
    contactId: t.customerId,
    lines: [{ description: 'Beratung', unitPriceMinor: 100000, taxCode: 'UST81' }],
    idempotencyKey: `${key}-create`,
  });
  assert.equal(created.ok, true, JSON.stringify(created));
  for (const to of ['issued', 'sent']) {
    const r = transitionDocument(t.ctx, { documentId: created.document.id, to, idempotencyKey: `${key}-${to}` });
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  return created.document.id;
}

function sentInvoice(t, key) {
  const inv = issueInvoice(t.ctx, { contactId: t.customerId, key });
  const sent = transitionDocument(t.ctx, { documentId: inv.id, to: 'sent', idempotencyKey: `${key}-sent` });
  assert.equal(sent.ok, true, JSON.stringify(sent));
  return inv;
}

const statusOf = (t, id) => one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', id).status;
const historyTo = (t, id) => all(t, 'SELECT to_status FROM document_status_history WHERE workspace_id = ? AND document_id = ? ORDER BY at, rowid', id).map((r) => r.to_status);
const stornos = (t, entryId) => one(t, 'SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ? AND reverses_entry_id = ?', entryId).n;

for (const keyed of [false, true]) {
  const how = keyed ? 'under an idempotency key' : 'without a key';
  test(`1. a plain move: B accepts the quote while A declines it (${how}): A is refused status_changed, accepted stands`, () => {
    const w = twoConnections();
    try {
      const { t } = w;
      const quoteId = sentQuote(t, `q1-${keyed}`);
      const restore = atNextTransaction(t.store, () => {
        const b = transitionDocument(w.b, { documentId: quoteId, to: 'accepted' });
        assert.equal(b.ok, true, `writer B: ${JSON.stringify(b)}`);
      });
      let res;
      try {
        res = transitionDocument(t.ctx, { documentId: quoteId, to: 'declined', ...(keyed ? { idempotencyKey: 'q1-a' } : {}) });
      } finally {
        restore();
      }
      assert.equal(res.ok, false, `the decline overwrote the acceptance: ${JSON.stringify(res).slice(0, 300)}`);
      assert.equal(res.error, 'status_changed');
      assert.equal(res.documentId, quoteId);
      assert.equal(res.expected, 'sent');
      assert.equal(res.current, 'accepted');
      assert.equal(statusOf(t, quoteId), 'accepted');
      assert.deepEqual(historyTo(t, quoteId), ['draft', 'issued', 'sent', 'accepted'], 'no declined row in the trail');
      if (keyed) {
        // A refusal is never memoised: the key stays free for a retry on the fresh state.
        const memo = one(t, "SELECT COUNT(*) AS n FROM idempotency WHERE workspace_id = ? AND verb = 'transition_document' AND key = ?", JSON.stringify([quoteId, 'q1-a'])).n;
        assert.equal(memo, 0, 'the refusal is not memoised');
      }
    } finally {
      w.close();
    }
  });
}

test('2. a cancel: B issues a Gutschrift on the invoice while A cancels it: A is refused has_credit_notes, one reversal of the sale', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = sentInvoice(t, 'r2');
    const restore = atNextTransaction(t.store, () => {
      const created = createCreditNote(w.b, { fromInvoiceId: inv.id, idempotencyKey: 'r2-cn' });
      assert.equal(created.ok, true, `writer B create: ${JSON.stringify(created)}`);
      const issued = issueCreditNote(w.b, { creditNoteId: created.document.id, idempotencyKey: 'r2-cn-i' });
      assert.equal(issued.ok, true, `writer B issue: ${JSON.stringify(issued)}`);
    });
    let res;
    try {
      res = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'r2-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, `the invoice was cancelled after its Gutschrift: ${JSON.stringify(res).slice(0, 300)}`);
    assert.equal(res.error, 'has_credit_notes');
    assert.equal(statusOf(t, inv.id), 'sent');
    assert.equal(stornos(t, inv.posted_entry_id ?? inv.postedEntryId), 0, 'the invoice entry is not reversed a second time');
  } finally {
    w.close();
  }
});

test('3. a cancel: B cancels the invoice while A cancels it too: A is refused status_changed, one Storno', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const inv = sentInvoice(t, 'r3');
    const entryId = one(t, 'SELECT posted_entry_id AS e FROM document WHERE workspace_id = ? AND id = ?', inv.id).e;
    const restore = atNextTransaction(t.store, () => {
      const b = transitionDocument(w.b, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'r3-b' });
      assert.equal(b.ok, true, `writer B: ${JSON.stringify(b)}`);
    });
    let res;
    try {
      res = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'r3-a' });
    } finally {
      restore();
    }
    assert.equal(res.ok, false, JSON.stringify(res).slice(0, 300));
    assert.equal(res.error, 'status_changed');
    assert.equal(res.expected, 'sent');
    assert.equal(res.current, 'cancelled');
    assert.equal(stornos(t, entryId), 1, 'exactly one Storno');
    assert.deepEqual(historyTo(t, inv.id), ['draft', 'issued', 'sent', 'cancelled']);
  } finally {
    w.close();
  }
});

test('4. one connection, no race: every legal move answers exactly as before', () => {
  const w = twoConnections();
  try {
    const { t } = w;
    const quoteId = sentQuote(t, 'q4');
    const accepted = transitionDocument(t.ctx, { documentId: quoteId, to: 'accepted', idempotencyKey: 'q4-acc' });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    assert.equal(accepted.document.status, 'accepted');
    // A replay under the same key answers the stored result.
    assert.deepEqual(transitionDocument(t.ctx, { documentId: quoteId, to: 'accepted', idempotencyKey: 'q4-acc' }), accepted);
    // An illegal move is still illegal_transition, not status_changed.
    const illegal = transitionDocument(t.ctx, { documentId: quoteId, to: 'declined' });
    assert.equal(illegal.error, 'illegal_transition');
    const inv = sentInvoice(t, 'r4');
    const cancelled = transitionDocument(t.ctx, { documentId: inv.id, to: 'cancelled', idempotencyKey: 'r4-c' });
    assert.equal(cancelled.ok, true, JSON.stringify(cancelled));
    assert.equal(cancelled.document.status, 'cancelled');
  } finally {
    w.close();
  }
});

test('5. the one guarded write itself: a stale from-status moves nothing and names the current one', () => {
  // The transition re-reads under the write lock first, so the races above never reach this guard; every other
  // writer (a payment's paid or partially_paid, a conversion) goes through it too, so it is held here directly.
  const w = twoConnections();
  try {
    const { t } = w;
    const quoteId = sentQuote(t, 'q5');
    const stale = tryMoveDocumentStatus(t.ctx, { documentId: quoteId, from: 'issued', to: 'declined' });
    assert.deepEqual(stale, { moved: false, current: 'sent' });
    assert.equal(one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', quoteId).status, 'sent');
    assert.throws(() => deleteDraftDocument(t.ctx, quoteId), 'a sent quote is not a draft to delete');
    assert.equal(one(t, 'SELECT COUNT(*) AS n FROM document WHERE workspace_id = ? AND id = ?', quoteId).n, 1);
    assert.deepEqual(tryMoveDocumentStatus(t.ctx, { documentId: quoteId, from: 'sent', to: 'declined' }), { moved: true });
    assert.equal(one(t, 'SELECT status FROM document WHERE workspace_id = ? AND id = ?', quoteId).status, 'declined');
  } finally {
    w.close();
  }
});
