// @ts-nocheck
/**
 * Two REAL processes on one book file (the Studio and an agent). Each has read the order before the other writes. What
 * leaves the shelf is never more than what was ordered, and nothing is billed that was taken back or cancelled.
 *
 * Found 23.12.2026: two Lieferscheine of 6 and 3 for an order of 6, issued at the same time, delivered 9. Every quantity
 * was judged before the write lock. All data invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { systemIdGen } from '../../dist/core/ids.js';
import { getAction } from '../../dist/api/registry.js';
import { w0World } from '../retainers/w0-support.mjs';
import { stockItem } from './so-w0-support.mjs';

const NOW = '2026-07-16T09:00:00.000Z';
const CHILD = fileURLToPath(new URL('./delivery-race.child.mjs', import.meta.url));

/** An order of six boxes on the shelf, in a book file two processes can open. */
function book(policy = 'delivered') {
  const dir = mkdtempSync(join(tmpdir(), 'till-delivery-'));
  const location = join(dir, 'book.db');
  const base = w0World({ tag: 'race', store: new SqliteStore({ location, clock: { now: () => NOW } }), ids: systemIdGen });
  const { store, workspaceId } = base;
  const must = (verb, input) => {
    const r = getAction(verb).run({ ...base.ctx, origin: undefined }, { workspaceId, ...input });
    assert.ok(r.ok, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  let n = 0;
  const w = { ...base, must, key: (p) => `${p}${(n += 1)}` };
  store.db.prepare("UPDATE account SET vat_code_default = 'UST81' WHERE workspace_id = ? AND number = '3200'").run(workspaceId);
  must('settings_set', { key: 'sales_orders.invoicing_policy', value: policy, idempotencyKey: 'st' });
  const item = stockItem(w, 100, 'Mineral');
  const { salesOrder } = must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: item.itemId, quantityMilli: 6000, unitPriceMinor: 9000, taxCode: 'UST81' }], idempotencyKey: 'so' });
  must('sales_order_confirm', { salesOrderId: salesOrder.id, idempotencyKey: 'ok' });
  const soLineId = store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(salesOrder.id).id;
  const note = (qty) => must('delivery_note_create', { salesOrderId: salesOrder.id, locationId: item.locationId, lines: [{ soLineId, qty }], idempotencyKey: `n${qty}` }).deliveryNote.id;
  const line = () => store.db.prepare('SELECT qty, delivered_qty AS delivered FROM so_line WHERE id = ?').get(soLineId);
  const billed = () => store.db.prepare("SELECT COALESCE(SUM(l.quantity_milli), 0) AS n FROM document_line l JOIN document d ON d.id = l.document_id WHERE d.type = 'invoice' AND d.status <> 'cancelled'").get().n;
  const close = () => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return { must, orderId: salesOrder.id, soLineId, note, line, billed, close, location, workspaceId };
}

/** Both calls stand in front of the lock, then the first writes, then the second. */
async function both(b, first, second) {
  const start = ([verb, input]) => {
    const child = spawn(process.execPath, [CHILD, JSON.stringify({ location: b.location, workspaceId: b.workspaceId, now: NOW, verb, input })], { stdio: ['pipe', 'pipe', 'inherit'] });
    let out = '';
    let seen;
    const ready = new Promise((r) => (seen = r));
    child.stdout.on('data', (x) => {
      out += x;
      if (out.includes('ready\n')) seen();
    });
    const done = new Promise((r) => child.on('close', () => r(JSON.parse(out.split('\n')[1]))));
    child.stdin.on('error', () => {});
    return { ready, done, go: () => (child.stdin.write('g'), child.stdin.end(), done) };
  };
  const [a, c] = [start(first), start(second)];
  await Promise.all([a.ready, c.ready]);
  return [await a.go(), await c.go()];
}

const issue = (id) => ['delivery_note_issue', { deliveryNoteId: id, idempotencyKey: `i-${id}` }];
const reverse = (id, key = 'r') => ['delivery_note_reverse', { deliveryNoteId: id, reason: 'Nicht abgeholt', idempotencyKey: `${key}-${id}` }];

