// @ts-nocheck
/**
 * G1 re-cut v4.3, build commit 1 (design `docs/planning/critics/g1-recut-design-v4-2012.md`, section 7): the
 * units-off golden recorder. It runs one fixed script of every line verb with `items.units` OFF and returns, in
 * canonical form, every verb response and every stored row of the book (audit and history included).
 *
 * Two books, never mixed, so ids never shift between the halves:
 *  - `develop`: payloads a develop client sends (no unit keys on document or order lines; the Serie's own `unit`
 *    label, which develop already stores). This half is recorded on `origin/develop` AND on the G1 head, and the two
 *    recordings are diffed (round 2 m-c): any difference is a finding before the golden is accepted.
 *  - `g1`: the shapes only G1 knows (a unit label, the stock unit at 1/1, a factor), units off. G1 head only.
 *  - `g1order` (r8 F1): an order line with a unit label, then one with a factor, units off. The label step is
 *    recorded on `origin/develop` (`g1order-label`), which ignores the key: that recording IS the expected answer
 *    and rows (legacy, `ok:true`, no unit). The factor step expects `unit_factor_invalid` and writes nothing.
 *
 * The G1-only columns (`G1_ADDITIVE_COLUMNS`, absent on develop) are projected out of the rows and recorded apart,
 * as `g1OnlyNonNull`, when one is not NULL: with units off they must all be NULL (design section 7).
 *
 * The recorder imports the engine of the checkout it lives in (`../../../dist`), so the same file runs on any
 * checkout. SYNTHETIC BY CONSTRUCTION: an invented book, invented items and amounts.
 */
const here = new URL('.', import.meta.url);
const { book } = await import(new URL('../../sales/so-w0-support.mjs', here).href);
const { makeContext } = await import(new URL('../../../dist/core/context.js', here).href);
const { fixedClock } = await import(new URL('../../../dist/core/clock.js', here).href);
const { getAction } = await import(new URL('../../../dist/api/registry.js', here).href);

/** The G1 additive columns, hard-coded because develop does not export them (`src/core/sales/schema.ts`). */
export const G1_ONLY_COLUMNS = {
  item: ['unit_purchase', 'unit_sales', 'unit_price', 'unit_ship', 'price_group', 'credit_price_minor', 'discount_group', 'commission_group', 'kit_discount_bp'],
  price_list_item: ['valid_to', 'unit', 'min_qty_milli', 'status', 'created_by', 'decided_by', 'decided_at', 'close_requested_by', 'close_requested_at', 'carried_by'],
  price_list_group_price: ['adjust_bp', 'close_requested_by', 'close_requested_at', 'carried_by'],
  price_list: ['warehouse_id'],
  document_line: ['unit', 'unit_num', 'unit_den', 'price_row_id'],
  so_line: ['unit_num', 'unit_den', 'price_row_id'],
};

