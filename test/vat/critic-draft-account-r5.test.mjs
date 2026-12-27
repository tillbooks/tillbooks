/**
 * Round 5 of the independent check of V7 (US-A11.38, commits e853efb65 and a26f7eb4b). Report: docs/critics/draft-account-r5.md.
 * PINNED tests showed a defect and were red; the repair after round 5 turned them. CONFIRMED tests are green. All data invented (Velowerk Sihl: Reparatur 5,3 % on 3400
 * and 3600, Handel 2,1 % on 3200 and 3000).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { velowerk, book, H1 } from './velowerk-world.mjs';

const typed = (item, net = 300_000, more = {}) => ({ ...(item === null ? {} : { itemId: item }), description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: net, taxCode: 'UST81', ...more });

function world(settings = {}, w = velowerk({}, { reparatur: ['3600'], handel: ['3000'] })) {
  for (const [key, value] of Object.entries(settings)) w.do('settings_set', { key, value });
  const db = w.store.db;
  const number = (id) => (id === null ? null : db.prepare('SELECT number FROM account WHERE id = ?').get(id).number);
  let n = 0;
  const t = {
    w,
    db,
    move: (item, to) => w.do('update_item', { itemId: item, patch: { revenueAccountId: w.acc(to) } }),
    draft: (lines) => w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines }).document.id,
    lines: (id) => db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(id),
    stamps: (id) => t.lines(id).map((l) => number(l.written_account_id)),
    send: (id, lines) => w.do('update_document', { documentId: id, patch: { lines } }),
    kept: (id) => t.lines(id).map((l) => typed(l.item_id, l.unit_price_minor, { id: l.id })),
    booked: (id) => t.lines(id).map((l) => number(l.revenue_account_id)),
    agent: (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `r5-${(n += 1)}`, ...input }, w.deps('agent')).body,
    set: (id, fields, at = 0) => w.do('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: t.lines(id)[at].id, fields }] }),
    swap: (id, item) => t.set(id, { itemId: item, description: 'Arbeit', unitPriceMinor: 300_000, taxCode: 'UST81' }),
    history: (id) => w.do('document_history', { documentId: id, limit: 100 }),
    undo: (id, field = 'undoable') => w.do('document_undo', { documentId: id, revisionId: t.history(id)[field] }),
    mustAsk: (id) => {
      const r = w.try('issue_invoice', { invoiceId: id });
      assert.equal(r.error, 'draft_account_changed', `issued without a question on ${r.ok ? t.booked(id) : r.error}, the half-year owes ${r.ok ? w.payable(H1) : '-'}`);
      return r.lines.map((l) => [l.position, l.draftAccount, l.itemAccount]);
    },
    /** Line by line on another account: [[account, net], ...], then the item to `today`. */
    build: (item, steps, today) => {
      let id;
      for (const [account, net] of steps) {
        t.move(item, account);
        if (id === undefined) id = t.draft([typed(item, net)]);
        else t.send(id, [...t.kept(id), typed(item, net)]);
      }
      t.move(item, today);
      return id;
    },
  };
  return t;
}


const FIRST = [[1, '3400', '3200']];

for (const [what, first, second] of [
  ['their cost centre', 'KS1', 'KS2'],
  ['the form of their discount', { amountMinor: 30_000 }, { amountMinor: 30_000, grows: true }],
]) {
  test(`PINNED 1 (repaired since): two lines that differ only in ${what}: the second is sent back word for word, takes the first one's stamp, and its move is not asked about`, () => {
    const t = world();
    const item = t.w.item('3200');
    const more = (x) => (typeof x === 'string' ? { costCenterId: t.w.do('create_cost_center', { code: x, name: x }).costCenterId } : { discount: x });
    const [a, b] = [more(first), more(second)];
    const id = t.draft([typed(item, 300_000, a)]);
    t.move(item, '3400');
    t.send(id, [...t.kept(id), typed(item, 300_000, b)]);
    t.move(item, '3200');
    assert.deepEqual(t.stamps(id), ['3200', '3400']);
    // `draftLineMatch` reads neither, so the line gets the first one's id; `READS` compares both, so the second is no twin.
    t.send(id, [typed(item, 300_000, b)]);
    assert.deepEqual(t.mustAsk(id), FIRST);
  });
}

