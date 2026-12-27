/**
 * Critic round 3 on the draft account question (VAT benchmark V7, US-A11.38), head 814fd0bc0. Written by a non-author.
 * DEFECT tests are red on purpose; PINNED tests hold what the engine does today where that is a question for the owner
 * or a low finding; CONFIRMED tests hold what was checked and stands.
 *
 * Invented book only: Velowerk Sihl, Saldosteuersatz, Reparatur 5,3 % on 3400 and 3600, Handel 2,1 % on 3200.
 * A sale of 3'000.00 net at 8,1 % = 3'243.00 gross owes 171.88 as Reparatur and 68.10 as Handel.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { fixedClock } from '../../dist/core/clock.js';
import { getAction } from '../../dist/api/registry.js';
import { velowerk, book, H1 } from './velowerk-world.mjs';

const saldo = () => velowerk({}, { reparatur: ['3600'] });
const KEY = 'invoices.draft_account_change';
const typed = (item, net = 300_000) => ({ itemId: item, description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: net, taxCode: 'UST81' });
const filled = (item) => ({ itemId: item, quantityMilli: 1000, fillFromItem: true });

function tools(w) {
  const db = w.store.db;
  const lines = (id) => db.prepare('SELECT id, position, item_id AS itemId, quantity_milli AS q, unit_price_minor AS p, filled_account_id AS fa, revenue_account_id AS ra FROM document_line WHERE document_id = ? ORDER BY position').all(id);
  const number = (accountId) => (accountId === null ? null : db.prepare('SELECT number FROM account WHERE id = ?').get(accountId).number);
  const shape = (l, withId) => ({ ...(withId ? { id: l.id } : {}), description: 'Arbeit', quantityMilli: l.q, unitPriceMinor: l.p, taxCode: 'UST81', ...(l.itemId ? { itemId: l.itemId } : {}) });
  return {
    lines,
    number,
    shape,
    move: (item, to) => w.do('update_item', { itemId: item, patch: { revenueAccountId: to === null ? null : w.acc(to) } }),
    /** The lines as they stand, plus `more`, sent with their ids. */
    append: (id, more) => w.do('update_document', { documentId: id, patch: { lines: [...lines(id).map((l) => shape(l, true)), more] } }),
    /** What an agent or a script sends: every line again, without ids, one more of each. */
    rewrite: (id) => w.do('update_document', { documentId: id, patch: { lines: lines(id).map((l) => shape({ ...l, q: l.q + 1000 }, false)) } }),
    add: (id, line) => w.do('document_edit', { documentId: id, ops: [{ op: 'line_add', line }] }),
    entries: () => db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(w.workspaceId).n,
    booked: (id) => w.journal(db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(id).e).filter((l) => l.startsWith('3')),
    audits: () => db.prepare("SELECT action FROM audit_log WHERE workspace_id = ? AND action LIKE 'draft account%'").all(w.workspaceId).map((r) => r.action),
    revisions: (id) => db.prepare('SELECT act, state_json AS s FROM document_revision WHERE document_id = ? ORDER BY seq').all(id),
  };
}
const asks = (r) => (r.ok ? 'issued' : r.error === 'draft_account_changed' ? r.lines.map((l) => [l.position, l.draftAccount, l.itemAccount, l.inferred ?? false]) : r.error);

// ---------------------------------------------------------------------------------------------------------------------
// DEFECTS
// ---------------------------------------------------------------------------------------------------------------------

/** Line 1 typed for the item on 3200, the item moved to 3400, a line of it filled (stamp 3400), the item moved back to 3200. */
function filledBetweenTwoMoves(w) {
  const t = tools(w);
  const item = w.item('3200');
  const id = w.draft([['3200', 300_000], [null, 50_000]]);
  t.move(item, '3400');
  t.append(id, filled(item));
  t.move(item, '3200');
  return { t, id, item };
}

