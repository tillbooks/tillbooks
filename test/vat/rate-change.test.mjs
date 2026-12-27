/** A05 US-A05.7 (`vat-change`): what a new VAT rate touches in open work. The rate and the day here are invented. */
import test from 'node:test';
import assert from 'node:assert/strict';

import { getAction } from '../../dist/api/registry.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';
import { book as orderBook, confirmedOrder, deliver, lineRows, stockItem } from '../sales/so-w0-support.mjs';

const DAY = '2030-01-01';
let n = 0;

function book() {
  const deps = freshDeps();
  deps.actor = 'studio';
  const first = mintWorkspace(deps, 'Muster Beratung AG', `rc-${(n += 1)}`).workspaceId;
  const run = (name, input = {}, workspaceId = first) => getAction(name).run(deps, { workspaceId, idempotencyKey: `rc-key-${(n += 1)}`, ...input });
  const must = (name, input, workspaceId) => {
    const r = run(name, input, workspaceId);
    assert.equal(r.ok, true, `${name}: ${JSON.stringify(r)}`);
    return r;
  };
  must('vat_seed_defaults');
  must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST' });
  const contactId = must('create_contact', { kind: 'company', name: 'Kundin Muster', partyRole: 'customer', lang: 'de-CH', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' } }).contact.id;
  const line = (more = {}) => ({ description: 'Beratung', quantityMilli: 1000, unitPriceMinor: 100000, taxCode: 'UST81', ...more });
  const doc = (type, line1, more = {}) => must('create_document', { type, contactId, lines: [line1], ...more }).document.id;
  const check = (input = {}) => must('vat_rate_change', { effectiveFrom: DAY, normalBp: 850, ...input });
  return { deps, workspaceId: first, run, must, contactId, line, doc, check };
}

const of = (r, id) => r.rows.filter((row) => row.id === id);

test('US-A05.7: a line is sorted by its Leistungsdatum, and one without a date is said to have none', () => {
  const b = book();
  const after = b.doc('quote', b.line({ supplyDate: '2030-02-01' }));
  const before = b.doc('quote', b.line({ supplyDate: '2029-12-31' }));
  const onTheDay = b.doc('quote', b.line({ supplyDate: DAY }));
  const undated = b.doc('quote', b.line());
  const spans = b.doc('quote', b.line({ supplyDate: '2029-07-01', supplyPeriodEnd: '2030-06-30' }));
  const r = b.check();
  assert.deepEqual(of(r, before), []);
  assert.deepEqual([after, onTheDay, undated, spans].map((id) => of(r, id)[0]?.reason), ['from_change', 'from_change', 'no_date', 'spans']);
  const row = of(r, after)[0];
  assert.deepEqual(
    [row.oldRateBp, row.newRateBp, row.netMinor, row.taxDifferenceMinor, row.currency, row.contactName],
    [810, 850, 100000, 400, 'CHF', 'Kundin Muster'],
  );
  assert.equal(of(r, spans)[0].taxDifferenceMinor, null, 'the split of a period is not in the books');
  assert.deepEqual([of(r, spans)[0].from, of(r, spans)[0].to], ['2029-07-01', '2030-06-30']);
  assert.equal(r.counts.quote, 4);
  assert.equal(r.change.inForceTable, false);
});

test('US-A05.7: only a code whose rate moves is listed', () => {
  const b = book();
  const mixed = b.must('create_document', {
    type: 'quote', contactId: b.contactId,
    lines: [b.line(), b.line({ unitPriceMinor: 50000 }), b.line({ taxCode: 'UST26' }), b.line({ taxCode: 'AUSLAND0' })],
  }).document.id;
  const normal = of(b.check(), mixed);
  assert.deepEqual(normal.map((x) => [x.taxCode, x.netMinor]), [['UST81', 150000]]);
  const both = of(b.check({ reducedBp: 270 }), mixed);
  assert.deepEqual(both.map((x) => [x.taxCode, x.oldRateBp, x.newRateBp]), [['UST81', 810, 850], ['UST26', 260, 270]]);
  assert.equal(b.check({ normalBp: 810 }).total, 0, 'the same rate changes nothing');
});

test('US-A05.7: an invoice is listed by its own dates only, less what a Gutschrift took back', () => {
  const b = book();
  const draft = b.doc('invoice', b.line());
  const ahead = b.doc('invoice', b.line({ supplyDate: '2030-03-01' }));
  b.must('issue_invoice', { invoiceId: ahead });
  const r = b.check();
  assert.deepEqual(of(r, draft), [], 'a draft without a date takes the day it is issued');
  assert.equal(of(r, ahead)[0].reason, 'from_change');
  assert.equal(of(r, ahead)[0].status, 'issued');
  const credit = b.must('create_credit_note', { fromInvoiceId: ahead });
  assert.equal(of(b.check(), ahead).length, 1, 'a draft Gutschrift takes nothing back');
  b.must('issue_credit_note', { creditNoteId: credit.document.id });
  assert.deepEqual(of(b.check(), ahead), []);
});

test('US-A05.7: an order counts what is neither invoiced, shipped nor cancelled, by the period of its own line', () => {
  const b = book();
  const make = (line, more = {}) => b.must('sales_order_create', { contactId: b.contactId, lines: [line], ...more }).salesOrder.id;
  const order = make(b.line({ quantityMilli: 3000 }));
  const shape = (id) => of(b.check(), id).map((x) => [x.kind, x.reason, x.netMinor]);
  assert.deepEqual(shape(order), [['sales_order', 'no_date', 300000]]);
  const long = make(b.line({ supplyDate: '2029-07-01', supplyPeriodEnd: '2030-06-30' }));
  assert.deepEqual(of(b.check(), long).map((x) => [x.reason, x.from, x.to, x.taxDifferenceMinor]), [['spans', '2029-07-01', '2030-06-30', null]]);
  assert.deepEqual(shape(make(b.line(), { supplyDate: '2029-12-31' })), [], 'the Leistungsdatum of the whole order');
  assert.deepEqual(shape(make(b.line(), { supplyDate: DAY })), [['sales_order', 'from_change', 100000]]);
  b.must('sales_order_confirm', { salesOrderId: order });
  const soLineId = b.deps.store.db.prepare('SELECT id FROM so_line WHERE sales_order_id = ?').get(order).id;
  b.must('sales_order_invoice', { salesOrderId: order, lines: [{ soLineId, quantityMilli: 1000 }] });
  assert.deepEqual(shape(order), [['sales_order', 'no_date', 200000]], 'one of three is invoiced');
  b.must('sales_order_invoice', { salesOrderId: order });
  assert.deepEqual(shape(order), []);
  b.must('sales_order_cancel', { salesOrderId: long });
  assert.deepEqual(shape(long), []);
  // The document of kind order (A10) is another record and says so.
  assert.deepEqual(shape(b.doc('order', b.line())), [['order', 'no_date', 100000]]);
});

test('US-A05.7: what went out before the day is not listed', () => {
  const w = orderBook();
  const goods = stockItem(w, 10);
  const order = confirmedOrder(w, [{ itemId: goods.itemId, description: 'Holzregal', quantityMilli: 5000, unitPriceMinor: 6700, taxCode: 'UST81' }]);
  const net = () => w.must('vat_rate_change', { effectiveFrom: DAY, normalBp: 850 }).rows.map((x) => x.netMinor);
  assert.deepEqual(net(), [33500]);
  deliver(w, order, goods.locationId, [{ soLineId: lineRows(w, order)[0].id, quantityMilli: 2000 }]);
  assert.deepEqual(net(), [20100]);
});

test('US-A05.7: an optional position counts once the customer has picked it, an offer past its binding date not at all', () => {
  const b = book();
  const lines = [b.line(), b.line({ unitPriceMinor: 50000, optional: true }), b.line({ unitPriceMinor: 7000, optional: true })];
  const quoteId = b.must('quotes_create', { contactId: b.contactId, lines }).document.id;
  const net = () => of(b.check(), quoteId).map((x) => x.netMinor);
  assert.deepEqual(net(), [100000]);
  b.must('quotes_send', { quoteId });
  b.must('quotes_accept', { quoteId, pickedOptions: [2] });
  assert.deepEqual(net(), [150000]);
  const late = b.must('quotes_create', { contactId: b.contactId, lines: [b.line()] }).document.id;
  b.must('quotes_send', { quoteId: late });
  const until = (day) => b.deps.store.db.prepare('UPDATE document SET valid_until = ? WHERE id = ?').run(day, late);
  until('2029-01-01');
  assert.equal(of(b.check(), late).length, 1);
  until('2020-01-01');
  assert.deepEqual(of(b.check(), late), []);
});

test('US-A05.7: the tax difference is rounded line by line, as the paper is', () => {
  const b = book();
  const id = b.must('create_document', { type: 'quote', contactId: b.contactId, lines: Array.from({ length: 10 }, () => b.line({ unitPriceMinor: 655 })) }).document.id;
  // 6.55 at 8.1% is 0.53, at 8.5% 0.56: ten lines move by 0.30, one sum of 65.50 would say 0.26.
  assert.deepEqual(of(b.check(), id).map((x) => [x.netMinor, x.taxDifferenceMinor]), [[6550, 30]]);
});

test('US-A05.7: a Serie counts its first period that reaches the day, one that ends before is left out', () => {
  const b = book();
  const serie = (more) => b.must('create_recurring_schedule', { contactId: b.contactId, lines: [{ description: 'Abo', unitPriceMinor: 100000, taxCode: 'UST81' }], ...more }).schedule.id;
  const monthly = serie({ interval: 'monthly', anchorDate: '2029-11-01' });
  const yearly = serie({ interval: 'yearly', anchorDate: '2029-07-01' });
  const ends = serie({ interval: 'monthly', anchorDate: '2029-10-01', endDate: '2029-12-01' });
  const thrice = serie({ interval: 'monthly', anchorDate: '2029-10-01', maxOccurrences: 3 });
  const fourth = serie({ interval: 'monthly', anchorDate: '2029-10-01', maxOccurrences: 4 });
  const r = b.check();
  const shape = (id) => of(r, id).map((x) => [x.reason, x.from, x.to, x.taxDifferenceMinor]);
  assert.deepEqual(shape(monthly), [['from_change', '2030-01-01', '2030-01-31', 400]]);
  assert.deepEqual(shape(yearly), [['spans', '2029-07-01', '2030-06-30', null]]);
  assert.deepEqual(shape(ends), []);
  assert.deepEqual(shape(thrice), []);
  assert.equal(shape(fourth).length, 1);
  assert.equal(r.counts.series, 3);
});

test('US-A05.7: a Serie is listed at what its run would bill: one-off lines, a planned change, the price of the item, no skipped period', () => {
  const b = book();
  const serie = (more = {}) => b.must('create_recurring_schedule', { contactId: b.contactId, lines: [{ description: 'Abo', unitPriceMinor: 100000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: DAY, ...more }).schedule.id;
  const listed = (id) => of(b.check(), id).map((x) => [x.from, x.netMinor, x.taxDifferenceMinor]);
  const preview = (id) => b.must('preview_recurring_invoice', { scheduleId: id }).preview ?? b.must('preview_recurring_invoice', { scheduleId: id });
  const extra = [{ description: 'Einrichtung', unitPriceMinor: 70000, taxCode: 'UST81' }];

  const oneOff = serie();
  b.must('update_recurring_schedule', { scheduleId: oneOff, patch: {}, nextOnly: extra });
  assert.deepEqual(listed(oneOff), [[DAY, 170000, 680]]);
  assert.match(JSON.stringify(preview(oneOff)), /170000/, 'the preview bills the same');
  const earlier = serie({ anchorDate: '2029-12-01' });
  b.must('update_recurring_schedule', { scheduleId: earlier, patch: {}, nextOnly: extra });
  assert.deepEqual(listed(earlier), [[DAY, 100000, 400]], 'they go with December');

  const planned = serie({ anchorDate: '2029-11-01' });
  b.must('update_recurring_schedule', { scheduleId: planned, patch: { lines: [{ description: 'Abo', unitPriceMinor: 120000, taxCode: 'UST81' }] }, effectiveFrom: DAY });
  assert.deepEqual(listed(planned), [[DAY, 120000, 480]]);

  const skipping = serie();
  b.must('skip_recurring_period', { scheduleId: skipping, period: DAY, reason: 'Ferien' });
  assert.deepEqual(listed(skipping), [['2030-02-01', 100000, 400]]);

  const paused = serie();
  b.must('pause_recurring_schedule', { scheduleId: paused });
  assert.deepEqual(of(b.check(), paused).map((x) => x.status), ['paused']);

  const itemId = b.must('create_item', { name: 'Hosting', defaultUnitPriceMinor: 5000, defaultTaxCode: 'UST81' }).item.id;
  const priced = serie({ lines: [{ itemId, description: 'Hosting', unitPriceMinor: 5000, taxCode: 'UST81' }] });
  b.must('update_item', { itemId, patch: { defaultUnitPriceMinor: 6000 } });
  assert.deepEqual(listed(priced), [[DAY, 5000, 20]]);
  b.deps.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'recurring.item_price', '\"item_current\"', '2026-07-16T09:00:00.000Z', 'owner')").run(b.workspaceId);
  assert.deepEqual(listed(priced), [[DAY, 6000, 24]]);
});

test('US-A05.7: a planned change counts from its own day, and its price stands beside the price of the item', () => {
  const b = book();
  b.deps.store.db.prepare("INSERT INTO workspace_setting (workspace_id, key, value_json, updated_at, updated_by) VALUES (?, 'recurring.item_price', '\"item_current\"', '2026-07-16T09:00:00.000Z', 'owner')").run(b.workspaceId);
  const itemId = b.must('create_item', { name: 'Hosting', defaultUnitPriceMinor: 6000, defaultTaxCode: 'UST81' }).item.id;
  const line = (unitPriceMinor) => [{ itemId, description: 'Hosting', unitPriceMinor, taxCode: 'UST81' }];
  const serie = (from) => {
    const id = b.must('create_recurring_schedule', { contactId: b.contactId, lines: line(5000), interval: 'monthly', anchorDate: '2029-11-01' }).schedule.id;
    b.must('update_recurring_schedule', { scheduleId: id, patch: { lines: line(7000) }, effectiveFrom: from });
    return id;
  };
  const [now, later] = [serie(DAY), serie('2030-02-01')];
  const r = b.check();
  assert.deepEqual(of(r, now).map((x) => [x.from, x.netMinor]), [[DAY, 7000]], 'the agreed new price, not the one of the item');
  assert.deepEqual(of(r, later).map((x) => [x.from, x.netMinor]), [[DAY, 6000]], 'the change comes a month later');
});

test('US-A05.7: periods skipped at a resume are left out, by the day each one bills', () => {
  const b = book(); // the day is 2026-07-16
  const serie = (more = {}) => {
    const id = b.must('create_recurring_schedule', { contactId: b.contactId, lines: [{ description: 'Abo', unitPriceMinor: 100000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-06-01', ...more }).schedule.id;
    b.must('pause_recurring_schedule', { scheduleId: id });
    b.must('resume_recurring_schedule', { scheduleId: id, missed: 'skip', reason: 'Pause vereinbart' });
    return id;
  };
  const [advance, arrears] = [serie(), serie({ billingTiming: 'arrears' })];
  const r = b.check({ effectiveFrom: '2026-07-20' });
  assert.deepEqual(of(r, advance).map((x) => [x.reason, x.from]), [['from_change', '2026-08-01']], 'July was due and is skipped');
  assert.deepEqual(of(r, arrears).map((x) => [x.reason, x.from]), [['spans', '2026-07-01']], 'July bills in August, so it was not missed');
});

test('US-A05.7: a Mandat counts its first unbilled fee that reaches the day', () => {
  const b = book();
  const mandate = (more) => b.must('retainer_create', { contactId: b.contactId, period: 'quarterly', feeRappen: 300000, includedHours: 0, startsOn: '2029-10-01', taxCode: 'UST81', ...more }).retainer.id;
  const q = mandate({});
  const y = mandate({ period: 'yearly', startsOn: '2030-05-01' });
  const r = b.check();
  assert.deepEqual(of(r, q).map((x) => [x.kind, x.reason, x.from, x.to, x.netMinor, x.taxDifferenceMinor]), [['mandate', 'from_change', '2030-01-01', '2030-03-31', 300000, 1200]]);
  assert.deepEqual(of(r, y).map((x) => [x.from, x.to]), [['2030-01-01', '2030-12-31']]);
  assert.deepEqual(of(b.check({ effectiveFrom: '2030-02-01' }), q).map((x) => [x.reason, x.taxDifferenceMinor]), [['spans', null]]);
  b.must('retainer_update', { retainerId: q, effectiveFrom: '2030-Q1', patch: { feeRappen: 330000 } });
  assert.deepEqual(of(b.check(), q).map((x) => x.netMinor), [330000], 'the fee agreed for that period');
});

test('US-A05.7: no day named and none on the table is no change; a past day and a rate that is none are refused', () => {
  const b = book();
  b.doc('quote', b.line());
  const none = b.must('vat_rate_change', {});
  assert.deepEqual([none.change, none.rows, none.total], [null, [], 0]);
  assert.equal(b.run('vat_rate_change', { effectiveFrom: '2024-01-01', normalBp: 850 }).reason, 'not_in_the_future');
  assert.equal(b.run('vat_rate_change', { effectiveFrom: '2030-02-30' }).error, 'invalid_date');
  assert.equal(b.run('vat_rate_change', { effectiveFrom: DAY, normalBp: 8.5 }).field, 'normalBp');
  assert.equal(b.check({ limit: 1 }).rows.length, 1);
  // A day alone compares nothing, so the answer is not «nothing is touched».
  assert.equal(b.run('vat_rate_change', { effectiveFrom: DAY }).reason, 'no_rate_given');
  assert.deepEqual(none.currentRates, { normalBp: 810, reducedBp: 260, accommodationBp: 380 });
});

test('US-A05.7: it writes nothing, and each company sees its own records of every kind', () => {
  const b = book();
  const other = mintWorkspace(b.deps, 'Andere Muster GmbH', `rc-other-${n}`).workspaceId;
  b.must('vat_seed_defaults', {}, other);
  b.must('vat_configure', { method: 'effektiv', timing: 'soll', registered: true, vatNumber: 'CHE-123.456.788 MWST' }, other);
  const fill = (workspaceId) => {
    const contactId = b.must('create_contact', { kind: 'company', name: `Kundin ${workspaceId}`, partyRole: 'customer', lang: 'de-CH', address: { street: 'Musterweg', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' } }, workspaceId).contact.id;
    const line = b.line({ supplyDate: '2030-02-01' });
    return [
      ...['quote', 'invoice', 'order'].map((type) => b.must('create_document', { type, contactId, lines: [line] }, workspaceId).document.id),
      b.must('sales_order_create', { contactId, lines: [line] }, workspaceId).salesOrder.id,
      b.must('create_recurring_schedule', { contactId, lines: [{ description: 'Abo', unitPriceMinor: 100000, taxCode: 'UST81' }], interval: 'monthly', anchorDate: DAY }, workspaceId).schedule.id,
      b.must('retainer_create', { contactId, period: 'quarterly', feeRappen: 300000, includedHours: 0, startsOn: DAY, taxCode: 'UST81' }, workspaceId).retainer.id,
    ].sort();
  };
  const mine = fill(b.workspaceId);
  const theirs = fill(other);
  const at = b.deps.store.db.prepare('SELECT total_changes() AS c').get().c;
  for (const [workspaceId, own] of [[b.workspaceId, mine], [other, theirs]]) {
    const r = b.must('vat_rate_change', { effectiveFrom: DAY, normalBp: 850 }, workspaceId);
    assert.deepEqual(r.rows.map((x) => x.id).sort(), own);
    assert.deepEqual([...new Set(r.rows.map((x) => x.contactName))], [`Kundin ${workspaceId}`]);
    assert.deepEqual(r.counts, { quote: 1, invoice: 1, order: 1, sales_order: 1, series: 1, mandate: 1 });
  }
  assert.equal(b.deps.store.db.prepare('SELECT total_changes() AS c').get().c, at);
});
