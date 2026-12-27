/**
 * Round 4 of the independent check of V7 (US-A11.38, commit c8270a808). Report: docs/critics/draft-account-r4.md.
 * DEFECT tests are red on purpose. CONFIRMED tests are green. All data invented (Velowerk Sihl: Reparatur 5,3 % on 3400
 * and 3600, Handel 2,1 % on 3200 and 3000).
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { handleRest } from '../../dist/api/rest.js';
import { SETTINGS } from '../../dist/core/settings/registry.js';
import { velowerk, H1 } from './velowerk-world.mjs';

const typed = (item, net = 300_000, more = {}) => ({ ...(item === null ? {} : { itemId: item }), description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: net, taxCode: 'UST81', ...more });

function world(settings = {}) {
  const w = velowerk({}, { reparatur: ['3600'], handel: ['3000'] });
  for (const [key, value] of Object.entries(settings)) w.do('settings_set', { key, value });
  const db = w.store.db;
  const number = (id) => (id === null ? null : db.prepare('SELECT number FROM account WHERE id = ?').get(id).number);
  let n = 0;
  const t = {
    w,
    db,
    number,
    move: (item, to) => w.do('update_item', { itemId: item, patch: { revenueAccountId: to === null ? null : w.acc(to) } }),
    draft: (lines) => w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines }).document.id,
    lines: (id) => db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(id),
    stamps: (id) => t.lines(id).map((l) => number(l.written_account_id)),
    send: (id, lines) => w.do('update_document', { documentId: id, patch: { lines } }),
    kept: (id) => t.lines(id).map((l) => typed(l.item_id, l.unit_price_minor, { id: l.id })),
    booked: (id) => t.lines(id).map((l) => number(l.revenue_account_id)),
    /** The agent seat over REST, as the bridge calls it. */
    agent: (verb, input) => handleRest(verb, { workspaceId: w.workspaceId, idempotencyKey: `r4-${(n += 1)}`, ...input }, w.deps('agent')).body,
    swap: (id, item) => ({ documentId: id, ops: [{ op: 'line_set', lineId: t.lines(id)[0].id, fields: { itemId: item, description: 'Arbeit', unitPriceMinor: 300_000, taxCode: 'UST81' } }] }),
    /** Fails with what was booked when the issue went through without a word. */
    mustAsk: (id) => {
      const r = w.try('issue_invoice', { invoiceId: id });
      assert.equal(r.error, 'draft_account_changed', `issued without a question on ${r.ok ? t.booked(id) : r.error}, the half-year owes ${r.ok ? w.payable(H1) : '-'}`);
      return r.lines.map((l) => [l.position, l.draftAccount, l.itemAccount]);
    },
  };
  return t;
}

test('DEFECT 1: a rewrite that drops one of two lines of an item takes a stamp that differs from today but lies in TODAY\'S activity, and hides the one that does not', () => {
  const t = world();
  const item = t.w.item('3000');
  const id = t.draft([typed(item, 50_000)]);
  t.move(item, '3400');
  t.send(id, [...t.kept(id), typed(item, 300_000)]);
  t.move(item, '3200');
  assert.deepEqual(t.stamps(id), ['3000', '3400']);
  // The first line goes, the Reparatur line gets a new price; no ids. `find(s => s !== today)` answers 3000, which is
  // Handel like 3200, so nothing is asked. 3'100.00 net = 3'351.10 gross: 5,3 % = 177.61 as written, 70.37 as booked.
  t.send(id, [typed(item, 310_000)]);
  assert.deepEqual(t.mustAsk(id), [[1, '3400', '3200']]);
});

test('DEFECT 2: of two lines that read alike, a rewrite without ids keeps the first one\'s stamp, today\'s, and the move is not asked about', () => {
  const t = world();
  const item = t.w.item('3200');
  const id = t.draft([typed(item)]);
  t.move(item, '3400');
  t.send(id, [...t.kept(id), typed(item)]);
  t.move(item, '3200');
  assert.deepEqual(t.stamps(id), ['3200', '3400']);
  // One is dropped, nobody can say which (P1: then the stamp that differs). 3'243.00 gross: 171.88 or 68.10.
  t.send(id, [typed(item)]);
  assert.deepEqual(t.mustAsk(id), [[1, '3400', '3200']]);
});

