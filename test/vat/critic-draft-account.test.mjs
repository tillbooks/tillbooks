/**
 * Independent critic, round 1, on the repair of VAT benchmark error V7 (commit 896e271a4, story US-A11.38):
 * `src/core/sales/draftAccount.ts`, called by `buildInvoicePosting`.
 *
 * The tests named DEFECT are red on purpose: each states the figure worked out by hand and what the engine answers
 * instead. The tests named CONFIRMED are green and pin what the critic checked by running.
 *
 * Invented data only: Velowerk Sihl (Saldosteuersatz, Reparatur 5,3 % on 3400 and 3600, Handel 2,1 % on 3200) does
 * not exist. The sale of every case is 3'000.00 net at 8,1 %, so 3'243.00 gross:
 *   as Reparatur: 3'243.00 x 5,3 % = 171.879, owed 171.88
 *   as Handel:    3'243.00 x 2,1 % =  68.103, owed  68.10
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { velowerk, H1 } from './velowerk-world.mjs';

const saldo = () => velowerk({}, { reparatur: ['3600'] });
const KEY = 'invoices.draft_account_change';

const tools = (w) => {
  const row = (id) => w.store.db.prepare('SELECT status, number, posted_entry_id AS e FROM document WHERE id = ?').get(id);
  /** The revenue lines of the booked entry as «number amount code». */
  const booked = (id) => w.journal(row(id).e).filter((l) => l.startsWith('3'));
  const entries = () => w.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n;
  const audits = () => w.store.db.prepare("SELECT action, actor FROM audit_log WHERE workspace_id = ? AND action LIKE 'draft account%'").all(w.workspaceId);
  const move = (from, to) => w.do('update_item', { itemId: w.item(from), patch: { revenueAccountId: to === null ? null : w.acc(to) } });
  /** A draft of 3'000.00 for the item on 3400, then the item is moved to `to`. */
  const moved = (to = '3200') => {
    const id = w.draft([['3400', 300_000]]);
    move('3400', to);
    return id;
  };
  return { row, booked, entries, audits, move, moved };
};

// --- DEFECTS ------------------------------------------------------------------------------------------

test('DEFECT 1 (high): the item loses its revenue account after the draft, the sale falls to the default account 3200 (Handel) without a word', () => {
  const w = saldo();
  const t = tools(w);
  // The draft is written for an item on 3400 (Reparatur). Then the item's account is emptied: the issue books the
  // company's default revenue account, 3200, which is Handel. That is the move of V7 by another road.
  const id = t.moved(null);
  const r = w.try('issue_invoice', { invoiceId: id });
  // By hand: the draft meant Reparatur, 3'243.00 x 5,3 % = 171.88. Nothing may be booked as Handel (68.10) unasked.
  assert.equal(r.ok, false, `issued without a question, booked ${JSON.stringify(t.booked(id))}, owed ${w.payable(H1)} Rappen where the draft meant 17188`);
  assert.equal(r.error, 'draft_account_changed');
  assert.equal(t.row(id).status, 'draft');
});