test('PINNED 2 (repaired since): where nobody can say which line is meant, the stamp taken may be an archived account, which the issue never asks about: the move is hidden', () => {
  const t = world();
  const item = t.w.item('3400');
  const id = t.build(item, [['3600', 50_000], ['3400', 300_000]], '3200');
  t.w.do('archive_account', { accountId: t.w.acc('3600') });
  // 3'100.00 net = 3'351.10 gross: 177.61 as written, 70.37 as booked.
  t.send(id, [typed(item, 310_000)]);
  assert.deepEqual(t.mustAsk(id), FIRST);
});

test('PINNED 3 (repaired since): a restore that brings only the stamp back is no entry of the history, so the undo of the NEXT edit takes the stamp away again', () => {
  const t = world();
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  t.swap(id, t.w.item('3600'));
  t.move(item, '3200');
  t.swap(id, item);
  t.w.do('document_restore', { documentId: id, revisionId: t.history(id).revisions.at(-1).revisionId });
  assert.deepEqual(t.stamps(id), ['3400']);
  t.set(id, { description: 'Arbeit am Rad' });
  assert.deepEqual(t.stamps(id), ['3400']);
  t.undo(id);
  // Before that edit the line held 3400. 3'243.00 gross: 171.88 as restored, 68.10 as booked.
  assert.deepEqual(t.mustAsk(id), FIRST);
});

test('PINNED 4 (low, repaired since): the key of a refused take is burnt: a person who sends the same key gets the agent\'s human_only', () => {
  const t = world({ 'masterdata.drafts': 'hint' });
  const item = t.w.item('3400');
  const id = t.draft([{ itemId: item, quantityMilli: 1000, fillFromItem: true }]);
  t.move(item, '3200');
  const { version } = t.w.do('document_item_changes', { documentId: id });
  const take = { documentId: id, version, idempotencyKey: 'r5-one-key' };
  assert.equal(t.agent('document_item_changes_apply', take).error, 'human_only');
  assert.notEqual(t.w.try('document_item_changes_apply', take).error, 'human_only');
});

test('CONFIRMED: edits without ids that change no line of the item raise no needless question; a dropped line of the same Tätigkeit does not either', () => {
  const t = world();
  const item = t.w.item('3200');
  const other = t.w.item('3600');
  for (const lines of [
    [typed(item, 100_000), typed(item, 200_000)],
    [typed(item, 200_000), typed(item, 100_000)],
    [typed(item, 150_000), typed(item, 200_000)],
    [typed(item, 100_000)],
    [typed(item, 100_000), typed(item, 200_000), typed(item, 100_000)],
    [typed(other, 100_000), typed(item, 200_000)],
    [],
  ]) {
    const id = t.build(item, [['3000', 100_000], ['3200', 200_000]], '3200');
    t.send(id, lines);
    if (lines.length === 0) continue;
    t.w.do('issue_invoice', { invoiceId: id });
    assert.ok(t.booked(id).every((n) => ['3200', '3600'].includes(n)));
  }
});

test('CONFIRMED: reorder, one line repriced, a line added, two dropped, with a move among the lines: what reads the same keeps its stamp', () => {
  const steps = [['3200', 100_000], ['3400', 200_000], ['3200', 300_000]];
  for (const [nets, stamps] of [
    [[300_000, 200_000, 100_000], ['3200', '3400', '3200']],
    [[100_000, 250_000, 300_000], ['3200', '3400', '3200']],
    [[100_000, 200_000, 300_000, 400_000], ['3200', '3400', '3200', '3200']],
    [[100_000, 300_000], ['3200', '3200']],
    [[200_000], ['3400']],
    [[500_000], ['3400']],
  ]) {
    const t = world();
    const item = t.w.item('3200');
    const id = t.build(item, steps, '3200');
    t.send(id, nets.map((n) => typed(item, n)));
    assert.deepEqual(t.stamps(id), stamps, JSON.stringify(nets));
  }
});