test('DEFECT 3: a proposal pinned on a draft does not see the stamp: approved after the agent changed it, it books the other activity (setting keep)', () => {
  const t = world({ 'invoices.draft_account_change': 'keep' });
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  t.move(item, '3200');
  const card = t.agent('issue_invoice', { invoiceId: id });
  assert.equal(card.drafted, true);
  // The agent takes the item off and puts it on again: the draft reads as before, the stamp is 3200 now.
  for (const other of [t.w.item('3600'), item]) assert.equal(t.agent('document_edit', t.swap(id, other)).ok, true);
  assert.deepEqual(t.stamps(id), ['3200']);
  // At the proposal it booked 3400 (171.88). P6: the proposal is stale. Actual: approved, 3200, 68.10.
  const r = t.w.try('approve_drafted_action', { actionId: card.actionId });
  assert.equal(r.ok, false, `approved without a word, booked on ${t.booked(id)}, the half-year owes ${t.w.payable(H1)}`);
});

test('DEFECT 4: under person_only an agent gives the answer «follow» itself, by taking the item\'s new account', () => {
  const t = world({ 'masterdata.drafts': 'hint' });
  const item = t.w.item('3400');
  const id = t.draft([{ itemId: item, quantityMilli: 3000, fillFromItem: true }]);
  t.move(item, '3200');
  assert.equal(t.w.call('issue_invoice', { invoiceId: id, draftAccount: 'follow', idempotencyKey: 'r4-follow' }, 'agent').error, 'human_only');
  const { version } = t.agent('document_item_changes', { documentId: id, idempotencyKey: undefined });
  t.agent('document_item_changes_apply', { documentId: id, version });
  // The changelog: «An agent cannot answer for you unless you allow it.» Actual: the take ran at once, no person saw it.
  assert.deepEqual(t.mustAsk(id), [[1, '3400', '3200']]);
});

test('DEFECT 5: restoring the first state of a draft does not bring its stamp back when the lines read the same', () => {
  const t = world();
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  t.w.do('document_edit', t.swap(id, t.w.item('3600')));
  t.move(item, '3200');
  t.w.do('document_edit', t.swap(id, item));
  const { revisions } = t.w.do('document_history', { documentId: id, limit: 100 });
  const first = revisions.at(-1);
  assert.equal(first.act, 'create');
  t.w.do('document_restore', { documentId: id, revisionId: first.revisionId });
  // The state of the creation had 3400. `sameState` leaves the stamp out, so the restore ends before it writes anything.
  assert.deepEqual(t.mustAsk(id), [[1, '3400', '3200']]);
});