test('DEFECT 1b (high): an item without an account (default 3200, Handel) gets 3400 after the draft: booked as Reparatur without a word', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.do('create_item', { name: 'Schlauch ohne Konto', defaultUnitPriceMinor: 100000, defaultTaxCode: 'UST81' }).item.id;
  const id = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [{ description: 'Schlauch', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', itemId: item }] }).document.id;
  w.do('update_item', { itemId: item, patch: { revenueAccountId: w.acc('3400') } });
  const r = w.try('issue_invoice', { invoiceId: id });
  // By hand: written while the item booked on the default 3200 (Handel): 3'243.00 x 2,1 % = 68.10. Issued today: 171.88.
  assert.equal(r.ok, false, `issued without a question, booked ${JSON.stringify(t.booked(id))}, owed ${w.payable(H1)} Rappen where the draft meant 6810`);
  assert.equal(r.error, 'draft_account_changed');
});

test('DEFECT 2 (high): transition_document takes any draftAccount: a made-up value passes the question, books the item account and is written to the audit log', () => {
  const w = saldo();
  const t = tools(w);
  const id = t.moved();
  const before = t.entries();
  // US-A11.38 says transition_document «passes no draftAccount». It passes whatever is sent, unchecked: 'maybe' is
  // neither keep nor ask, so the plan falls through to the item's account, the very booking the question exists for.
  const r = w.try('transition_document', { documentId: id, to: 'issued', draftAccount: 'maybe' });
  assert.equal(r.ok, false, `issued on ${JSON.stringify(t.row(id).e === null ? null : t.booked(id))} with the audit line ${JSON.stringify(t.audits())}`);
  assert.equal(t.entries(), before, 'nothing is booked');
  assert.equal(t.row(id).number, null, 'no number is used');
  assert.deepEqual(t.audits(), [], 'no choice that nobody made is audited');
});

test('DEFECT 3 (medium): setting keep, a line put on an old draft after the item moved is booked on an account that line never had', () => {
  const w = saldo();
  const t = tools(w);
  w.do('settings_set', { key: KEY, value: 'keep' });
  const id = w.draft([[null, 50_000]]);
  const item = w.item('3400');
  t.move('3400', '3200');
  // Only now the item, which is Handel today, is put on the draft.
  w.do('update_document', { documentId: id, patch: { lines: [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 50_000, taxCode: 'UST81' }, { description: 'Velo', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', itemId: item }] } });
  w.do('issue_invoice', { invoiceId: id });
  // By hand: both lines are Handel: (500.00 + 3'000.00) x 1,081 = 3'783.50, x 2,1 % = 79.4535, owed 79.45.
  // The engine reads «the account the item had when the draft was created» (3400) and books 3'243.00 as Reparatur:
  // 171.88 + 540.50 x 2,1 % (11.35) = 183.23. The spec promises «a question too many, never a silent figure».
  assert.deepEqual(t.booked(id), ['3200 -50000 UST81', '3200 -300000 UST81']);
  assert.equal(w.payable(H1), 7_945);
});

test('DEFECT 4 (low): the item moved at the very instant the draft was created: no question (the history is read with at > created_at)', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  // The same clock reading for the move as for the draft (the world ticks one second per call: take it back).
  w.now = new Date(Date.parse(w.now) - 1000).toISOString();
  t.move('3400', '3200');
  const r = w.try('issue_invoice', { invoiceId: id });
  assert.equal(r.ok, false, `issued without a question on ${JSON.stringify(t.row(id).e === null ? null : t.booked(id))}`);
  assert.equal(r.error, 'draft_account_changed');
});

// --- CONFIRMED ----------------------------------------------------------------------------------------

test('CONFIRMED: the refusal leaves nothing behind, the same key then issues once, and another choice under that key is a conflict', () => {
  const w = saldo();
  const t = tools(w);
  const id = t.moved();
  const before = t.entries();
  const refused = w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'critic-one' });
  assert.equal(refused.error, 'draft_account_changed');
  assert.equal(t.entries(), before);
  assert.deepEqual({ ...t.row(id) }, { status: 'draft', number: null, e: null });
  assert.deepEqual(w.store.db.prepare('SELECT revenue_account_id AS r FROM document_line WHERE document_id = ?').all(id).map((l) => l.r), [null], 'no line stamp');
  assert.deepEqual(t.audits(), []);
  // The refusal is not remembered: the same key with the answer goes through.
  const first = w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'critic-one', draftAccount: 'keep' });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(t.row(id).number, 'R-2026-0001', 'the refused attempt used no number');
  const n = t.entries();
  const again = w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'critic-one', draftAccount: 'keep' });
  assert.equal(again.ok, true);
  assert.equal(t.entries(), n, 'booked once');
  assert.equal(t.audits().length, 1, 'audited once');
  assert.equal(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'critic-one', draftAccount: 'follow' }).error, 'idempotency_key_conflict');
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81']);
});

