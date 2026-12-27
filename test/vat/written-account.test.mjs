/**
 * The account a line was written with (`written_account_id`, US-A11.38, paper «V7 again»): who writes it, what a rewrite, a
 * copy, a take and billed hours do with it, the three settings, and lines from before the column.
 * Invented data only: Velowerk Sihl (Saldo, Reparatur 5,3 % on 3400 and 3600, Handel 2,1 % on 3200) does not exist.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { velowerk, H1 } from './velowerk-world.mjs';

const typed = (item, net = 300_000, more = {}) => ({ ...(item === null ? {} : { itemId: item }), description: 'Arbeit', quantityMilli: 1000, unitPriceMinor: net, taxCode: 'UST81', ...more });

function world(settings = {}) {
  const w = velowerk({}, { reparatur: ['3600'] });
  for (const [key, value] of Object.entries(settings)) w.do('settings_set', { key, value });
  const db = w.store.db;
  const number = (id) => (id === null ? null : db.prepare('SELECT number FROM account WHERE id = ?').get(id).number);
  return {
    w,
    db,
    move: (item, to) => w.do('update_item', { itemId: item, patch: { revenueAccountId: to === null ? null : w.acc(to) } }),
    draft: (lines) => w.do('create_document', { type: 'invoice', contactId: w.customer, supplyDate: '2026-05-17', lines }).document.id,
    lines: (id) => db.prepare('SELECT * FROM document_line WHERE document_id = ? ORDER BY position').all(id),
    stamps: (id) => db.prepare('SELECT written_account_id AS a FROM document_line WHERE document_id = ? ORDER BY position').all(id).map((l) => number(l.a)),
    orderStamps: (id) => db.prepare('SELECT written_account_id AS a FROM so_line WHERE sales_order_id = ? ORDER BY sort').all(id).map((l) => number(l.a)),
    send: (id, lines) => w.do('update_document', { documentId: id, patch: { lines } }),
    forget: (id) => db.prepare('UPDATE document_line SET written_account_id = NULL WHERE document_id = ?').run(id),
    booked: (id) => w.journal(db.prepare('SELECT posted_entry_id AS e FROM document WHERE id = ?').get(id).e).filter((l) => l.startsWith('3')),
    asks: (id) => {
      const r = w.try('issue_preview', { documentId: id });
      if (r.ok && r.issuable) return [];
      const refusal = r.ok ? r.refusals[0] : r;
      assert.equal(refusal.error, 'draft_account_changed', JSON.stringify(refusal));
      return refusal.lines.map((l) => [l.position, l.draftAccount, l.itemAccount]);
    },
  };
}

test('GUARD: written_account_id is written in the line writer and in writtenAccount.ts, nowhere else under src/', () => {
  const root = new URL('../../src/', import.meta.url).pathname;
  const files = readdirSync(root, { recursive: true }).filter((f) => f.endsWith('.ts'));
  const writers = {};
  for (const f of files) {
    const text = readFileSync(join(root, f), 'utf8');
    // Every SQL text of the file: an INSERT that names the column, an UPDATE that sets it; and the line writer's own map.
    const found = [...text.matchAll(/(?:INSERT INTO\s+\w+(?:\$\{[^}]*\}|[^`'])*?written_account_id|UPDATE\s+\w+\s+SET[^`']*?written_account_id\s*=|next\.set\('written_account_id')/g)];
    if (found.length > 0) writers[f] = found.length;
  }
  assert.deepEqual(writers, {
    // The two INSERTs, and a kept line: another item, or the stamp the rewrite decided.
    'core/sales/lineWriter.ts': 4,
    // Billed hours and fees, the take, a restored state.
    'core/sales/writtenAccount.ts': 3,
  });
});

test('a new line holds the account it would book on that moment: its item\'s, the default for an item without one and for a free line', () => {
  const { w, draft, stamps } = world();
  const bare = w.do('create_item', { name: 'Schlauch ohne Konto', defaultUnitPriceMinor: 1000, defaultTaxCode: 'UST81' }).item.id;
  const id = draft([typed(w.item('3400')), typed(bare), typed(null)]);
  assert.deepEqual(stamps(id), ['3400', '3200', '3200']);
  assert.equal(JSON.stringify(w.do('get_document', { documentId: id })).includes('rittenAccount'), false, 'it is no field of the document');
});

test('P1: two stamps of one item, the item moved back, a rewrite without ids that drops one line: the line asks, never 79.45 for 183.23 without a word', () => {
  const { w, draft, send, lines, move, stamps, asks } = world();
  const item = w.item('3200');
  const id = draft([typed(item), typed(null, 50_000)]);
  move(item, '3400');
  send(id, [...lines(id).map((l) => typed(l.item_id, l.unit_price_minor, { id: l.id })), typed(item, 200_000)]);
  assert.deepEqual(stamps(id), ['3200', '3200', '3400']);
  move(item, '3200');
  send(id, [typed(item, 310_000), typed(null, 60_000)]);
  assert.deepEqual(stamps(id), ['3400', '3200']);
  assert.deepEqual(asks(id), [[1, '3400', '3200']]);
});

test('a rewrite without ids keeps each stamp by place while the item has as many lines; a stamp sent by a caller is refused or ignored, never stored', () => {
  const { w, draft, send, lines, move, stamps } = world();
  const item = w.item('3200');
  const id = draft([typed(item)]);
  move(item, '3400');
  send(id, [typed(item, 300_000, { id: lines(id)[0].id }), typed(item, 100_000)]);
  send(id, [typed(item, 310_000), typed(item, 110_000)]);
  assert.deepEqual(stamps(id), ['3200', '3400']);
  const r = w.try('update_document', { documentId: id, patch: { lines: [typed(item, 320_000, { writtenAccountId: w.acc('3600') })] } });
  assert.equal(r.ok, false);
  assert.deepEqual(stamps(id), ['3200', '3400']);
});

test('point 4: a draft from before the column stays without for its old lines, with ids and without; a line of another item added later gets one', () => {
  const { w, draft, send, lines, move, stamps, asks, forget } = world();
  const [a, b] = [w.item('3400'), w.item('3600')];
  const id = draft([typed(a)]);
  forget(id);
  send(id, [typed(a, 310_000, { id: lines(id)[0].id }), typed(b)]);
  assert.deepEqual(stamps(id), [null, '3600']);
  send(id, [typed(a, 320_000), typed(b, 320_000)]);
  assert.deepEqual(stamps(id), [null, '3600']);
  move(a, '3200');
  move(b, '3200');
  assert.deepEqual(asks(id), [[2, '3600', '3200']], 'the old line books on the account of today, as before');
});

test('the column alone is no change of a draft: a stamp that differs raises no version and is no difference to undo', () => {
  const { w, db, draft, send, lines, forget } = world();
  const id = draft([typed(w.item('3400'))]);
  const version = () => db.prepare('SELECT draft_version AS v FROM document WHERE id = ?').get(id).v;
  const same = () => send(id, [typed(w.item('3400'), 300_000, { id: lines(id)[0].id })]);
  same();
  const before = version();
  forget(id);
  same();
  assert.equal(version(), before);
});

test('an undo and a restore bring the stamp back with the state', () => {
  const { w, draft, lines, move, stamps, asks } = world();
  const item = w.item('3400');
  const id = draft([typed(item), typed(null, 50_000)]);
  w.do('document_edit', { documentId: id, ops: [{ op: 'line_set', lineId: lines(id)[0].id, fields: { itemId: w.item('3200') } }] });
  assert.deepEqual(stamps(id), ['3200', '3200']);
  move(item, '3200');
  w.do('document_undo', { documentId: id, revisionId: w.do('document_history', { documentId: id }).undoable });
  assert.deepEqual(stamps(id), ['3400', '3200']);
  assert.deepEqual(asks(id), [[1, '3400', '3200']]);
});

test('another currency keeps the stamp: it is no price', () => {
  const { w, draft, stamps, move } = world();
  const item = w.item('3400');
  const id = draft([typed(item)]);
  move(item, '3200');
  w.do('update_document', { documentId: id, patch: { currency: 'EUR' } });
  assert.deepEqual(stamps(id), ['3400']);
});

for (const [mode, expected] of [['source', '3400'], ['own_day', '3200']]) {
  test(`copies under ${mode}: duplicate, revised quote, quote to invoice, quote to order, order to invoice, duplicated order`, () => {
    const { w, draft, move, stamps, orderStamps } = world({ 'invoices.draft_account_copy': mode });
    const item = w.item('3400');
    const quote = (accept) => {
      const id = w.do('create_document', { type: 'quote', contactId: w.customer, supplyDate: '2026-05-17', lines: [typed(item)] }).document.id;
      for (const to of ['issued', 'sent']) w.do('transition_document', { documentId: id, to });
      if (accept) w.do('quotes_accept', { quoteId: id });
      return id;
    };
    const [toRevise, toInvoice, toOrder] = [quote(false), quote(true), quote(true)];
    const order = w.do('sales_order_create', { contactId: w.customer, lines: [typed(item)] }).salesOrder.id;
    const id = draft([typed(item)]);
    assert.deepEqual(orderStamps(order), ['3400']);
    move(item, '3200');
    assert.deepEqual(stamps(w.do('duplicate_document', { documentId: id }).document.id), [expected]);
    const revised = w.do('quotes_revise', { quoteId: toRevise });
    assert.deepEqual(stamps((revised.document ?? revised.quote).id), [expected]);
    assert.deepEqual(stamps(w.do('convert_document', { documentId: toInvoice, toType: 'invoice' }).document.id), [expected]);
    const made = w.do('sales_order_from_quote', { quoteId: toOrder }).salesOrder.id;
    assert.deepEqual(orderStamps(made), [expected]);
    assert.deepEqual(orderStamps(w.do('sales_order_duplicate', { salesOrderId: order }).salesOrder.id), [expected]);
    w.do('sales_order_confirm', { salesOrderId: order });
    assert.deepEqual(stamps(w.do('sales_order_invoice', { salesOrderId: order }).invoiceId), [expected]);
  });
}

test('C2: a copy of an issued invoice means what the invoice booked, so an answer once given is not asked again', () => {
  const { w, draft, move, stamps, asks } = world();
  const item = w.item('3400');
  const id = draft([typed(item)]);
  move(item, '3200');
  w.do('issue_invoice', { invoiceId: id, draftAccount: 'follow' });
  const copy = w.do('duplicate_document', { documentId: id }).document.id;
  assert.deepEqual(stamps(copy), ['3200']);
  assert.deepEqual(asks(copy), []);
});

test('an order from before the column gives its invoice none, and nothing is asked', () => {
  const { w, db, move, stamps, asks } = world();
  const item = w.item('3400');
  const order = w.do('sales_order_create', { contactId: w.customer, lines: [typed(item)] }).salesOrder.id;
  db.prepare('UPDATE so_line SET written_account_id = NULL WHERE sales_order_id = ?').run(order);
  w.do('sales_order_confirm', { salesOrderId: order });
  move(item, '3200');
  const id = w.do('sales_order_invoice', { salesOrderId: order }).invoiceId;
  assert.deepEqual(stamps(id), [null]);
  assert.deepEqual(asks(id), []);
});

test('P2: the edit of a draft order carries the stamp by id and by place, and another item gets its own', () => {
  const { w, db, move, orderStamps } = world();
  const [a, b] = [w.item('3400'), w.item('3600')];
  const order = w.do('sales_order_create', { contactId: w.customer, lines: [typed(a), typed(b)] }).salesOrder.id;
  const ids = () => db.prepare('SELECT id FROM so_line WHERE sales_order_id = ? ORDER BY sort').all(order).map((l) => l.id);
  move(a, '3200');
  w.do('sales_order_update', { salesOrderId: order, lines: [{ soLineId: ids()[0], quantityMilli: 2000 }, { soLineId: ids()[1], itemId: a, description: 'Arbeit', unitPriceMinor: 300_000, taxCode: 'UST81' }] });
  // The second line changed its item from b to a while a is on 3200: its own day.
  assert.deepEqual(orderStamps(order), ['3400', '3200']);
  w.do('sales_order_update', { salesOrderId: order, lines: [typed(a, 310_000), typed(a, 320_000)] });
  assert.deepEqual(orderStamps(order), ['3400', '3200']);
});

test('C1: billed hours book their service account and ask nothing; a rebilled hours line survives a rewrite without a new stamp', () => {
  const { w, lines, send, stamps, asks, booked } = world();
  w.do('update_account', { accountId: w.acc('3400'), vatCodeDefault: 'UST81' });
  const projectId = w.do('project_create', { name: 'Umbau', contactId: w.customer }).project.id;
  w.do('rate_card_upsert', { scope: 'default', rateMinor: 15_000, validFrom: '2026-01-01' });
  const entry = w.do('time_log', { userId: 'u', projectId, startedAt: '2026-06-10T09:00:00.000Z', minutes: 60 }).entry.id;
  w.do('time_submit', { period: '2026-06' });
  w.do('time_approve', { entryIds: [entry] });
  const id = w.do('billing_generate_invoice', { contactId: w.customer, timeEntryIds: [entry] }).invoiceId;
  assert.deepEqual(stamps(id), ['3400'], 'the override, not the default 3200');
  const [line] = lines(id);
  send(id, [{ id: line.id, description: 'Stunden Juni', quantityMilli: line.quantity_milli, unitPriceMinor: line.unit_price_minor, taxCode: 'UST81' }]);
  assert.deepEqual(stamps(id), ['3400']);
  assert.deepEqual(asks(id), []);
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(booked(id), ['3400 -15000 UST81']);
});

test('invoices.draft_account_default_change: ask treats a new default as a move, for a free line too; follow gives such lines no stamp', () => {
  for (const [value, stamp, question] of [['ask', '3200', [[2, '3200', '3400']]], ['follow', null, []]]) {
    const { w, draft, stamps, asks } = world({ 'invoices.draft_account_default_change': value });
    const id = draft([typed(w.item('3400')), typed(null, 50_000)]);
    assert.deepEqual(stamps(id), ['3400', stamp], value);
    w.do('settings_set', { key: 'invoices.default_revenue_account', value: '3400' });
    assert.deepEqual(asks(id), question, value);
  }
});

test('invoices.draft_account_agent_answer: an agent seat that answers is refused human_only, books nothing, and may still issue where nothing is asked', () => {
  const { w, db, draft, move, booked } = world();
  const item = w.item('3400');
  const id = draft([typed(item)]);
  const quiet = draft([typed(w.item('3600'))]);
  move(item, '3200');
  const before = db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n;
  for (const [verb, input] of [['issue_invoice', { invoiceId: id }], ['transition_document', { documentId: id, to: 'issued' }]]) {
    const r = w.call(verb, { ...input, draftAccount: 'keep', idempotencyKey: `agent-${verb}` }, 'agent');
    assert.deepEqual([r.ok, r.error, r.field], [false, 'human_only', 'draftAccount'], verb);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM journal_entry').get().n, before);
  assert.equal(w.call('issue_invoice', { invoiceId: quiet, idempotencyKey: 'agent-quiet' }, 'agent').ok, true);
  assert.deepEqual(booked(quiet), ['3600 -300000 UST81']);
  assert.equal(w.payable(H1), 17_188);
});

test('a credit note\'s lines hold no account of their own', () => {
  const { w, draft, stamps } = world();
  const id = draft([typed(w.item('3400'))]);
  w.do('issue_invoice', { invoiceId: id });
  assert.deepEqual(stamps(w.do('create_credit_note', { fromInvoiceId: id }).document.id), [null]);
});