test('PINNED (was DEFECT 6): under draft_account_default_change = follow an item that GETS an account books on it without a question, and the setting says so', () => {
  const t = world({ 'invoices.draft_account_default_change': 'follow' });
  const item = t.w.do('create_item', { name: 'Schlauch ohne Konto', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81' }).item.id;
  const id = t.draft([typed(item)]);
  t.move(item, '3400');
  t.w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3400']);
  // Changed by the author, 27.12.2026: the finding was the text («the default of the issue day»), the paper accepts the
  // missing stamp. Both texts now say: the account that applies on the issue day, also when the item was given one since.
  const { description } = SETTINGS.find((s) => s.key === 'invoices.draft_account_default_change');
  assert.match(description.en, /also when its item was given an account of its own since/);
  assert.match(description['de-CH'], /auch wenn ihr Artikel inzwischen ein eigenes Konto erhalten hat/);
});

test('CONFIRMED: all 16 combinations of change, copy and default on a moved item, a free line and their copy', () => {
  for (const change of ['ask_across_activities', 'ask', 'follow', 'keep'])
    for (const copy of ['source', 'own_day'])
      for (const byDefault of ['ask', 'follow']) {
        const told = `${change} ${copy} ${byDefault}`;
        const t = world({ 'invoices.draft_account_change': change, 'invoices.draft_account_copy': copy, 'invoices.draft_account_default_change': byDefault });
        const item = t.w.item('3400');
        const id = t.draft([typed(item), typed(null, 50_000)]);
        t.move(item, '3200');
        t.w.do('settings_set', { key: 'invoices.default_revenue_account', value: '3400' });
        const twin = t.w.do('duplicate_document', { documentId: id }).document.id;
        const free = byDefault === 'ask' ? [[2, '3200', '3400']] : [];
        for (const [doc, moved] of [[id, [[1, '3400', '3200'], ...free]], [twin, copy === 'source' ? [[1, '3400', '3200'], ...free] : []]]) {
          if (change.startsWith('ask') && moved.length > 0) {
            assert.deepEqual(t.mustAsk(doc), moved, told);
            continue;
          }
          t.w.do('issue_invoice', { invoiceId: doc });
          const keeps = change === 'keep' ? new Map(moved.map((m) => [m[0], m[1]])) : new Map();
          assert.deepEqual(t.booked(doc), [keeps.get(1) ?? '3200', keeps.get(2) ?? '3400'], told);
        }
      }
});

test('CONFIRMED: an agent\'s proposal with draftAccount runs under the person who approves it; a replay by an agent answers and books nothing, a new key is refused', () => {
  const t = world();
  const item = t.w.item('3400');
  const [id, other] = [t.draft([typed(item)]), t.draft([typed(item)])];
  t.move(item, '3200');
  const card = t.agent('issue_invoice', { invoiceId: id, draftAccount: 'keep' });
  t.w.do('approve_drafted_action', { actionId: card.actionId });
  assert.deepEqual(t.booked(id), ['3400']);
  assert.equal(t.w.payable(H1), 17_188);
  assert.deepEqual(t.db.prepare("SELECT actor FROM audit_log WHERE action LIKE 'draft account%'").all().map((a) => a.actor), ['studio']);
  t.w.do('issue_invoice', { invoiceId: other, draftAccount: 'keep', idempotencyKey: 'r4-same' });
  const entries = () => t.db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  const before = entries();
  assert.equal(t.w.call('issue_invoice', { invoiceId: other, draftAccount: 'keep', idempotencyKey: 'r4-same' }, 'agent').ok, true);
  assert.equal(t.w.call('issue_invoice', { invoiceId: other, draftAccount: 'keep', idempotencyKey: 'r4-new' }, 'agent').error, 'human_only');
  assert.equal(entries(), before);
});

test('CONFIRMED: another workspace neither reads nor issues the draft', () => {
  const t = world();
  const id = t.draft([typed(t.w.item('3400'))]);
  const { workspaceId } = t.w.call('create_workspace', { name: 'Zweite Muster AG', idempotencyKey: 'r4-ws' });
  assert.equal(t.w.call('issue_invoice', { workspaceId, invoiceId: id, draftAccount: 'keep', idempotencyKey: 'r4-x' }).error, 'not_found');
});

test('CONFIRMED: a duplicate at today\'s prices, a quote edited without ids and an invoice of an order edited by id keep the stamp', () => {
  const t = world();
  const item = t.w.item('3400');
  const id = t.draft([typed(item)]);
  const quote = t.w.do('create_document', { type: 'quote', contactId: t.w.customer, lines: [typed(item)] }).document.id;
  const order = t.w.do('sales_order_create', { contactId: t.w.customer, lines: [typed(item)] }).salesOrder.id;
  t.w.do('sales_order_confirm', { salesOrderId: order });
  t.move(item, '3200');
  assert.deepEqual(t.stamps(t.w.do('duplicate_document', { documentId: id, prices: 'current' }).document.id), ['3400']);
  t.w.do('quotes_update', { quoteId: quote, patch: { lines: [typed(item, 310_000)] } });
  assert.deepEqual(t.stamps(quote), ['3400']);
  const billed = t.w.do('sales_order_invoice', { salesOrderId: order }).invoiceId;
  t.send(billed, t.kept(billed));
  assert.deepEqual(t.mustAsk(billed), [[1, '3400', '3200']]);
});

test('CONFIRMED (C1): billed hours given an item and brought back by an undo hold their service account again and follow no new default', () => {
  const t = world();
  const { w } = t;
  w.do('update_account', { accountId: w.acc('3400'), vatCodeDefault: 'UST81' });
  const projectId = w.do('project_create', { name: 'Umbau', contactId: w.customer }).project.id;
  w.do('rate_card_upsert', { scope: 'default', rateMinor: 15_000, validFrom: '2026-01-01' });
  const entry = w.do('time_log', { userId: 'u', projectId, startedAt: '2026-06-10T09:00:00.000Z', minutes: 60 }).entry.id;
  w.do('time_submit', { period: '2026-06' });
  w.do('time_approve', { entryIds: [entry] });
  const id = w.do('billing_generate_invoice', { contactId: w.customer, timeEntryIds: [entry] }).invoiceId;
  w.do('document_edit', t.swap(id, w.item('3200')));
  assert.deepEqual(t.stamps(id), ['3200']);
  w.do('document_undo', { documentId: id, revisionId: w.do('document_history', { documentId: id }).undoable });
  assert.deepEqual(t.stamps(id), ['3400']);
  w.do('settings_set', { key: 'invoices.default_revenue_account', value: '3000' });
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(t.booked(id), ['3400']);
  // 150.00 net = 162.15 gross x 5,3 % = 8.59.
  assert.equal(w.payable(H1), 859);
});