test('DEFECT 1 (medium): a rewrite without line ids hides a move the issue asked about one act earlier: the line written as Reparatur is issued as Handel without a word', () => {
  const w = saldo();
  const { t, id } = filledBetweenTwoMoves(w);
  // The third line was filled while the item was on 3400 and carries that stamp. The issue asks, as it should.
  assert.deepEqual(asks(w.try('issue_preview', { documentId: id }).refusals?.[0] ?? { ok: true }), [[3, '3400', '3200', false]]);
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[3, '3400', '3200', false]]);
  // What the story says may not hide a move: every line sent again without its id, with another quantity.
  t.rewrite(id);
  assert.deepEqual(t.lines(id).map((l) => [l.itemId !== null, l.q, l.p, l.fa]), [[true, 2000, 300_000, null], [false, 2000, 50_000, null], [true, 2000, 100_000, null]], 'the rewrite dropped the stamp');
  const before = t.entries();
  const r = w.try('issue_invoice', { invoiceId: id });
  // Expected: the same question as before the rewrite (position 3, written with 3400, now 3200), nothing booked.
  // Kept, the half-year would owe: Reparatur 2 x 1'000.00 = 2'162.00 gross x 5,3 % = 114.59, Handel 7'000.00 net =
  // 7'567.00 gross x 2,1 % = 158.91, together 273.50.
  // Actual: issued, all 9'000.00 net on 3200, 9'729.00 gross x 2,1 % = 204.31.
  assert.deepEqual(asks(r), [[3, '3400', '3200', false]], `issued without a question: ${JSON.stringify(r.ok ? t.booked(id) : r)}`);
  assert.equal(t.entries(), before);
});