test('two processes issue two Lieferscheine of one order: never more than was ordered', async () => {
  for (const swap of [false, true]) {
    const b = book();
    try {
      const calls = [issue(b.note(6000)), issue(b.note(3000))];
      const [one, two] = await both(b, ...(swap ? calls.reverse() : calls));
      assert.equal(one.ok, true);
      // A whole delivery closes the order for the next one; a part of it leaves too little.
      assert.deepEqual([two.ok, two.error], [false, swap ? 'over_delivery' : 'invalid_transition']);
      assert.equal(b.line().delivered, swap ? 3000 : 6000);
    } finally {
      b.close();
    }
  }
});

test('one Lieferschein issued twice, or reversed twice, at once moves the goods once', async () => {
  const b = book();
  try {
    const id = b.note(6000);
    const [one, two] = await both(b, issue(id), ['delivery_note_issue', { deliveryNoteId: id, idempotencyKey: 'other' }]);
    assert.deepEqual([one.ok, two.ok, two.error], [true, false, 'invalid_transition']);
    assert.equal(b.line().delivered, 6000);
    const [back, again] = await both(b, reverse(id), reverse(id, 's'));
    assert.deepEqual([back.ok, again.ok, again.error], [true, false, 'invalid_transition']);
    assert.equal(b.line().delivered, 0);
  } finally {
    b.close();
  }
});

test('an order is not cancelled while its goods leave, and no goods leave a cancelled order', async () => {
  for (const cancelFirst of [false, true]) {
    const b = book();
    try {
      const cancel = ['sales_order_cancel', { salesOrderId: b.orderId, idempotencyKey: 'c' }];
      const calls = [issue(b.note(6000)), cancel];
      const [one, two] = await both(b, ...(cancelFirst ? calls.reverse() : calls));
      assert.equal(one.ok, true);
      assert.deepEqual([two.ok, two.error], [false, cancelFirst ? 'invalid_transition' : 'has_deliveries']);
      assert.equal(b.line().delivered, cancelFirst ? 0 : 6000);
    } finally {
      b.close();
    }
  }
});

test('the rest is struck beside a delivery: the order never ends below what was delivered', async () => {
  const b = book();
  try {
    b.must(...issue(b.note(2000)));
    const strike = ['sales_order_close_remainder', { salesOrderId: b.orderId, reason: 'Ausverkauft', idempotencyKey: 'x' }];
    await both(b, issue(b.note(4000)), strike);
    const { qty, delivered } = b.line();
    assert.deepEqual([qty, delivered], [6000, 6000]);
  } finally {
    b.close();
  }
});

test('two processes invoice one order: it is billed once', async () => {
  for (const policy of ['ordered', 'delivered']) {
    const b = book(policy);
    try {
      if (policy === 'delivered') b.must(...issue(b.note(6000)));
      const bill = (key) => ['sales_order_invoice', { salesOrderId: b.orderId, idempotencyKey: key }];
      const [one, two] = await both(b, bill('a'), bill('b'));
      assert.deepEqual([one.ok, two.ok, two.error], [true, false, 'nothing_to_invoice']);
      assert.equal(b.billed(), 6000);
    } finally {
      b.close();
    }
  }
});

test('goods are taken back while their invoice is issued: one of the two is refused', async () => {
  for (const reverseFirst of [false, true]) {
    const b = book();
    try {
      const id = b.note(6000);
      b.must(...issue(id));
      const { invoiceId } = b.must('sales_order_invoice', { salesOrderId: b.orderId, idempotencyKey: 'inv' });
      const calls = [['issue_invoice', { invoiceId, idempotencyKey: 'ii' }], reverse(id)];
      const [one, two] = await both(b, ...(reverseFirst ? calls.reverse() : calls));
      assert.equal(one.ok, true, JSON.stringify(one));
      assert.deepEqual([two.ok, two.error], [false, reverseFirst ? 'exceeds_order' : 'already_invoiced']);
    } finally {
      b.close();
    }
  }
});