test('CONFIRMED: keep stamps the kept account on the line and the credit note mirrors it: the half-year owes 0.00 again', () => {
  const w = saldo();
  const t = tools(w);
  const id = t.moved();
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.deepEqual(w.store.db.prepare('SELECT revenue_account_id AS r FROM document_line WHERE document_id = ?').all(id).map((l) => l.r), [w.acc('3400')]);
  assert.equal(w.payable(H1), 17_188);
  const credit = w.do('create_credit_note', { fromInvoiceId: id }).document.id;
  w.do('issue_credit_note', { creditNoteId: credit });
  // The item is on 3200 today; the credit still goes where the sale was booked.
  assert.deepEqual(t.booked(credit), ['3400 300000 UST81']);
  assert.deepEqual(w.acts(H1), [['Reparatur', 0], ['Handel', 0]]);
  assert.equal(w.payable(H1), 0);
});

test('CONFIRMED: keep touches only the line whose item moved', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000], ['3200', 100_000], [null, 50_000]]);
  t.move('3400', '3200');
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81', '3200 -100000 UST81', '3200 -50000 UST81']);
  // Reparatur 3'243.00 x 5,3 % = 171.88; Handel (1'000.00 + 500.00) x 1,081 = 1'621.50, x 2,1 % = 34.0515, 34.05.
  assert.equal(w.payable(H1), 17_188 + 3_405);
});

test('CONFIRMED (changed, see inside): default setting, a line put on an old draft after the item moved is issued on the item account of today', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([[null, 50_000]]);
  const item = w.item('3400');
  t.move('3400', '3200');
  w.do('update_document', { documentId: id, patch: { lines: [{ description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: 50_000, taxCode: 'UST81' }, { description: 'Velo', quantityMilli: 1000, unitPriceMinor: 300_000, taxCode: 'UST81', itemId: item }] } });
  // Changed by the author of the repair, 26.12.2026, and named to the second check: the first check pinned a question
  // here (the spec then said «a question too many»). The repair of DEFECT 3 reads from the draft's revisions when the
  // item was put on the line, so a line written after the move has nothing to ask: it is issued on 3200 at once.
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3200 -50000 UST81', '3200 -300000 UST81']);
  // (500.00 + 3'000.00) x 1,081 = 3'783.50, x 2,1 % = 79.4535.
  assert.equal(w.payable(H1), 7_945);
});

test('CONFIRMED: a bulk change of the account is in the history too, and putting the field back from the history ends the question', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  const change = { itemIds: [w.item('3400')], set: { revenueAccountId: w.acc('3200') } };
  const digest = w.do('items_bulk_update', { ...change, dryRun: true }).digest;
  w.do('items_bulk_update', { ...change, digest });
  assert.equal(w.try('issue_invoice', { invoiceId: id }).error, 'draft_account_changed');
  const entry = w.store.db.prepare("SELECT id FROM item_history WHERE workspace_id = ? AND field = 'revenue_account_id'").get(w.workspaceId).id;
  w.do('item_history_restore', { itemId: w.item('3400'), entryId: entry });
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81']);
});

test('CONFIRMED: transition_document to issued and issue_preview give the same refusal; the preview with keep shows 3400 and writes nothing', () => {
  const w = saldo();
  const t = tools(w);
  const id = t.moved();
  const before = t.entries();
  assert.equal(w.try('transition_document', { documentId: id, to: 'issued' }).error, 'draft_account_changed');
  const asked = w.do('issue_preview', { documentId: id });
  assert.equal(asked.issuable, false);
  assert.equal(asked.entry, null);
  assert.deepEqual(asked.refusals.map((r) => r.error), ['draft_account_changed']);
  const kept = w.do('issue_preview', { documentId: id, draftAccount: 'keep' });
  assert.equal(kept.issuable, true);
  assert.deepEqual(kept.entry.lines.map((l) => l.accountNumber), ['1100', '3400', '2200']);
  assert.equal(t.entries(), before);
  assert.deepEqual(t.audits(), [], 'a preview audits no choice');
  assert.deepEqual({ ...t.row(id) }, { status: 'draft', number: null, e: null });
});