test('DEFECT 2 (low): the item moved at the very clock reading the draft was created at, before it: the later move back is not seen, issued as Handel without a word', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.item('3200');
  let n = 0;
  const at = (instant, verb, input) => {
    const r = getAction(verb).run({ store: w.store, clock: fixedClock(instant), ids: w.ids, actor: 'studio' }, { workspaceId: w.workspaceId, idempotencyKey: `tie-${(n += 1)}`, ...input });
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r).slice(0, 300)}`);
    return r;
  };
  const same = '2026-06-21T10:00:00.000Z';
  at(same, 'update_item', { itemId: item, patch: { revenueAccountId: w.acc('3400') } });
  // The draft is written for the item on 3400 (Reparatur), in the same millisecond as that move.
  const id = at(same, 'create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [typed(item)] }).document.id;
  at('2026-06-21T11:00:00.000Z', 'update_item', { itemId: item, patch: { revenueAccountId: w.acc('3200') } });
  w.now = '2026-06-21T12:00:00.000Z';
  const r = w.try('issue_invoice', { invoiceId: id });
  // Expected: the question (written with 3400, now 3200); kept it owes 3'243.00 x 5,3 % = 171.88.
  // Actual: issued on 3200, 68.10. `at >= ?` takes the move BEFORE the draft as the first one after it, reads its old
  // value 3200 as the draft account, and that equals today's. One millisecond later (the control below) it asks.
  assert.deepEqual(asks(r), [[1, '3400', '3200', false]], `issued without a question: ${JSON.stringify(r.ok ? t.booked(id) : r)}`);
});

// ---------------------------------------------------------------------------------------------------------------------
// PINNED: what the engine does today, for the owner or as a low finding
// ---------------------------------------------------------------------------------------------------------------------

test('PINNED (changed, see inside): the same history asks with a filled line and with a typed one (an item taken off, moved, put on again, moved back)', () => {
  const outcome = (line) => {
    const w = saldo();
    const t = tools(w);
    const item = w.item('3200');
    const id = w.draft([['3200', 300_000], [null, 50_000]]);
    w.do('document_edit', { documentId: id, ops: [{ op: 'line_remove', lineId: t.lines(id)[0].id }] });
    t.move(item, '3400');
    // The item comes onto the draft again while it is on 3400 (Reparatur). Nothing else of it is on the draft.
    t.append(id, line(item));
    t.move(item, '3200');
    const r = w.try('issue_invoice', { invoiceId: id });
    return r.ok ? ['issued', t.booked(id), w.payable(H1)] : asks(r);
  };
  // Filled: the stamp is the line's own day, the issue asks.
  assert.deepEqual(outcome(filled), [[2, '3400', '3200', false]]);
  // Typed (what create_document and an agent send): the item's FIRST day on the draft counts (3200), so nothing is
  // asked and the line put on as Reparatur is booked as Handel: 3'500.00 net, 3'783.50 gross x 2,1 % = 79.45, where the
  // line's own day would mean 171.88 + 11.35 = 183.23. The story states this rule; whether it is wanted is the owner's.
  // Changed by the author of the rebuilt V7, 26.12.2026 (paper «V7 again», the account stands on the line): the line's own
  // day is the one rule, so the typed line asks too.
  assert.deepEqual(outcome(typed), [[2, '3400', '3200', false]]);
});

test('PINNED (changed, see inside): contacts_merge raises the draft version without a revision; the draft still asks, and keep keeps', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.item('3400');
  const second = w.do('create_contact', { partyRole: 'customer', name: 'Kunde Zwei AG' }).contact.id;
  const id = w.do('create_document', { type: 'invoice', contactId: second, supplyDate: '2026-05-17', lines: [typed(item)] }).document.id;
  w.do('contacts_merge', { sourceId: second, targetId: w.customer });
  assert.deepEqual({ ...w.store.db.prepare('SELECT draft_version AS v FROM document WHERE id = ?').get(id) }, { v: 2 });
  assert.equal(t.revisions(id).length, 0);
  t.move(item, '3200');
  // The lines never changed, the creation day is exact. The story names only drafts «from before revisions were kept».
  // Changed by the author of the rebuilt V7, 26.12.2026 (paper «V7 again», the account stands on the line): nothing is
  // inferred, so keep has nothing to ask about.
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[1, '3400', '3200', false]]);
  w.do('settings_set', { key: KEY, value: 'keep' });
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81']);
});

test('PINNED (changed, see inside): an item change taken with document_item_changes_apply is not asked about again after a rewrite without line ids', () => {
  const w = saldo();
  const t = tools(w);
  w.do('settings_set', { key: 'masterdata.drafts', value: 'hint' });
  const item = w.item('3400');
  const id = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [filled(item)] }).document.id;
  t.move(item, '3200');
  const changes = w.do('document_item_changes', { documentId: id });
  w.do('document_item_changes_apply', { documentId: id, version: changes.version });
  assert.equal(w.do('issue_preview', { documentId: id }).issuable, true, 'the person took the new account: nothing to ask');
  // Changed by the author of the rebuilt V7, 26.12.2026 (paper «V7 again», the account stands on the line): the take writes
  // the stamp and the rewrite carries it, so the question too many is gone.
  t.rewrite(id);
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3200 -200000 UST81']);
});

// ---------------------------------------------------------------------------------------------------------------------
// CONFIRMED
// ---------------------------------------------------------------------------------------------------------------------

test('CONFIRMED: the tie of DEFECT 2 one millisecond apart asks', () => {
  const w = saldo();
  const item = w.item('3200');
  let n = 0;
  const at = (instant, verb, input) => getAction(verb).run({ store: w.store, clock: fixedClock(instant), ids: w.ids, actor: 'studio' }, { workspaceId: w.workspaceId, idempotencyKey: `ms-${(n += 1)}`, ...input });
  at('2026-06-21T10:00:00.000Z', 'update_item', { itemId: item, patch: { revenueAccountId: w.acc('3400') } });
  const id = at('2026-06-21T10:00:00.001Z', 'create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [typed(item)] }).document.id;
  at('2026-06-21T11:00:00.000Z', 'update_item', { itemId: item, patch: { revenueAccountId: w.acc('3200') } });
  w.now = '2026-06-21T12:00:00.000Z';
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[1, '3400', '3200', false]]);
});

test('CONFIRMED: a long history (82 revisions, a whole state stored again at the 41st and the 80th) still asks on record', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.item('3400');
  const id = w.draft([['3400', 300_000], [null, 50_000]]);
  w.do('update_document', { documentId: id, patch: { notes: 'Anfang' } });
  t.move(item, '3200');
  for (let i = 0; i < 80; i += 1) w.do('update_document', { documentId: id, patch: { notes: `Notiz ${'x'.repeat(i % 7)}${i}` } });
  const revisions = t.revisions(id);
  assert.equal(revisions.length, 82);
  assert.ok(revisions.filter((r) => !r.s.startsWith('{"diff":')).length >= 2, 'more than one whole state is stored');
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[1, '3400', '3200', false]]);
});

test('CONFIRMED: a line added before the move, taken back by undo and brought back by a second undo (redo) after it, asks', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.item('3400');
  const id = w.draft([[null, 50_000]]);
  t.add(id, typed(item));
  t.move(item, '3200');
  w.do('document_undo', { documentId: id, revisionId: w.do('document_history', { documentId: id }).undoable });
  assert.equal(t.lines(id).length, 1);
  w.do('document_undo', { documentId: id, revisionId: w.do('document_history', { documentId: id }).redoable });
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[2, '3400', '3200', false]]);
});

test('CONFIRMED: document_item_changes_apply moves the stamp of the filled line (no question there), an unstamped line of the same item still asks; keep books each on its own account', () => {
  const w = saldo();
  const t = tools(w);
  w.do('settings_set', { key: 'masterdata.drafts', value: 'hint' });
  const item = w.item('3400');
  const id = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [filled(item), typed(item)] }).document.id;
  t.move(item, '3200');
  const changes = w.do('document_item_changes', { documentId: id });
  assert.deepEqual(changes.changes.map((c) => [c.position, c.field]), [[1, 'accountId']]);
  w.do('document_item_changes_apply', { documentId: id, version: changes.version });
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[2, '3400', '3200', false]]);
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  // Line 1 (filled, 1'000.00, taken to 3200), line 2 (typed, 3'000.00, kept on 3400).
  assert.deepEqual(t.booked(id), ['3200 -100000 UST81', '3400 -300000 UST81']);
  assert.deepEqual(t.audits(), ['draft account: keep (position 2: written with 3400, now 3200)']);
});

test('CONFIRMED: one keep for three moved lines: accounts, line stamps, one audit line, a preview audits nothing, a replay books once, the same key with follow is refused', () => {
  const w = saldo();
  const t = tools(w);
  const [a, b, c] = [w.item('3400'), w.item('3600'), w.item('3200')];
  const id = w.draft([['3400', 300_000], ['3600', 100_000], ['3200', 200_000], [null, 50_000]]);
  t.move(a, '3200');
  t.move(b, '3200');
  t.move(c, '3400');
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[1, '3400', '3200', false], [2, '3600', '3200', false], [3, '3200', '3400', false]]);
  const preview = w.do('issue_preview', { documentId: id, draftAccount: 'keep' });
  assert.equal(preview.issuable, true);
  assert.deepEqual(t.audits(), []);
  const before = t.entries();
  const first = w.call('issue_invoice', { invoiceId: id, draftAccount: 'keep', idempotencyKey: 'critic-r3-same' });
  const again = w.call('issue_invoice', { invoiceId: id, draftAccount: 'keep', idempotencyKey: 'critic-r3-same' });
  assert.deepEqual([first.ok, again.ok, t.entries() - before], [true, true, 1]);
  assert.equal(w.call('issue_invoice', { invoiceId: id, draftAccount: 'follow', idempotencyKey: 'critic-r3-same' }).error, 'idempotency_key_conflict');
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81', '3600 -100000 UST81', '3200 -200000 UST81', '3200 -50000 UST81']);
  assert.deepEqual(t.lines(id).map((l) => t.number(l.ra)), ['3400', '3600', '3200', '3200']);
  assert.deepEqual(t.audits(), ['draft account: keep (position 1: written with 3400, now 3200; position 2: written with 3600, now 3200; position 3: written with 3200, now 3400)']);
  // Reparatur 4'000.00 net = 4'324.00 x 5,3 % = 229.17; Handel 2'500.00 net = 2'702.50 x 2,1 % = 56.75; together 285.92.
  assert.deepEqual(w.acts(H1), [['Reparatur', 432_400], ['Handel', 270_250]]);
  assert.equal(w.payable(H1), 28_592);
});

test('CONFIRMED: a refusal is not remembered under its key: the same key with keep issues', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3400', 300_000]]);
  t.move(w.item('3400'), '3200');
  assert.equal(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'critic-r3-k' }).error, 'draft_account_changed');
  assert.equal(w.call('issue_invoice', { invoiceId: id, idempotencyKey: 'critic-r3-k', draftAccount: 'keep' }).ok, true);
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81']);
});

test('CONFIRMED: a draft account archived since takes no booking, also under a per-call keep, and no choice is audited', () => {
  const w = saldo();
  const t = tools(w);
  const id = w.draft([['3600', 300_000]]);
  t.move(w.item('3600'), '3200');
  w.do('archive_account', { accountId: w.acc('3600') });
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  assert.deepEqual(t.booked(id), ['3200 -300000 UST81']);
  assert.deepEqual(t.audits(), []);
});

test('CONFIRMED: a copy counts from its own day: moved before the copy nothing is asked, moved after it the copy asks', () => {
  const w = saldo();
  // Changed by the author of the rebuilt V7, 26.12.2026: this is `own_day` now; the default `source` asks about the first copy
  // too (`written-account.test.mjs`).
  w.do('settings_set', { key: 'invoices.draft_account_copy', value: 'own_day' });
  const t = tools(w);
  const item = w.item('3400');
  const id = w.draft([['3400', 300_000]]);
  t.move(item, '3200');
  const early = w.do('duplicate_document', { documentId: id }).document.id;
  const late = w.do('duplicate_document', { documentId: id }).document.id;
  // For the owner: the original meant Reparatur (171.88), its copy is issued as Handel (68.10) without a word.
  w.do('issue_invoice', { invoiceId: early });
  assert.deepEqual(t.booked(early), ['3200 -300000 UST81']);
  t.move(item, '3400');
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: late })), [[1, '3200', '3400', false]]);
  // The original was written with 3400 and the item is there again: nothing to ask.
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3400 -300000 UST81']);
});

test('CONFIRMED: an invoice made from a quote and one made from a sales order count from the day they were made', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.item('3400');
  const quote = w.do('create_document', { type: 'quote', contactId: w.customer, supplyDate: '2026-05-17', lines: [typed(item)] }).document.id;
  for (const to of ['issued', 'sent']) w.do('transition_document', { documentId: quote, to });
  w.do('quotes_accept', { quoteId: quote });
  const fromQuote = w.do('convert_document', { documentId: quote, toType: 'invoice' }).document.id;
  const order = w.do('sales_order_create', { contactId: w.customer, lines: [typed(item)] }).salesOrder.id;
  w.do('sales_order_confirm', { salesOrderId: order });
  const fromOrder = w.do('sales_order_invoice', { salesOrderId: order }).invoiceId;
  t.move(item, '3200');
  w.do('update_document', { documentId: fromQuote, patch: { notes: 'Danke' } });
  for (const id of [fromQuote, fromOrder]) {
    assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: id })), [[1, '3400', '3200', false]]);
    assert.deepEqual(asks(w.try('transition_document', { documentId: id, to: 'issued' })), [[1, '3400', '3200', false]]);
  }
  // Made after the move: nothing to ask, the item's account of today.
  const order2 = w.do('sales_order_create', { contactId: w.customer, lines: [typed(item)] }).salesOrder.id;
  w.do('sales_order_confirm', { salesOrderId: order2 });
  const later = w.do('sales_order_invoice', { salesOrderId: order2 }).invoiceId;
  w.do('issue_invoice', { invoiceId: later });
  assert.deepEqual(t.booked(later), ['3200 -300000 UST81']);
});

test('CONFIRMED: an hours invoice (account_override_id, no item) and a Mandat fee are issued without a question; an item line added to the hours draft follows the rule', () => {
  const w = saldo();
  const t = tools(w);
  const item = w.item('3400');
  w.do('update_account', { accountId: w.acc('3400'), vatCodeDefault: 'UST81' });
  const projectId = w.do('project_create', { name: 'Umbau', contactId: w.customer }).project.id;
  w.do('rate_card_upsert', { scope: 'default', rateMinor: 15_000, validFrom: '2026-01-01' });
  const entry = w.do('time_log', { userId: 'u', projectId, startedAt: '2026-06-10T09:00:00.000Z', minutes: 60 }).entry.id;
  w.do('time_submit', { period: '2026-06' });
  w.do('time_approve', { entryIds: [entry] });
  const hours = w.do('billing_generate_invoice', { contactId: w.customer, timeEntryIds: [entry] }).invoiceId;
  t.move(item, '3200');
  t.add(hours, typed(item, 20_000));
  t.move(item, '3400');
  assert.deepEqual(asks(w.try('issue_invoice', { invoiceId: hours })), [[2, '3200', '3400', false]]);
  w.do('issue_invoice', { invoiceId: hours, draftAccount: 'keep' });
  assert.deepEqual(t.booked(hours), ['3400 -15000 UST81', '3200 -20000 UST81']);
  const retainer = w.do('retainer_create', { contactId: w.customer, period: 'monthly', feeRappen: 10_000, startsOn: '2026-05-01', taxCode: 'UST81' }).retainer.id;
  const fee = w.do('retainer_generate_invoice', { retainerId: retainer, periodKey: '2026-05' }).invoiceId;
  assert.equal(w.try('issue_invoice', { invoiceId: fee }).ok, true);
});

test('CONFIRMED: an effektiv book, a Saldo book with one rate and one with two rates and nothing by account ask nothing, whatever moved', () => {
  const books = {
    effektiv: () => book().sales(),
    'Saldo, one rate': () => book({ method: 'saldo' }).sales(),
    'Saldo, two rates, nothing by account': () => {
      const w = book({ method: 'saldo' });
      w.do('vat_configure', { method: 'saldo', timing: 'soll', registered: true, saldoRates: [{ rateBp: 530 }, { rateBp: 210 }] });
      return w.sales();
    },
  };
  for (const [name, make] of Object.entries(books)) {
    const w = make();
    const t = tools(w);
    const [a, b] = [w.item('3400'), w.item('3200')];
    const one = w.draft([['3400', 300_000], ['3200', 120_000], [null, 50_000]]);
    const two = w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines: [filled(a)] }).document.id;
    t.move(a, '3200');
    t.move(b, null);
    w.do('update_document', { documentId: one, patch: { notes: 'Danke' } });
    t.rewrite(two);
    t.move(b, '3400');
    assert.equal(w.do('issue_preview', { documentId: one }).issuable, true, name);
    w.do('issue_invoice', { invoiceId: one });
    w.do('transition_document', { documentId: two, to: 'issued' });
    // As before the repair: the item's account of today.
    assert.deepEqual(t.booked(one), ['3200 -300000 UST81', '3400 -120000 UST81', '3200 -50000 UST81'], name);
    assert.deepEqual(t.booked(two), ['3200 -200000 UST81'], name);
    assert.deepEqual(t.audits(), [], name);
  }
});

// The critic's own random model stood here (two items, filled lines, swaps, undo, redo, restore, take). It held the rule of
// the third cut, «the account the item had when it first came onto the draft», which the paper «V7 again» replaced with the
// account on the line. Its acts and its generator now drive that rule in `draft-account-random.test.mjs`.
