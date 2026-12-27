// @ts-nocheck
/**
 * «Rückgängig» on a processor payout (picks u3 and u4, 23.12.2026), for a NON-AUTHOR critic.
 *
 * A payout booked with its parts marks its fees as handled, and the marks end with its reversal. Three critics found
 * ways to book it again without them (equal lines of an earlier call, the reversal of the reversal), and the fee was then
 * booked twice. So there is no «book again»: the open line is booked anew by the act that knows the parts.
 *
 * SYNTHETIC BY CONSTRUCTION: Kurswerk, Zahlfix, every id, day and amount is invented for this file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { listBankInbox } from '../../dist/core/banking/index.js';
import { importSettlement } from '../../dist/core/settlement/index.js';
import { settlementWorld, setTemplate, SYSTEM, PROCESSOR, must } from './support.mjs';
import { importLines } from '../banking/bank-inbox-support.mjs';

const ev = (id, kind, amount) => ({ id, kind, day: '2026-10-02', date: '2026-10-02T09:00:00.000Z', currency: 'CHF', amount, net: amount, vat: null, refs: { payoutId: 'zf_po_77' } });
const feed = () => ({
  schema: 'till-settlement/v1',
  source: { system: SYSTEM, processor: PROCESSOR },
  currency: 'CHF',
  events: [ev('zf_res_77', 'reserve', '32.43'), ev('zf_sf_77', 'service_fee', '-2.05'), ev('zf_po_77', 'bank_payout', '-30.38')],
});

function payoutWorld(mode = 'breakdown') {
  const t = settlementWorld({ payoutBooking: mode });
  setTemplate(t);
  must(importSettlement(t.ctx, { settlement: feed(), idempotencyKey: 'pu-import' }), 'import');
  let n = 0;
  const as = (actor) => (name, input) => handleRest(name, { workspaceId: t.workspaceId, ...input }, { store: t.store, clock: t.clock, ids: t.ids, actor, embedder: true }).body;
  const w = { t, studio: as('studio'), agent: as('agent'), key: () => `pu-${(n += 1)}` };
  must(w.studio('set_agent_dial', { capability: 'post', level: 'auto', idempotencyKey: w.key() }), 'dial');
  w.line = importLines(t, {
    statementId: 'ZF-2026-77',
    from: '2026-10-01',
    to: '2026-10-31',
    entries: [{ ref: 'PO77', amountMinor: 3038, cd: 'CRDT', name: 'Zahlfix Payments', ustrd: 'Auszahlung zf_po_77', date: '2026-10-03' }],
  }).lines.PO77;
  w.target = () => must(listBankInbox(t.ctx, { status: 'all' }), 'inbox').lines.find((l) => l.bankTxnId === w.line).proposal.target;
  w.book = (who, target) => must(who('book_bank_line', { bankTxnId: w.line, target, text: 'Zahlfix Oktober', idempotencyKey: w.key() }), 'book');
  return w;
}
const all = (w, sql) => w.t.store.db.prepare(sql).all(w.t.workspaceId);
const balances = (w) =>
  all(w, `SELECT a.number, SUM(l.base_debit_minor) - SUM(l.base_credit_minor) AS b FROM journal_line l
            JOIN journal_entry e ON e.id = l.entry_id JOIN account a ON a.id = l.account_id
           WHERE e.workspace_id = ? AND e.status = 'posted' GROUP BY a.number HAVING b <> 0 ORDER BY a.number`).map((r) => [r.number, r.b]);
/** The payout's parts that count as handled: a mark is in force while the entry it names stands. */
const marks = (w) =>
  all(w, `SELECT o.event_id FROM settlement_event_override o WHERE o.workspace_id = ?
            AND NOT EXISTS (SELECT 1 FROM journal_entry r WHERE r.reverses_entry_id = o.entry_id) ORDER BY o.event_id`).map((r) => r.event_id);

test('[INVARIANT] a payout goes back with its parts, and booked anew from the open line it stands once', () => {
  for (const mode of ['breakdown', 'members_via_clearing']) {
    const w = payoutWorld(mode);
    const first = w.book(w.agent, w.target());
    const [stood, marked] = [balances(w), marks(w)];
    assert.ok(marked.length > 0, mode);
    must(w.studio('undo_bookings', { entryIds: [first.entryId] }), mode);
    assert.deepEqual([balances(w), marks(w)], [[], []], mode);
    assert.equal(must(w.studio('undo_bookings', { entryIds: [first.entryId] }), mode).items[0].result.alreadyUndone, true);
    w.book(w.studio, w.target());
    assert.deepEqual([balances(w), marks(w)], [stood, marked], mode);
  }
});

test('no verb books again what was taken back: the journal alone does not bring a payout back', () => {
  const w = payoutWorld();
  assert.equal(w.studio('rebook_bookings', { entryIds: ['x'] }).error, 'unknown_action');
});