/** A quote's accept token is random by design (a capability URL): masked, never compared. */
const maskRandom = (s) => s.replace(/token=[0-9a-f]{64}/g, 'token=<random>').replace(/("acceptToken":")[0-9a-f]{64}/g, '$1<random>');

function canonical(v, key) {
  if (Array.isArray(v)) return v.map((x) => canonical(x));
  if (v !== null && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) out[k] = canonical(v[k], k);
    return out;
  }
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string') return key === 'acceptToken' ? '<random>' : maskRandom(v);
  return v;
}

function dumpTables(store) {
  const db = store.db;
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all()
    .map((r) => r.name);
  const rows = {};
  const g1OnlyNonNull = {};
  for (const t of tables) {
    let all;
    try {
      all = db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all();
    } catch {
      all = db.prepare(`SELECT * FROM "${t}"`).all();
    }
    if (all.length === 0) continue;
    const g1 = G1_ONLY_COLUMNS[t] ?? [];
    rows[t] = all.map((r, i) => {
      const o = {};
      for (const [k, val] of Object.entries(r)) {
        if (g1.includes(k)) {
          if (val !== null) (g1OnlyNonNull[t] ??= []).push({ row: i, column: k, value: val });
          continue;
        }
        o[k] = Buffer.isBuffer(val) ? `<blob ${val.length} bytes>` : val;
      }
      return o;
    });
  }
  return { rows, g1OnlyNonNull };
}

/** One recorded step: the verb, its input and its answer (or what it threw). */
function recorder(w) {
  const steps = [];
  const runStep = (run, tag, verb, input) => {
    let r;
    try {
      r = run(verb, input);
    } catch (e) {
      r = { threw: String(e && e.message ? e.message : e).slice(0, 300) };
    }
    steps.push({ tag, verb, input, response: r });
    return r ?? {};
  };
  const call = (tag, verb, input) => runStep(w.run, tag, verb, input);
  /** The same call on a later book day (the clock the tick and the Serie verbs read), the same id sequence. */
  const callAt = (day, tag, verb, input) => {
    const ctx = makeContext(w.store, { workspaceId: w.workspaceId, actor: 'user_1', clock: fixedClock(`${day}T09:00:00.000Z`), ids: w.ids });
    return runStep((v, i) => getAction(v).run({ ...ctx, origin: undefined }, { workspaceId: w.workspaceId, ...i }), `${tag} (${day})`, verb, input);
  };
  return { steps, call, callAt };
}

const docLineIds = (w, documentId) =>
  w.store.db.prepare('SELECT id FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position').all(w.workspaceId, documentId).map((r) => r.id);
const soLineIds = (w, orderId) =>
  w.store.db.prepare('SELECT id FROM so_line WHERE workspace_id = ? AND sales_order_id = ? ORDER BY sort').all(w.workspaceId, orderId).map((r) => r.id);
const templateIds = (w, scheduleId) => {
  const row = w.store.db.prepare('SELECT lines_json FROM recurring_schedule WHERE workspace_id = ? AND id = ?').get(w.workspaceId, scheduleId);
  try {
    return JSON.parse(row?.lines_json ?? '[]').map((l) => l.id ?? null);
  } catch {
    return [];
  }
};
const docId = (r) => r?.document?.id ?? r?.documentId ?? r?.invoiceId ?? r?.creditNote?.id ?? null;
const orderId = (r) => r?.salesOrder?.id ?? null;

function items(w, call) {
  const piece = call('item piece', 'create_item', { name: 'Mineral 1 l', defaultUnitPriceMinor: 103, defaultTaxCode: 'UST81', unit: 'piece', idempotencyKey: 'g-item-p' });
  const hour = call('item hour', 'create_item', { name: 'Beratung', defaultUnitPriceMinor: 14730, defaultTaxCode: 'UST81', unit: 'hour', idempotencyKey: 'g-item-h' });
  return { p: piece?.item?.id, h: hour?.item?.id };
}

/** The develop-shaped half: no unit keys on document or order lines. */
function developHalf() {
  const w = book({ name: 'Golden Handel GmbH' });
  const { steps, call, callAt } = recorder(w);
  const { p, h } = items(w, call);
  const today = '2026-07-16';

  // Invoices: a typed price, fills with and without a price, a free line.
  const inv = call('A1 invoice', 'create_document', {
    type: 'invoice',
    contactId: w.contactId,
    currency: 'CHF',
    lines: [
      { itemId: p, description: 'Mineral', quantityMilli: 5000, unitPriceMinor: 83, taxCode: 'UST81' },
      { itemId: h, quantityMilli: 2000, fillFromItem: true },
      { itemId: p, quantityMilli: 3000, fillFromItem: true, unitPriceMinor: 93 },
      { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1530, taxCode: 'UST81' },
    ],
    idempotencyKey: 'g-inv',
  });
  const invId = docId(inv);
  const il = invId ? docLineIds(w, invId) : [];
  call('B2 update_document, prices', 'update_document', {
    documentId: invId,
    patch: {
      lines: [
        { id: il[0], itemId: p, description: 'Mineral', quantityMilli: 6000, unitPriceMinor: 83, taxCode: 'UST81' },
        { id: il[1], itemId: h, quantityMilli: 2000, unitPriceMinor: 13860, taxCode: 'UST81' },
        { id: il[2], itemId: p, quantityMilli: 3000, unitPriceMinor: 93, taxCode: 'UST81' },
        { itemId: p, quantityMilli: 1000, fillFromItem: true },
        { description: 'Versand', quantityMilli: 1000, unitPriceMinor: 1530, taxCode: 'UST81' },
      ],
    },
    idempotencyKey: 'g-inv-u0',
  });
  call('B1 B2 update_document', 'update_document', {
    documentId: invId,
    patch: {
      lines: [
        { id: il[0], itemId: p, description: 'Mineral', quantityMilli: 6000, taxCode: 'UST81' },
        { id: il[1], itemId: h, quantityMilli: 2000, unitPriceMinor: 13860, taxCode: 'UST81' },
        { id: il[2], itemId: p, quantityMilli: 3000, fillFromItem: true },
        { itemId: p, quantityMilli: 1000, fillFromItem: true },
      ],
    },
    idempotencyKey: 'g-inv-u',
  });
  call('update_document replay', 'update_document', {
    documentId: invId,
    patch: {
      lines: [
        { id: il[0], itemId: p, description: 'Mineral', quantityMilli: 6000, taxCode: 'UST81' },
        { id: il[1], itemId: h, quantityMilli: 2000, unitPriceMinor: 13860, taxCode: 'UST81' },
        { id: il[2], itemId: p, quantityMilli: 3000, fillFromItem: true },
        { itemId: p, quantityMilli: 1000, fillFromItem: true },
      ],
    },
    idempotencyKey: 'g-inv-u',
  });
  call('get invoice draft', 'get_document', { documentId: invId });
  call('issue invoice', 'issue_invoice', { invoiceId: invId, idempotencyKey: 'g-inv-i' });

  // Credit notes: by lines (full and partial positions) and by amount.
  call('E1 credit partial positions', 'create_credit_note', { fromInvoiceId: invId, idempotencyKey: 'g-cn-1' });
  call('A1 credit by amount', 'create_credit_note', { fromInvoiceId: invId, mode: 'partial', amountMinor: 1037, reason: 'Rabatt', idempotencyKey: 'g-cn-2' });

  // Duplicates: as copied, then at current prices.
  call('E1 duplicate as copied', 'duplicate_document', { documentId: invId, idempotencyKey: 'g-dup-1' });
  call('set duplicate prices current', 'settings_set', { key: 'documents.duplicate.prices', value: 'current', idempotencyKey: 'g-set-dup' });
  call('E3a duplicate at current prices', 'duplicate_document', { documentId: invId, idempotencyKey: 'g-dup-2' });

  // Quotes: create, update by id, send, accept, convert; a revision; an order from a quote.
  const q = call('quote', 'quotes_create', {
    contactId: w.contactId,
    currency: 'CHF',
    lines: [
      { itemId: p, quantityMilli: 4000, unitPriceMinor: 97, taxCode: 'UST81' },
      { itemId: h, quantityMilli: 1000, fillFromItem: true },
    ],
    idempotencyKey: 'g-q',
  });
  const qId = docId(q);
  const ql = qId ? docLineIds(w, qId) : [];
  call('quotes_update by id', 'quotes_update', {
    quoteId: qId,
    patch: { lines: [{ id: ql[0], itemId: p, quantityMilli: 5000, taxCode: 'UST81' }, { id: ql[1], itemId: h, quantityMilli: 1000, fillFromItem: true }, { itemId: p, quantityMilli: 1000, unitPriceMinor: 73, taxCode: 'UST81' }] },
    idempotencyKey: 'g-q-u',
  });
  call('quotes_get', 'quotes_get', { quoteId: qId });
  call('quotes_send', 'quotes_send', { quoteId: qId, idempotencyKey: 'g-q-s' });
  call('quotes_accept', 'quotes_accept', { quoteId: qId, idempotencyKey: 'g-q-a' });
  call('E1 quote to invoice', 'quotes_convert', { quoteId: qId, to: 'invoice', idempotencyKey: 'g-q-c' });

  const q2 = call('quote 2', 'quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: p, quantityMilli: 2000, unitPriceMinor: 87, taxCode: 'UST81' }], idempotencyKey: 'g-q2' });
  const q2Id = docId(q2);
  call('quote 2 send', 'quotes_send', { quoteId: q2Id, idempotencyKey: 'g-q2-s' });
  call('E1 quote 2 revise', 'quotes_revise', { quoteId: q2Id, idempotencyKey: 'g-q2-r' });
  const q3 = call('quote 3', 'quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: p, quantityMilli: 7000, unitPriceMinor: 77, taxCode: 'UST81' }, { itemId: h, quantityMilli: 1000, fillFromItem: true }], idempotencyKey: 'g-q3' });
  const q3Id = docId(q3);
  call('quote 3 send', 'quotes_send', { quoteId: q3Id, idempotencyKey: 'g-q3-s' });
  call('quote 3 accept', 'quotes_accept', { quoteId: q3Id, idempotencyKey: 'g-q3-a' });
  const soq = call('E1 order from quote', 'sales_order_from_quote', { quoteId: q3Id, idempotencyKey: 'g-sofq' });

  // Sales orders: create, update by soLineId, confirm, read (round 4 q1), invoice, duplicate.
  const so = call('order', 'sales_order_create', {
    contactId: w.contactId,
    lines: [
      { itemId: p, quantityMilli: 5000, unitPriceMinor: 83, taxCode: 'UST81' },
      { itemId: p, quantityMilli: 2000, fillFromItem: true },
      { itemId: h, quantityMilli: 3000, unitPriceMinor: 14730, taxCode: 'UST81' },
    ],
    idempotencyKey: 'g-so',
  });
  const soId = orderId(so);
  const sl = soId ? soLineIds(w, soId) : [];
  call('B1 order update', 'sales_order_update', {
    salesOrderId: soId,
    lines: [
      { soLineId: sl[0], itemId: p, quantityMilli: 6000, taxCode: 'UST81' },
      { soLineId: sl[1], itemId: p, quantityMilli: 2000, unitPriceMinor: 101, taxCode: 'UST81' },
      { soLineId: sl[2], itemId: h, quantityMilli: 3000, fillFromItem: true },
      { itemId: p, quantityMilli: 1000, fillFromItem: true },
    ],
    idempotencyKey: 'g-so-u',
  });
  call('order confirm', 'sales_order_confirm', { salesOrderId: soId, idempotencyKey: 'g-so-c' });
  call('q1 order read, units off', 'sales_order_get', { salesOrderId: soId });
  call('E6 order to invoice', 'sales_order_invoice', { salesOrderId: soId, idempotencyKey: 'g-so-i' });
  call('E3b order duplicate', 'sales_order_duplicate', { salesOrderId: soId, idempotencyKey: 'g-so-d' });
  const soqId = orderId(soq);
  if (soqId) call('order from quote read', 'sales_order_get', { salesOrderId: soqId });

  // Series: a label line («Monat»), a fill, a template from an invoice; updates of every line field; runs.
  const s = call('Serie', 'create_recurring_schedule', {
    contactId: w.contactId,
    lines: [
      { itemId: h, description: 'Wartung', quantityMilli: 1000, unit: 'Monat', unitPriceMinor: 11930, taxCode: 'UST81' },
      { itemId: p, quantityMilli: 10000, fillFromItem: true },
      { itemId: h, description: 'Pauschale', quantityMilli: 1000, unit: 'Pauschale', unitPriceMinor: 4870, taxCode: 'UST81' },
    ],
    interval: 'monthly',
    anchorDate: today,
    dueDays: 30,
    idempotencyKey: 'g-s',
  });
  const sId = s?.schedule?.id ?? null;
  const tl = sId ? templateIds(w, sId) : [];
  call('Serie update lines', 'update_recurring_schedule', {
    scheduleId: sId,
    patch: {
      lines: [
        { ...(tl[0] ? { id: tl[0] } : {}), itemId: h, description: 'Wartung', quantityMilli: 1000, unit: 'Monat', unitPriceMinor: 12470, taxCode: 'UST81' },
        { ...(tl[1] ? { id: tl[1] } : {}), itemId: p, quantityMilli: 12000, fillFromItem: true, taxCode: 'UST81' },
        { ...(tl[2] ? { id: tl[2] } : {}), itemId: h, description: 'Pauschale', quantityMilli: 1000, unit: 'Pauschale', unitPriceMinor: 4870, taxCode: 'UST81' },
      ],
    },
    idempotencyKey: 'g-s-u',
  });
  call('Serie nextOnly', 'update_recurring_schedule', { scheduleId: sId, patch: {}, nextOnly: [{ itemId: p, description: 'Einmalig', quantityMilli: 1000, unit: 'piece', unitPriceMinor: 307, taxCode: 'UST81' }], idempotencyKey: 'g-s-n' });
  call('Serie get', 'get_recurring_schedule', { scheduleId: sId });
  call('E2 run, template mode', 'run_due_recurring', { asOf: today });

  const inv2 = call('invoice for Serie', 'create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: p, quantityMilli: 4000, unitPriceMinor: 113, taxCode: 'UST81' }], idempotencyKey: 'g-inv2' });
  const s2 = call('E1 Serie from invoice', 'create_recurring_schedule', { templateDocumentId: docId(inv2), interval: 'monthly', anchorDate: '2026-08-01', idempotencyKey: 'g-s2' });
  const s2Id = s2?.schedule?.id ?? null;
  call('Serie 2 introductory', 'update_recurring_schedule', { scheduleId: s2Id, patch: {}, introductory: { periods: 2, lines: [{ itemId: p, quantityMilli: 4000, unitPriceMinor: 57, taxCode: 'UST81' }] }, idempotencyKey: 'g-s2-i' });
  call('Serie 2 get', 'get_recurring_schedule', { scheduleId: s2Id });
  const s4 = call('Serie 4', 'create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: p, description: 'Mineral', quantityMilli: 3000, unitPriceMinor: 103, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: 'g-s4' });
  const s4Id = s4?.schedule?.id ?? null;
  const t4 = s4Id ? templateIds(w, s4Id) : [];
  call('Serie 4 effectiveFrom', 'update_recurring_schedule', { scheduleId: s4Id, patch: { lines: [{ ...(t4[0] ? { id: t4[0] } : {}), itemId: p, description: 'Mineral', quantityMilli: 4000, unitPriceMinor: 107, taxCode: 'UST81' }] }, effectiveFrom: '2026-09-01', idempotencyKey: 'g-s4-e' });
  call('Serie 4 get', 'get_recurring_schedule', { scheduleId: s4Id });

  call('set item_current', 'settings_set', { key: 'recurring.item_price', value: 'item_current', idempotencyKey: 'g-set-ic' });
  const s3 = call('Serie 3', 'create_recurring_schedule', {
    contactId: w.contactId,
    lines: [
      { itemId: p, description: 'Mineral', quantityMilli: 2000, unit: 'piece', unitPriceMinor: 103, taxCode: 'UST81' },
      { itemId: h, description: 'Wartung', quantityMilli: 1000, unit: 'Monat', unitPriceMinor: 11930, taxCode: 'UST81' },
    ],
    interval: 'monthly',
    anchorDate: today,
    dueDays: 30,
    idempotencyKey: 'g-s3',
  });
  call('E3c run, item_current', 'run_due_recurring', { asOf: today });
  call('Serie 3 get', 'get_recurring_schedule', { scheduleId: s3?.schedule?.id ?? null });

  // --- r8 checkpoint F2: the develop line paths the wiring rewrites ---------------------------------------------
  // Order charges (shipping and packing) over two VAT codes: the split of one invoice of all of it, then under
  // each_invoice a partial invoice and the remainder (orderInvoiceLink.ts:103 and :286).
  const FREIGHT = { description: 'Versand und Verpackung', quantityMilli: 1000, unitPriceMinor: 1013, ancillary: true };
  const oa = call('E6 charge order A', 'sales_order_create', {
    contactId: w.contactId,
    lines: [
      { itemId: p, quantityMilli: 3000, unitPriceMinor: 113, taxCode: 'UST81' },
      { itemId: h, quantityMilli: 1000, unitPriceMinor: 4870, taxCode: 'UST26' },
      FREIGHT,
    ],
    idempotencyKey: 'g-oa',
  });
  call('E6 charge order A confirm', 'sales_order_confirm', { salesOrderId: orderId(oa), idempotencyKey: 'g-oa-c' });
  call('E6 charge order A invoice, the split', 'sales_order_invoice', { salesOrderId: orderId(oa), idempotencyKey: 'g-oa-i' });
  call('set each_invoice', 'settings_set', { key: 'sales_orders.shipping_billed_on', value: 'each_invoice', idempotencyKey: 'g-set-ei' });
  const ob = call('E6 charge order B', 'sales_order_create', {
    contactId: w.contactId,
    lines: [
      { itemId: p, quantityMilli: 7000, unitPriceMinor: 107, taxCode: 'UST81' },
      { itemId: h, quantityMilli: 1000, unitPriceMinor: 3730, taxCode: 'UST26' },
      FREIGHT,
    ],
    idempotencyKey: 'g-ob',
  });
  const obId = orderId(ob);
  call('E6 charge order B confirm', 'sales_order_confirm', { salesOrderId: obId, idempotencyKey: 'g-ob-c' });
  const obl = obId ? soLineIds(w, obId) : [];
  call('E6 charge order B partial invoice', 'sales_order_invoice', { salesOrderId: obId, lines: [{ soLineId: obl[0], quantityMilli: 3000 }], idempotencyKey: 'g-ob-i1' });
  call('E6 charge order B remainder invoice', 'sales_order_invoice', { salesOrderId: obId, idempotencyKey: 'g-ob-i2' });
  call('E6 charge order B read', 'sales_order_get', { salesOrderId: obId });

  // The draft hint (E4): masterdata.drafts on, an item price changed, the hint and its apply.
  call('set drafts hint', 'settings_set', { key: 'masterdata.drafts', value: 'hint', idempotencyKey: 'g-set-dh' });
  const dh = call('E4 draft for the hint', 'create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: p, quantityMilli: 2000, fillFromItem: true }, { itemId: h, quantityMilli: 1000, unitPriceMinor: 13860, taxCode: 'UST81' }], idempotencyKey: 'g-dh' });
  call('E4 item price changed', 'update_item', { itemId: p, patch: { defaultUnitPriceMinor: 109 } });
  const hint = call('E4 document_item_changes', 'document_item_changes', { documentId: docId(dh) });
  call('E4 document_item_changes_apply', 'document_item_changes_apply', { documentId: docId(dh), version: hint?.version ?? null, idempotencyKey: 'g-dh-a' });
  call('E4 draft after the apply', 'get_document', { documentId: docId(dh) });

  // createMigratedDocument through the open-items migration (openItems.ts:524): item-less lines.
  const plan = call('migration plan', 'migration_create_plan', { sourceSystem: 'csv', cutoverDate: '2026-06-30', idempotencyKey: 'g-plan' });
  call('opening balances', 'set_opening_balances', { asOf: '2026-01-01', lines: [{ account: '1100', debitMinor: 11211 }, { account: '2800', creditMinor: 11211 }], idempotencyKey: 'g-open' });
  call('import open items', 'import_open_items', {
    planId: plan?.planId ?? plan?.plan?.id ?? null,
    side: 'ar',
    rows: [{ contactId: w.contactId, number: 'ALT-4471', issueDate: '2026-06-15', dueDate: '2026-07-15', currency: 'CHF', declaredTotalMinor: 11211, lines: [{ description: 'Übernommene Rechnung', netMinor: 10371, taxMinor: 840, taxCode: 'UST81', supplyDate: '2026-06-15' }] }],
    idempotencyKey: 'g-oi',
  });

  // Serie runs on later book days: the pending change of Serie 4 applied by a run (recurring.ts:2571), and an index
  // clause proposed, confirmed (recurring.ts:1217-1241) and billed.
  const s5 = call('Serie 5', 'create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: h, description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 41993, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: 'g-s5' });
  const s5Id = s5?.schedule?.id ?? null;
  call('Serie 5 index clause', 'update_recurring_schedule', { scheduleId: s5Id, patch: { indexation: 'percent', indexDate: '2026-09-15', indexPercentBp: 250 }, idempotencyKey: 'g-s5-x' });
  callAt('2026-09-02', 'E7 run applies the pending change', 'run_due_recurring', {});
  callAt('2026-09-15', 'run proposes the index', 'run_due_recurring', {});
  callAt('2026-09-16', 'E7 confirmIndex', 'update_recurring_schedule', { scheduleId: s5Id, patch: {}, confirmIndex: {}, idempotencyKey: 'g-s5-ci' });
  callAt('2026-11-02', 'E7 run bills the indexed price', 'run_due_recurring', {});
  call('Serie 4 get after the runs', 'get_recurring_schedule', { scheduleId: s4Id });
  call('Serie 5 get after the runs', 'get_recurring_schedule', { scheduleId: s5Id });

  return { steps, ...dumpTables(w.store) };
}

/** The G1-only shapes, units off (G1 head only): refused exactly as the r7 head, or kept as today's label. */
function g1Half() {
  const w = book({ name: 'Golden Etikett AG' });
  const { steps, call } = recorder(w);
  const { p } = items(w, call);
  const doc = call('A10 label, units off', 'create_document', {
    type: 'invoice',
    contactId: w.contactId,
    currency: 'CHF',
    lines: [{ itemId: p, quantityMilli: 2000, unit: 'Kiste', unitPriceMinor: 1213, taxCode: 'UST81' }],
    idempotencyKey: 'h-doc',
  });
  call('A3 stock 1/1, units off', 'create_document', {
    type: 'invoice',
    contactId: w.contactId,
    currency: 'CHF',
    lines: [{ itemId: p, quantityMilli: 2000, unit: 'piece', unitNum: 1, unitDen: 1, unitPriceMinor: 103, taxCode: 'UST81' }],
    idempotencyKey: 'h-doc-2',
  });
  call('A4 factor, units off', 'create_document', {
    type: 'invoice',
    contactId: w.contactId,
    currency: 'CHF',
    lines: [{ itemId: p, quantityMilli: 2000, unit: 'Kiste', unitNum: 12, unitDen: 1, unitPriceMinor: 1213, taxCode: 'UST81' }],
    idempotencyKey: 'h-doc-3',
  });
  const id = docId(doc);
  const l = id ? docLineIds(w, id) : [];
  call('B id + label, units off', 'update_document', { documentId: id, patch: { lines: [{ id: l[0], itemId: p, quantityMilli: 3000, unit: 'Kiste', taxCode: 'UST81' }] }, idempotencyKey: 'h-doc-u' });
  call('B id + factor, units off', 'update_document', { documentId: id, patch: { lines: [{ id: l[0], itemId: p, quantityMilli: 3000, unit: 'Kiste', unitNum: 12, unitDen: 1, taxCode: 'UST81' }] }, idempotencyKey: 'h-doc-u2' });
  call('get', 'get_document', { documentId: id });
  call('Serie factor, units off', 'create_recurring_schedule', {
    contactId: w.contactId,
    lines: [{ itemId: p, description: 'Mineral', quantityMilli: 2000, unit: 'Kiste', unitNum: 12, unitDen: 1, unitPriceMinor: 1213, taxCode: 'UST81' }],
    interval: 'monthly',
    anchorDate: '2026-07-16',
    dueDays: 30,
    idempotencyKey: 'h-s',
  });
  return { steps, ...dumpTables(w.store) };
}

/** r8 F1: the order shapes, units off. `labelOnly` is the `origin/develop` recording of the expected label answer. */
function g1OrderHalf({ labelOnly = false } = {}) {
  const w = book({ name: 'Golden Auftrag AG' });
  const { steps, call } = recorder(w);
  const { p } = items(w, call);
  call('order label, units off', 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: p, quantityMilli: 2000, unit: 'Kiste', unitPriceMinor: 1213, taxCode: 'UST81' }], idempotencyKey: 'h-so' });
  if (!labelOnly) {
    call('order factor, units off', 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: p, quantityMilli: 2000, unit: 'Kiste', unitNum: 12, unitDen: 1, unitPriceMinor: 1213, taxCode: 'UST81' }], idempotencyKey: 'h-so-2' });
  }
  return { steps, ...dumpTables(w.store) };
}

/**
 * v4.8 rule 3 (coordinator ruling on the r8 re-check F3, F4): every engine path that changes a record's currency, or
 * copies lines into another currency, run with units off in develop-shaped payloads. Recorded on `origin/develop`, that
 * recording IS the golden (D278: units off answers as develop, byte for byte). A separate book, so no id shifts.
 */
function currencyHalf() {
  const w = book({ name: 'Golden Währung GmbH' });
  const { steps, call, callAt } = recorder(w);
  const { p, h } = items(w, call);
  call('fx EUR', 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.9377', asOf: '2026-01-01', idempotencyKey: 'c-fx' });
  const eur = call('EUR customer', 'create_contact', { name: 'Comptoir Golden SARL', kind: 'company', partyRole: 'customer', address: { street: 'Erfundenweg', houseNo: '13', zip: '9995', city: 'Nirgendwo' }, defaultCurrency: 'EUR', idempotencyKey: 'c-eur' });
  const eurId = eur?.contact?.id ?? eur?.id ?? null;
  const pl = call('EUR list', 'price_lists_upsert', { name: 'Euro', contactId: eurId, idempotencyKey: 'c-pl' });
  const listId = pl?.priceList?.id ?? pl?.priceListId ?? pl?.id ?? null;
  call('EUR list price', 'price_lists_set_price', { priceListId: listId, itemId: p, priceMinor: 97, currency: 'EUR', validFrom: '2026-01-01', idempotencyKey: 'c-plp' });

  // update_document: a currency-only patch over a typed price, then back with a line by id and no price; a draft with
  // a line filled from an item (G0 refuses its currency patch).
  const d1 = call('doc', 'create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: p, quantityMilli: 3000, unitPriceMinor: 137, taxCode: 'UST81' }, { description: 'Frei', quantityMilli: 1000, unitPriceMinor: 451, taxCode: 'UST81' }], idempotencyKey: 'c-d1' });
  const d1Id = docId(d1);
  call('doc currency only', 'update_document', { documentId: d1Id, patch: { currency: 'EUR' }, idempotencyKey: 'c-d1-u' });
  const d1l = d1Id ? docLineIds(w, d1Id) : [];
  call('doc currency and a line without a price', 'update_document', { documentId: d1Id, patch: { currency: 'CHF', lines: [{ id: d1l[0], itemId: p, quantityMilli: 3000, taxCode: 'UST81' }] }, idempotencyKey: 'c-d1-u2' });
  call('doc currency and its lines priced', 'update_document', { documentId: d1Id, patch: { currency: 'CHF', lines: [{ id: d1l[0], itemId: p, quantityMilli: 3000, unitPriceMinor: 139, taxCode: 'UST81' }] }, idempotencyKey: 'c-d1-u3' });
  const d2 = call('doc filled', 'create_document', { type: 'invoice', contactId: w.contactId, currency: 'CHF', lines: [{ itemId: p, quantityMilli: 2000, fillFromItem: true }], idempotencyKey: 'c-d2' });
  call('doc filled currency only', 'update_document', { documentId: docId(d2), patch: { currency: 'EUR' }, idempotencyKey: 'c-d2-u' });

  // quotes_update: currency only, then with a line by id and no price.
  const q = call('quote', 'quotes_create', { contactId: w.contactId, currency: 'CHF', lines: [{ itemId: p, quantityMilli: 2000, unitPriceMinor: 89, taxCode: 'UST81' }], idempotencyKey: 'c-q' });
  const qId = q?.quote?.id ?? q?.document?.id ?? q?.id ?? null;
  call('quote currency only', 'quotes_update', { quoteId: qId, patch: { currency: 'EUR' }, idempotencyKey: 'c-q-u' });
  const ql = qId ? docLineIds(w, qId) : [];
  call('quote currency and a line without a price', 'quotes_update', { quoteId: qId, patch: { currency: 'CHF', lines: [{ id: ql[0], itemId: p, quantityMilli: 2000, taxCode: 'UST81' }] }, idempotencyKey: 'c-q-u2' });

  // sales_order_update on a draft: currency only, then with a line by soLineId and no price.
  const o = call('order', 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: p, quantityMilli: 3000, unitPriceMinor: 117, taxCode: 'UST81' }, { itemId: h, quantityMilli: 1000, unitPriceMinor: 14731, taxCode: 'UST81' }], idempotencyKey: 'c-o' });
  const oId = orderId(o);
  call('order currency only', 'sales_order_update', { salesOrderId: oId, currency: 'EUR', idempotencyKey: 'c-o-u' });
  const ol = oId ? soLineIds(w, oId) : [];
  call('order currency and a line without a price', 'sales_order_update', { salesOrderId: oId, currency: 'CHF', lines: [{ soLineId: ol[0], itemId: p, quantityMilli: 3000, taxCode: 'UST81' }], idempotencyKey: 'c-o-u2' });

  // The duplicates: an order for a customer billed in EUR (an item with a EUR price, then one without), a document
  // at current prices, a Serie for the EUR customer.
  call('set contact currency', 'settings_set', { key: 'contacts.document_currency', value: 'contact', idempotencyKey: 'c-set-dc' });
  const op = call('order of p', 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: p, quantityMilli: 2000, unitPriceMinor: 119, taxCode: 'UST81' }], idempotencyKey: 'c-op' });
  call('order duplicate to EUR, priced', 'sales_order_duplicate', { salesOrderId: orderId(op), contactId: eurId, idempotencyKey: 'c-op-d' });
  const oh = call('order of h', 'sales_order_create', { contactId: w.contactId, lines: [{ itemId: h, quantityMilli: 1000, unitPriceMinor: 14733, taxCode: 'UST81' }], idempotencyKey: 'c-oh' });
  call('order duplicate to EUR, no EUR price', 'sales_order_duplicate', { salesOrderId: orderId(oh), contactId: eurId, idempotencyKey: 'c-oh-d' });
  call('order duplicate, same customer', 'sales_order_duplicate', { salesOrderId: orderId(oh), idempotencyKey: 'c-oh-d2' });
  call('set duplicate prices current', 'settings_set', { key: 'documents.duplicate.prices', value: 'current', idempotencyKey: 'c-set-dup' });
  call('doc duplicate at current prices', 'duplicate_document', { documentId: d1Id, idempotencyKey: 'c-d1-d' });

  // update_recurring_schedule: a currency-only patch over the template, a waiting dated change and next-only lines
  // (R8-P7's shape); introductory lines with a currency change; an index confirmation with a currency change.
  const s1 = call('Serie', 'create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: p, description: 'Mineral', quantityMilli: 3000, unit: 'piece', unitPriceMinor: 137, taxCode: 'UST81' }, { description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 0, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: 'c-s1' });
  const s1Id = s1?.schedule?.id ?? null;
  const t1 = s1Id ? templateIds(w, s1Id) : [];
  call('Serie dated change', 'update_recurring_schedule', { scheduleId: s1Id, patch: { lines: [{ ...(t1[0] ? { id: t1[0] } : {}), itemId: p, description: 'Mineral', quantityMilli: 4000, unitPriceMinor: 141, taxCode: 'UST81' }] }, effectiveFrom: '2026-10-01', idempotencyKey: 'c-s1-e' });
  call('Serie next-only', 'update_recurring_schedule', { scheduleId: s1Id, patch: {}, nextOnly: [{ itemId: p, description: 'Einmalig', quantityMilli: 1000, unitPriceMinor: 307, taxCode: 'UST81' }], idempotencyKey: 'c-s1-n' });
  call('Serie currency only', 'update_recurring_schedule', { scheduleId: s1Id, patch: { currency: 'EUR' }, idempotencyKey: 'c-s1-c' });
  call('Serie get', 'get_recurring_schedule', { scheduleId: s1Id });
  const s2 = call('Serie 2', 'create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: p, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 131, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: 'c-s2' });
  const s2Id = s2?.schedule?.id ?? null;
  call('Serie 2 introductory with a currency change', 'update_recurring_schedule', { scheduleId: s2Id, patch: { currency: 'EUR' }, introductory: { periods: 2, lines: [{ itemId: p, description: 'Mineral', quantityMilli: 2000, unitPriceMinor: 61, taxCode: 'UST81' }] }, idempotencyKey: 'c-s2-i' });
  call('Serie 2 get', 'get_recurring_schedule', { scheduleId: s2Id });
  const s3 = call('Serie 3', 'create_recurring_schedule', { contactId: w.contactId, lines: [{ itemId: h, description: 'Wartung', quantityMilli: 1000, unitPriceMinor: 41997, taxCode: 'UST81' }], interval: 'monthly', anchorDate: '2026-08-01', dueDays: 30, idempotencyKey: 'c-s3' });
  const s3Id = s3?.schedule?.id ?? null;
  call('Serie 3 index clause', 'update_recurring_schedule', { scheduleId: s3Id, patch: { indexation: 'percent', indexDate: '2026-09-15', indexPercentBp: 250 }, idempotencyKey: 'c-s3-x' });
  callAt('2026-09-15', 'run proposes the index', 'run_due_recurring', {});
  callAt('2026-09-16', 'Serie 3 confirmIndex with a currency change', 'update_recurring_schedule', { scheduleId: s3Id, patch: { currency: 'EUR' }, confirmIndex: {}, idempotencyKey: 'c-s3-ci' });
  call('Serie 3 get', 'get_recurring_schedule', { scheduleId: s3Id });
  call('Serie duplicate for the EUR customer', 'duplicate_recurring_schedule', { scheduleId: s1Id, contactId: eurId, anchorDate: '2026-11-01', idempotencyKey: 'c-s1-d' });
  // The runs after the relabel: template prices, then the item's current price (E3c) in the new currency.
  callAt('2026-10-02', 'run after the currency change', 'run_due_recurring', {});
  call('set item_current', 'settings_set', { key: 'recurring.item_price', value: 'item_current', idempotencyKey: 'c-set-ic' });
  callAt('2026-11-02', 'run at the item price after the currency change', 'run_due_recurring', {});
  // v4.9: lines the EUR list prices, on a document and on an order (the price row link stays NULL with units off).
  call('doc filled for the EUR customer', 'create_document', { type: 'invoice', contactId: eurId, currency: 'EUR', lines: [{ itemId: p, quantityMilli: 2000, fillFromItem: true }], idempotencyKey: 'c-d3' });
  call('order filled for the EUR customer', 'sales_order_create', { contactId: eurId, lines: [{ itemId: p, quantityMilli: 3000, taxCode: 'UST81' }], idempotencyKey: 'c-o3' });

  return { steps, ...dumpTables(w.store) };
}

export const HALVES = ['develop', 'g1', 'g1order', 'currency'];

export function record({ halves = HALVES } = {}) {
  const out = {};
  if (halves.includes('develop')) out.develop = developHalf();
  if (halves.includes('g1')) out.g1 = g1Half();
  if (halves.includes('g1order')) out.g1order = g1OrderHalf();
  if (halves.includes('g1order-label')) out.g1order = g1OrderHalf({ labelOnly: true });
  if (halves.includes('currency')) out.currency = currencyHalf();
  return canonical(out);
}

// Run as a script: `node test/masterdata/g1-golden/record.mjs <out.json> [develop|g1|g1order|g1order-label|currency|all]`.
if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const fs = await import('node:fs');
  const which = process.argv[3] ?? 'all';
  const halves = which === 'all' ? HALVES : [which];
  fs.writeFileSync(process.argv[2], `${JSON.stringify(record({ halves }), null, 1)}\n`);
}
