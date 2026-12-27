// @ts-nocheck
/**
 * The paths the critic of 22.12.2026 left open (docs/critics/item-prices-c.md, "Not tested"): deals, the runs of a
 * Serie, a sale left open while the prices change under it, the day close of the Kasse, and two reversals of one
 * delivery at the same moment. Synthetic data only (invented names and amounts).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { posWorld } from '../cash/pos-support.mjs';
import { call, world as serieWorld, setSetting, serie, tick, settled, linesOf, invoiceCount } from '../recurring/w2-support.mjs';
import { SqliteStore } from '../../dist/core/store/sqlite-store.js';
import { fixedClock } from '../../dist/core/clock.js';
import { itemOnHand } from '../../dist/core/stock/shared.js';
import { AT, book, stockItem } from './so-w0-support.mjs';

const DAY = '2026-07-16';

test('deals: a new line takes the segment price per piece; stored lines and the quote made from them keep theirs', () => {
  const w = book();
  const set = (key, value) => w.must('settings_set', { key, value, idempotencyKey: w.key('set') });
  set('items.units', 'on');
  const itemId = w.must('create_item', { name: 'Mineralwasser', unit: 'piece', defaultUnitPriceMinor: 11400, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  w.must('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  w.must('update_item', { itemId, patch: { unitPrice: 'Karton' } });
  const deal = (key) => w.must('deals_create', { contactId: w.contactId, title: 'Sommerfest', lines: [{ itemId, quantityMilli: 24000 }], idempotencyKey: key }).deal;
  const old = deal('d1');
  assert.deepEqual([old.lines[0].unitPriceMinor, old.valueMinor], [950, 22800], '24 bottles at 9.50');
  const pl = w.must('price_lists_upsert', { name: 'Gastro', segment: 'Gastro', idempotencyKey: 'pl' }).priceList.id;
  w.must('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 800, validFrom: '2026-01-01', idempotencyKey: 'p' });
  w.must('contacts_tag', { contactId: w.contactId, segments: ['Gastro'], idempotencyKey: 't' });
  assert.equal(deal('d2').lines[0].unitPriceMinor, 800);
  w.must('deals_update', { dealId: old.id, patch: { title: 'Sommerfest 2026' }, idempotencyKey: 'du' });
  assert.equal(w.store.db.prepare('SELECT unit_price_minor AS p FROM deal_line WHERE deal_id = ?').get(old.id).p, 950, 'another field moves no price');
  const q = w.must('deals_to_quote', { dealId: old.id, idempotencyKey: 'dq' });
  const quoteId = q.quoteId ?? q.quote?.id ?? q.document?.id;
  assert.deepEqual(w.store.db.prepare('SELECT unit_price_minor AS p FROM document_line WHERE document_id = ?').all(quoteId).map((r) => r.p), [950]);
});

test('Serie: the template keeps its price; on the current item price a run bills the list price per piece, once', () => {
  for (const mode of ['template', 'item_current']) {
    const w = serieWorld(`px-${mode}`);
    const c = (verb, input) => {
      const r = call(w.deps, verb, { workspaceId: w.workspaceId, ...input });
      assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
      return r;
    };
    setSetting(w, 'items.units', 'on');
    const itemId = c('create_item', { name: 'Mineralwasser', unit: 'piece', defaultUnitPriceMinor: 11400, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
    c('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
    c('update_item', { itemId, patch: { unitPrice: 'Karton' } });
    setSetting(w, 'recurring.item_price', mode);
    const s = serie(w, { anchorDate: '2026-07-01', lines: [{ itemId, description: 'Mineralwasser', quantityMilli: 1000, unitPriceMinor: 970, taxCode: 'UST81' }] });
    const last = () => linesOf(w, settled(w, s.id).at(-1).document_id)[0].unit_price_minor;
    tick(w, DAY);
    assert.equal(last(), mode === 'template' ? 970 : 950, mode);
    const pl = c('price_lists_upsert', { name: 'Gastro', segment: 'Gastro', idempotencyKey: 'pl' }).priceList.id;
    c('price_lists_set_price', { priceListId: pl, itemId, priceMinor: 800, validFrom: '2026-01-01', idempotencyKey: 'p' });
    c('contacts_tag', { contactId: w.contactId, segments: ['Gastro'], idempotencyKey: 't' });
    tick(w, '2026-08-01');
    assert.equal(last(), mode === 'template' ? 970 : 800, mode);
    const n = invoiceCount(w);
    tick(w, '2026-08-01');
    assert.equal(invoiceCount(w), n, 'a second run of the day bills nothing more');
  }
});

/** A till with an item per box, units on. The build before the repair (S3) asked 123.23 for one piece. */
function till() {
  const t = posWorld('Kiosk am Bach GmbH');
  const must = (verb, input) => {
    const r = t.c(verb, input);
    assert.equal(r.ok, true, `${verb}: ${JSON.stringify(r)}`);
    return r;
  };
  t.set('items.units', 'on');
  t.set('pos.price_source', 'resolver');
  const itemId = must('create_item', { name: 'Mineralwasser', unit: 'piece', defaultUnitPriceMinor: 11400, defaultTaxCode: 'UST81', idempotencyKey: 'i' }).item.id;
  must('item_unit_set', { itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
  must('update_item', { itemId, patch: { unitPrice: 'Karton' } });
  return { ...t, must, itemId };
}

test('a sale left open during the update: paid at the old total it is refused or gives change, never booked at the box price', () => {
  const t = till();
  const post = (tender, amountMinor, idempotencyKey) => t.c('pos_sale_post', { lines: [{ itemId: t.itemId }], tenders: [{ tender, amountMinor }], idempotencyKey });
  const before = t.count('journal_entry');
  const card = post('card', 12323, 'open-1');
  assert.equal(card.ok, false, 'a card cannot pay more than the sale');
  assert.equal(t.count('journal_entry'), before, 'nothing booked');
  const ok = post('card', 1027, 'open-1');
  assert.equal(ok.sale?.totalMinor, 1027, 'the same key pays the right total afterwards');
  assert.deepEqual(post('card', 1027, 'open-1'), ok);
  assert.equal(t.count('journal_entry'), before + 1);
});

test('the day close adds up: sales, a storno and the counted cash, to the Rappen', () => {
  const t = till();
  const cash = (quantity, totalMinor, key) => t.must('pos_sale_post', { lines: [{ itemId: t.itemId, quantity }], tenders: [{ tender: 'cash', amountMinor: totalMinor }], idempotencyKey: key }).sale;
  const asks = (quantity) => t.c('pos_sale_post', { lines: [{ itemId: t.itemId, quantity }], tenders: [{ tender: 'card', amountMinor: 1 }], idempotencyKey: `ask-${quantity}` }).totalMinor;
  const one = asks(1);
  const three = asks(3);
  assert.deepEqual([one, three], [1027, 3081]);
  const a = cash(1, 1030, 'a');
  const b = cash(3, 3085, 'b');
  t.must('pos_sale_void', { saleId: a.saleId, reason: 'falsch getippt', idempotencyKey: 'v' });
  const kasse = t.deps.store.db
    .prepare("SELECT COALESCE(SUM(l.debit_minor), 0) - COALESCE(SUM(l.credit_minor), 0) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ? AND a.number = '1000'")
    .get(t.workspaceId).n;
  assert.deepEqual([b.totalMinor, kasse], [3081, 3081], 'the storno took its cash back out');
  const close = t.must('close_cash_day', { day: DAY, countedMinor: kasse, idempotencyKey: 'z' });
  const z = t.must('cash_z_report', { zNumber: close.zNumber });
  const report = z.report ?? z.zReport ?? z;
  assert.deepEqual([report.expectedMinor, report.countedMinor, report.differenceMinor], [kasse, kasse, 0], JSON.stringify(z));
  const net = t.deps.store.db.prepare('SELECT SUM(l.debit_minor) - SUM(l.credit_minor) AS n FROM journal_line l JOIN account a ON a.id = l.account_id WHERE a.workspace_id = ?').get(t.workspaceId).n;
  assert.equal(net, 0);
});

test('two processes reverse one delivery at the same moment: one does it, the pieces come back once', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-two-reversals-'));
  try {
    const path = join(dir, 'book.db');
    const store = new SqliteStore({ location: path, clock: fixedClock(AT) });
    const w = book({ store });
    w.must('settings_set', { key: 'items.units', value: 'on', idempotencyKey: w.key('set') });
    const s = stockItem(w, 60);
    w.store.db.prepare("UPDATE item SET unit = 'piece' WHERE id = ?").run(s.itemId);
    w.must('item_unit_set', { itemId: s.itemId, unit: 'Karton', num: 12, den: 1, idempotencyKey: 'u' });
    const o = w.must('sales_order_create', { contactId: w.contactId, lines: [{ itemId: s.itemId, quantityMilli: 2000, unit: 'Karton', unitPriceMinor: 60000 }], idempotencyKey: 'o' }).salesOrder.id;
    w.must('sales_order_confirm', { salesOrderId: o, idempotencyKey: 'ok' });
    const note = w.must('delivery_note_create', { salesOrderId: o, locationId: s.locationId, idempotencyKey: 'n' }).deliveryNote.id;
    w.must('delivery_note_issue', { deliveryNoteId: note, idempotencyKey: 'ni' });
    assert.equal(itemOnHand(w.ctx, s.itemId), 36);
    const dist = fileURLToPath(new URL('../../dist/', import.meta.url));
    const child = (key, start) =>
      new Promise((resolve, reject) => {
        const code = `
          import { SqliteStore } from ${JSON.stringify(`file://${dist}core/store/sqlite-store.js`)};
          import { fixedClock } from ${JSON.stringify(`file://${dist}core/clock.js`)};
          import { getAction } from ${JSON.stringify(`file://${dist}api/registry.js`)};
          const clock = fixedClock(${JSON.stringify(AT)});
          const store = new SqliteStore({ location: ${JSON.stringify(path)}, clock });
          let n = 0;
          const ids = { next: (p) => p + '_' + ${JSON.stringify(key)} + '_' + (n += 1) };
          while (Date.now() < ${start}) {}
          const r = getAction('delivery_note_reverse').run({ store, clock, ids, actor: 'user_1' }, { workspaceId: ${JSON.stringify(w.workspaceId)}, deliveryNoteId: ${JSON.stringify(note)}, reason: 'Storno', idempotencyKey: ${JSON.stringify(key)} });
          console.log(JSON.stringify({ ok: r.ok, error: r.error }));`;
        const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
        let out = '';
        p.stdout.on('data', (d) => (out += d));
        p.on('error', reject);
        p.on('exit', () => resolve(JSON.parse(out)));
      });
    const start = Date.now() + 2500;
    const both = await Promise.all([child('eins', start), child('zwei', start)]);
    assert.equal(both.filter((r) => r.ok).length, 1, JSON.stringify(both));
    assert.match(both.find((r) => !r.ok).error, /^(already_cancelled|invalid_transition)$/, JSON.stringify(both));
    assert.equal(itemOnHand(w.ctx, s.itemId), 60, 'every piece once');
    assert.equal(store.db.prepare('SELECT delivered_qty AS n FROM so_line WHERE sales_order_id = ?').get(o).n, 0);
    store.close?.();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