test('CONFIRMED: a waiting draft of a Serie is not issued unattended: the run fails by name each tick, and the person\'s answer issues it', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.item('3400');
  w.do('create_recurring_schedule', { contactId: w.customer, lines: [{ description: 'Wartung', unitPriceMinor: 300_000, taxCode: 'UST81', itemId: item }], interval: 'monthly', anchorDate: '2026-06-20', dueDays: 30, autoIssue: true });
  w.do('lock_period', { period: '2026-06', kind: 'soft' });
  const waiting = w.do('run_due_recurring').results[0];
  assert.equal(waiting.outcome, 'skipped_locked');
  t.move('3400', '3200');
  w.do('unlock_period', { period: '2026-06' });
  for (let i = 0; i < 2; i += 1) {
    const run = w.do('run_due_recurring').results[0];
    assert.deepEqual([run.outcome, run.error], ['failed', 'draft_account_changed']);
  }
  assert.deepEqual({ ...t.row(waiting.documentId) }, { status: 'draft', number: null, e: null });
  w.do('issue_invoice', { invoiceId: waiting.documentId, draftAccount: 'keep' });
  assert.deepEqual(t.booked(waiting.documentId), ['3400 -300000 UST81']);
});

test('CONFIRMED: the setting is a person\'s (an agent seat is refused human_only), its values are checked, a wrong draftAccount on issue_invoice is refused', () => {
  const w = saldo();
  const id = tools(w).moved();
  assert.equal(w.call('settings_set', { key: KEY, value: 'follow', idempotencyKey: 'critic-agent-set' }, 'agent').error, 'human_only');
  assert.equal(w.try('settings_set', { key: KEY, value: 'sometimes' }).error, 'invalid_setting_value');
  assert.equal(w.do('settings_get', { key: KEY }).setting.value, 'ask_across_activities');
  assert.equal(w.try('issue_invoice', { invoiceId: id, draftAccount: 'maybe' }).error, 'invalid_input');
  assert.equal(w.try('issue_invoice', { invoiceId: id, draftAccount: 7 }).error, 'invalid_input');
});

test('CONFIRMED, for the owner to judge: an agent seat can answer the question itself (follow), only the audit names it', () => {
  const w = saldo();
  const t = tools(w);
  const id = t.moved();
  // Changed by the author of the rebuilt V7, 26.12.2026 (paper «V7 again», the account stands on the line): the driver
  // answered this with a setting. Default: a person answers, an agent seat is refused; `agent_audited` is what was pinned here.
  const refused = w.call('issue_invoice', { invoiceId: id, draftAccount: 'follow', idempotencyKey: 'critic-agent-refused' }, 'agent');
  assert.deepEqual([refused.ok, refused.error, refused.settingKey], [false, 'human_only', 'invoices.draft_account_agent_answer']);
  assert.deepEqual(t.audits(), []);
  w.do('settings_set', { key: 'invoices.draft_account_agent_answer', value: 'agent_audited' });
  const r = w.call('issue_invoice', { invoiceId: id, draftAccount: 'follow', idempotencyKey: 'critic-agent-issue' }, 'agent');
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(t.booked(id), ['3200 -300000 UST81']);
  assert.deepEqual(t.audits().map((a) => a.actor), ['agent']);
});

test('CONFIRMED, as the story says: a draft account archived since is none: the item account books, also under keep, and nothing is audited', () => {
  const w = saldo();
  const t = tools(w);
  const id = t.moved();
  w.do('archive_account', { accountId: w.acc('3400') });
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.deepEqual(t.booked(id), ['3200 -300000 UST81']);
  assert.deepEqual(t.audits(), []);
});