test('CONFIRMED: an effektiv book under ask: a dropped line takes the stamp that differs, under the default nothing is asked', () => {
  for (const change of ['ask', 'ask_across_activities']) {
    const t = world({ 'invoices.draft_account_change': change }, book().sales());
    const item = t.w.item('3200');
    const id = t.build(item, [['3200', 100_000], ['3400', 200_000]], '3200');
    t.send(id, [typed(item, 310_000)]);
    assert.deepEqual(t.stamps(id), ['3400']);
    if (change === 'ask') assert.deepEqual(t.mustAsk(id), FIRST);
    else {
      t.w.do('issue_invoice', { invoiceId: id });
      assert.deepEqual(t.booked(id), ['3200']);
    }
  }
});

test('CONFIRMED: a draft order rewritten without ids to fewer lines hands its invoice the stamp that is asked about', () => {
  const t = world();
  const item = t.w.item('3000');
  const order = t.w.do('sales_order_create', { contactId: t.w.customer, lines: [typed(item, 50_000)] }).salesOrder.id;
  t.move(item, '3400');
  const first = t.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(order).id;
  t.w.do('sales_order_update', { salesOrderId: order, lines: [{ soLineId: first }, typed(item, 300_000)] });
  t.move(item, '3200');
  t.w.do('sales_order_update', { salesOrderId: order, lines: [typed(item, 310_000)] });
  t.w.do('sales_order_confirm', { salesOrderId: order });
  assert.deepEqual(t.mustAsk(t.w.do('sales_order_invoice', { salesOrderId: order }).invoiceId), FIRST);
});

test('CONFIRMED: the take by an agent: refused whole with a price beside the account, free on the other lines, free under agent_audited and refresh; another workspace not_found', () => {
  const t = world({ 'masterdata.drafts': 'hint' });
  const [item, plain] = [t.w.item('3400'), t.w.item('3600')];
  const id = t.draft([item, plain].map((itemId) => ({ itemId, quantityMilli: 1000, fillFromItem: true })));
  t.w.do('update_item', { itemId: item, patch: { revenueAccountId: t.w.acc('3200'), defaultUnitPriceMinor: 120_000 } });
  t.w.do('update_item', { itemId: plain, patch: { defaultUnitPriceMinor: 130_000 } });
  const read = () => t.agent('document_item_changes', { documentId: id, idempotencyKey: undefined }).version;
  const taken = () => t.lines(id).map((l) => l.unit_price_minor);
  const audit = () => t.db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n;
  const before = audit();
  const refused = t.agent('document_item_changes_apply', { documentId: id, version: read() });
  assert.deepEqual([refused.error, refused.positions, taken(), t.stamps(id), audit()], ['human_only', [1], [100_000, 100_000], ['3400', '3600'], before]);
  assert.equal(t.agent('document_item_changes_apply', { documentId: id, version: read(), positions: [2] }).ok, true);
  assert.deepEqual(taken(), [100_000, 130_000]);
  // The settings that open it are a person's: an agent's change of them is only a proposal.
  for (const [key, value] of [['masterdata.drafts', 'refresh'], ['invoices.draft_account_agent_answer', 'agent_audited'], ['invoices.draft_account_change', 'follow']]) assert.equal(t.agent('settings_set', { key, value }).drafted, true, key);
  const { workspaceId } = t.w.call('create_workspace', { name: 'Zweite Muster AG', idempotencyKey: 'r5-ws' });
  assert.equal(t.w.call('document_item_changes_apply', { workspaceId, documentId: id, version: read(), idempotencyKey: 'r5-x' }).error, 'not_found');
  t.w.do('settings_set', { key: 'invoices.draft_account_agent_answer', value: 'agent_audited' });
  const again = { documentId: id, version: read(), idempotencyKey: 'r5-take' };
  assert.equal(t.agent('document_item_changes_apply', again).ok, true);
  assert.deepEqual([taken(), t.stamps(id)], [[120_000, 130_000], ['3200', '3600']]);
  const after = audit();
  assert.equal(t.agent('document_item_changes_apply', again).ok, true);
  assert.equal(audit(), after);
  const r = world({ 'masterdata.drafts': 'refresh' });
  const own = r.w.item('3400');
  const open = r.draft([{ itemId: own, quantityMilli: 1000, fillFromItem: true }]);
  r.move(own, '3200');
  assert.equal(r.agent('document_item_changes_apply', { documentId: open, version: r.agent('document_item_changes', { documentId: open, idempotencyKey: undefined }).version }).ok, true);
});

test('CONFIRMED: undo and redo carry the stamp; the second restore of one state writes nothing and answers no revision', () => {
  const t = world();
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  t.swap(id, t.w.item('3600'));
  t.move(item, '3200');
  t.undo(id);
  assert.deepEqual(t.stamps(id), ['3400']);
  t.undo(id, 'redoable');
  assert.deepEqual(t.stamps(id), ['3600']);
  const revisionId = t.history(id).revisions.at(-1).revisionId;
  assert.notEqual(t.w.do('document_restore', { documentId: id, revisionId }).revisionId, null);
  const rows = JSON.stringify([t.lines(id), t.history(id).total]);
  assert.equal(t.w.do('document_restore', { documentId: id, revisionId }).revisionId, null);
  assert.equal(JSON.stringify([t.lines(id), t.history(id).total]), rows);
  assert.deepEqual(t.mustAsk(id), FIRST);
});

test('CONFIRMED: the pin: a proposal on a draft without a stamp (from before the column) and one on an unchanged draft run; a person\'s take makes the card stale', () => {
  const t = world({ 'invoices.draft_account_change': 'keep', 'masterdata.drafts': 'hint' });
  const item = t.w.item('3400');
  const fill = [{ itemId: item, quantityMilli: 1000, fillFromItem: true }];
  const [old, same, taken] = [t.draft(fill), t.draft(fill), t.draft(fill)];
  t.db.prepare('UPDATE document_line SET written_account_id = NULL WHERE document_id = ?').run(old);
  t.move(item, '3200');
  const [a, b, c] = [old, same, taken].map((invoiceId) => t.agent('issue_invoice', { invoiceId }).actionId);
  t.w.do('approve_drafted_action', { actionId: a });
  t.w.do('approve_drafted_action', { actionId: b });
  assert.deepEqual([t.booked(old), t.booked(same)], [['3200'], ['3400']]);
  t.w.do('document_item_changes_apply', { documentId: taken, version: t.w.do('document_item_changes', { documentId: taken }).version });
  assert.equal(t.w.try('approve_drafted_action', { actionId: c }).ok, false);
});

test('CONFIRMED: the money invariants: the refusal books nothing, one key books once, a booked entry stays when the item moves again', () => {
  const t = world();
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  t.move(item, '3200');
  const rows = () => JSON.stringify(['journal_entry', 'journal_line'].map((x) => t.db.prepare(`SELECT * FROM ${x} ORDER BY rowid`).all()));
  const before = rows();
  t.mustAsk(id);
  assert.equal(rows(), before);
  const issue = { invoiceId: id, draftAccount: 'keep', idempotencyKey: 'r5-once' };
  t.w.do('issue_invoice', issue);
  const booked = rows();
  t.w.do('issue_invoice', issue);
  t.move(item, '3000');
  assert.equal(t.w.try('issue_invoice', { invoiceId: id, draftAccount: 'follow' }).ok, false);
  assert.equal(rows(), booked);
  assert.equal(t.w.payable(H1), 17_188);
  assert.throws(() => t.db.prepare('UPDATE journal_line SET account_id = ? WHERE account_id = ?').run(t.w.acc('3200'), t.w.acc('3400')));
});
