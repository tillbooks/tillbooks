// @ts-nocheck
/**
 * THE GOLDEN JOURNAL RECORDER (G24 US-G24.39, U-2), shared by K6 and K6b.
 *
 * A golden journal is what a deterministic, SYNTHETIC corpus posts, read back line by line, recorded once on an engine
 * nobody had changed yet and compared on every later commit. Its job is to prove "every book posts byte for byte as
 * before": a refactor of a status writer (K6) or of a poster (K6b) that changes one account, one amount, one tax code
 * or one description of one line in any path of the corpus fails the comparison with the path named.
 *
 * THE CORPUS, synthetic by construction (every value invented for the corpus or taken from a scenario of the suite):
 *  1. every WRITE verb's conformance scenario (`SCENARIOS` in `test/api/conformance-contract.mjs`), each in its own
 *     fresh workspace with the pinned clock and the deterministic id sequence, the verb called once after its seed;
 *  2. the scripted paths below (`SCRIPTED_PATHS`): the Verkauf chains (quote to order to delivery to invoice, issue,
 *     pay with Skonto, a partial payment, a credit note, a cancel, a dunning fee), the Einkauf chains (purchase
 *     order, receipt, vendor bill, void), and (K6-M2) cost centres on revenue and expense lines, foreign currency
 *     through three posters, and every tax code of the default set (`DEFAULT_TAX_CODES`).
 *
 * THE FIELDS, per line, exactly the spec's list: date, account number, debit, credit, tax code, tax base, tax amount,
 * cost centre, currency, ref, description and source. "Debit" and "credit" are recorded twice, in the line's own
 * currency and in the book's base currency, because a foreign-currency line books both. NOT recorded: ids,
 * timestamps, idempotency keys, entry numbers. Entries are read in insertion order, lines in insertion order.
 *
 * Beside the journal the recorder keeps the LEGAL STATUS of every row of every document family a path touched (K6's
 * own proof: a status writer moved onto the one door still leaves every document where it left it). Rows are keyed
 * by the deterministic id the sequence gave them.
 *
 * RECORDING: `node test/support/golden-journal.mjs --record` (after `npm run build`) rewrites
 * `test/ledger/golden-journal.json`. It is recorded ONCE, on an unchanged engine, in a commit that changes no engine
 * file; it is never re-recorded in a commit that changes the engine (US-G24.39). A deliberate behaviour change
 * re-records it in its own commit, reviewed by a non-author, with the reason in the message.
 *
 * A NEW scripted path is added alone: `--add <name>` records that one path into both files, touches no other line and
 * refuses a name that is already recorded.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { ACTIONS } from '../../dist/api/registry.js';
import { SCENARIOS, fixture, seatFor } from '../api/conformance-contract.mjs';

export const GOLDEN_FILE = fileURLToPath(new URL('../ledger/golden-journal.json', import.meta.url));

/**
 * THE GOLDEN KEY LIST (G24 US-G24.46, K6b, round 4a LOW): beside the journal, per entry the corpus posts, its
 * idempotency key and the memo scopes that key was spent under for that entry (`post_entry`, `reverse_entry`, or an
 * `InternalPostScope` such as `book_cash_entry_internal`). The journal leaves the key out, so a poster moved onto the
 * door under another scope or another key would pass the journal; it cannot pass this list. Keys are recorded as the
 * engine wrote them: the fixture's id sequence is deterministic, so an id inside a key is the same on every run (the
 * recorder runs the corpus twice and refuses to write when the two runs differ). Recorded on the same commit as the
 * journal, with no engine change (US-G24.39).
 */
export const GOLDEN_KEYS_FILE = fileURLToPath(new URL('../ledger/golden-keys.json', import.meta.url));

/** The document families whose legal status the recorder keeps (G24 US-G24.18, the families of the one door). */
export const STATUS_TABLES = Object.freeze([
  'document',
  'sales_order',
  'delivery_note',
  'purchase_order',
  'goods_receipt_doc',
  'requisition',
  'supplier_return',
  'vendor_bill',
  'vendor_credit',
  'supplier_prepayment',
  'expense_claim',
  'time_entry',
  'project',
  'recurring_schedule',
]);

/**
 * The journal of one workspace in the golden shape: one array per entry,
 * `[date, ref, description, source, lines, status, reverses, reversedDay]`, each line
 * `[account, debit, credit, baseDebit, baseCredit, currency, taxCode, taxBase, taxAmount, costCentre, supplyDate,
 * fxRate, icPartnerCompany, project, axisExempt]`. K6R2-M1 (R47): the entry status, the reversal link (`reverses` is
 * the reversed entry's position in this journal, so it does not hang on an id), the VAT supply date, the line's fx
 * rate and the intercompany partner are facts a refactor can drop, so they are recorded too. The project (by its code,
 * not its id) and the axis exemption came with develop's project axis on `journal_line` and are recorded the same way.
 * `reversedDay` (generation 40, A07 US-A07.14): the day of the Leistung a reversal takes back across a change of VAT method.
 */
export function journalOf(store, workspaceId) {
  const entries = store.db
    .prepare('SELECT id, date, ref, description, source, status, reverses_entry_id, reversed_day FROM journal_entry WHERE workspace_id = ? ORDER BY rowid')
    .all(workspaceId);
  const lines = store.db.prepare(
    `SELECT a.number AS account, l.debit_minor AS d, l.credit_minor AS c, l.base_debit_minor AS bd,
            l.base_credit_minor AS bc, l.currency AS cur, l.tax_code AS tc, l.tax_base_minor AS tb,
            l.tax_amount_minor AS ta, cc.code AS cc, l.supply_date AS sd, l.fx_rate AS fx, l.ic_partner_company AS ic,
            pj.code AS pj, l.axis_exempt AS ax
       FROM journal_line l
       JOIN account a ON a.id = l.account_id
       LEFT JOIN cost_center cc ON cc.id = l.cost_center_id
       LEFT JOIN project pj ON pj.id = l.project_id
      WHERE l.entry_id = ?
      ORDER BY l.rowid`,
  );
  const position = new Map(entries.map((e, i) => [e.id, i]));
  return entries.map((e) => [
    e.date,
    e.ref ?? null,
    e.description ?? null,
    e.source,
    lines.all(e.id).map((l) => [
      l.account, l.d, l.c, l.bd, l.bc, l.cur, l.tc ?? null, l.tb ?? null, l.ta ?? null, l.cc ?? null,
      l.sd ?? null, l.fx ?? null, l.ic ?? null, l.pj ?? null, l.ax ?? null,
    ]),
    e.status ?? null,
    e.reverses_entry_id == null ? null : (position.get(e.reverses_entry_id) ?? `outside:${e.reverses_entry_id}`),
    e.reversed_day ?? null,
  ]);
}

/**
 * The key list of one workspace: one `[idempotencyKey, [scope, ...]]` per journal entry, in insertion order. A scope
 * is a memo row under the entry's own key whose remembered result names the entry.
 */
export function keysOf(store, workspaceId) {
  const entries = store.db
    .prepare('SELECT id, idempotency_key FROM journal_entry WHERE workspace_id = ? ORDER BY rowid')
    .all(workspaceId);
  const memo = store.db.prepare('SELECT verb, result_json FROM idempotency WHERE workspace_id = ? AND key = ? ORDER BY verb');
  return entries.map((e) => {
    const key = e.idempotency_key ?? null;
    const scopes = key === null ? [] : memo.all(workspaceId, key).filter((m) => m.result_json.includes(`"entryId":"${e.id}"`)).map((m) => m.verb);
    return [key, scopes];
  });
}

/** The legal status of every family row of one workspace: `{ table: [[id, status], ...] }`, empty tables left out. */
export function statusesOf(store, workspaceId) {
  const out = {};
  for (const table of STATUS_TABLES) {
    const rows = store.db.prepare(`SELECT id, status FROM ${table} WHERE workspace_id = ? ORDER BY rowid`).all(workspaceId);
    if (rows.length > 0) out[table] = rows.map((r) => [r.id, r.status]);
  }
  return out;
}

/** Call a verb in a scripted path and insist it succeeded: a golden path that silently stopped records nothing. */
function must(fx, name, input) {
  const r = fx.call(name, input);
  if (r === undefined || r.ok !== true) throw new Error(`golden path step ${name} failed: ${JSON.stringify(r)}`);
  return r;
}

/** VAT, the creditor profile and a customer with an address: what an issue and a dunning letter need. */
function salesBook(fx, p) {
  must(fx, 'vat_seed_defaults', {});
  must(fx, 'set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  must(fx, 'set_creditor_profile', {
    creditorName: 'Golden Muster GmbH',
    address: { street: 'Bahnhofstrasse', buildingNo: '1', zip: '8000', town: 'Zürich', country: 'CH' },
    qrIban: 'CH4431999123000889012',
  });
  const c = must(fx, 'create_contact', {
    partyRole: 'customer',
    name: `Golden Kundin ${p} AG`,
    address: { street: 'Musterstrasse', houseNo: '5', zip: '3000', city: 'Bern', country: 'CH' },
    email: `buchhaltung-${p}@kundin.example`,
    idempotencyKey: `${p}-contact`,
  });
  return c.contact.id;
}

function issuedInvoice(fx, p, contactId, unitPriceMinor, dueDate = '2026-06-01') {
  const doc = must(fx, 'create_document', {
    type: 'invoice',
    contactId,
    currency: 'CHF',
    dueDate,
    lines: [{ description: 'Beratung', unitPriceMinor, taxCode: 'UST81' }],
    idempotencyKey: `${p}-doc`,
  });
  must(fx, 'issue_invoice', { invoiceId: doc.document.id, idempotencyKey: `${p}-issue` });
  return doc.document.id;
}

function stockItem(fx, p) {
  const item = must(fx, 'create_item', { name: 'Golden Widget', defaultUnitPriceMinor: 5000, idempotencyKey: `${p}-item` });
  fx.deps.store.db
    .prepare('UPDATE item SET track_stock = 1, cost_price_minor = ? WHERE workspace_id = ? AND id = ?')
    .run(2000, fx.workspaceId, item.item.id);
  const loc = must(fx, 'stock_location_upsert', { name: 'Lager', idempotencyKey: `${p}-loc` });
  must(fx, 'stock_move', {
    itemId: item.item.id,
    locationId: loc.location.id,
    qty: 20,
    reason: 'receipt',
    unitCostMinor: 2000,
    movedAt: '2026-03-01',
    idempotencyKey: `${p}-recv`,
  });
  return { itemId: item.item.id, locationId: loc.location.id };
}

function purchasing(fx, p) {
  must(fx, 'vat_seed_defaults', {});
  must(fx, 'set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
  const vendor = must(fx, 'create_contact', { partyRole: 'vendor', name: `Golden Lieferant ${p} GmbH`, idempotencyKey: `${p}-vendor` });
  const item = must(fx, 'create_item', { name: 'Golden Rohstoff', defaultUnitPriceMinor: 12000, idempotencyKey: `${p}-item` });
  fx.deps.store.db
    .prepare("UPDATE item SET track_stock = 1, cost_price_minor = ?, default_tax_code = 'none' WHERE workspace_id = ? AND id = ?")
    .run(9000, fx.workspaceId, item.item.id);
  const loc = must(fx, 'stock_location_upsert', { name: 'Wareneingang', idempotencyKey: `${p}-loc` });
  return { vendorId: vendor.contact.id, itemId: item.item.id, locationId: loc.location.id };
}

/**
 * The scripted paths. Each is `(fx) => void` on a fresh fixture and calls only registered verbs (plus the two seed
 * writes the conformance contract itself uses to mark an item stock-tracked). Every step must succeed.
 */
export const SCRIPTED_PATHS = {
  /** The A10 documents engine: quote, accepted, converted to an order, the order to an invoice, issued, paid. */
  'verkauf.quote_order_invoice_pay': (fx) => {
    const c = salesBook(fx, 'gqo');
    const q = must(fx, 'quotes_create', { contactId: c, validUntil: '2027-01-31', lines: [{ description: 'Leistung', unitPriceMinor: 200000, taxCode: 'UST81' }], idempotencyKey: 'gqo-quote' });
    must(fx, 'quotes_send', { quoteId: q.document.id, idempotencyKey: 'gqo-send' });
    must(fx, 'quotes_accept', { quoteId: q.document.id, actor: 'Kundin', idempotencyKey: 'gqo-accept' });
    const order = must(fx, 'quotes_convert', { quoteId: q.document.id, to: 'order', idempotencyKey: 'gqo-to-order' });
    const orderId = order.document?.id ?? order.target?.id ?? order.documentId ?? order.targetId;
    must(fx, 'transition_document', { documentId: orderId, to: 'issued', idempotencyKey: 'gqo-order-issue' });
    must(fx, 'transition_document', { documentId: orderId, to: 'sent', idempotencyKey: 'gqo-order-send' });
    must(fx, 'transition_document', { documentId: orderId, to: 'confirmed', idempotencyKey: 'gqo-order-confirm' });
    const inv = must(fx, 'convert_document', { documentId: orderId, toType: 'invoice', idempotencyKey: 'gqo-to-invoice' });
    const invoiceId = inv.document?.id ?? inv.target?.id ?? inv.documentId ?? inv.targetId;
    must(fx, 'issue_invoice', { invoiceId, idempotencyKey: 'gqo-issue' });
    // Gross 2'162.00 (2'000.00 plus 8.1%): 2'118.76 paid, a net Skonto of 40.00 whose 3.24 MWST the engine reverses.
    must(fx, 'record_payment', {
      direction: 'incoming',
      date: '2026-07-10',
      amountMinor: 211876,
      bankAccountId: fx.accId('1020'),
      allocations: [{ documentId: invoiceId, amountMinor: 211876, skontoMinor: 4000 }],
      intent: 'post_payment',
      idempotencyKey: 'gqo-pay',
    });
  },

  /** The D03 order with delivery: quote to sales order, confirm, deliver, invoice, issue, a partial then the rest. */
  'verkauf.sales_order_delivery_invoice': (fx) => {
    const c = salesBook(fx, 'gso');
    const s = stockItem(fx, 'gso');
    const o = must(fx, 'sales_order_create', { contactId: c, lines: [{ itemId: s.itemId, quantityMilli: 4000, unitPriceMinor: 5000, taxCode: 'UST81' }], idempotencyKey: 'gso-order' });
    must(fx, 'sales_order_confirm', { salesOrderId: o.salesOrder.id, idempotencyKey: 'gso-confirm' });
    const n = must(fx, 'delivery_note_create', { salesOrderId: o.salesOrder.id, locationId: s.locationId, idempotencyKey: 'gso-note' });
    must(fx, 'delivery_note_issue', { deliveryNoteId: n.deliveryNote.id, actor: 'Lageristin', idempotencyKey: 'gso-ship' });
    const inv = must(fx, 'sales_order_invoice', { salesOrderId: o.salesOrder.id, actor: 'Sachbearbeiterin', idempotencyKey: 'gso-invoice' });
    const invoiceId = inv.invoice?.id ?? inv.document?.id ?? inv.invoiceId;
    must(fx, 'issue_invoice', { invoiceId, idempotencyKey: 'gso-issue' });
    // Gross 216.20: 100.00 first, the rest 116.20 later.
    must(fx, 'record_payment', { direction: 'incoming', date: '2026-07-05', amountMinor: 10000, bankAccountId: fx.accId('1020'), allocations: [{ documentId: invoiceId, amountMinor: 10000 }], intent: 'post_payment', idempotencyKey: 'gso-pay-1' });
    must(fx, 'record_payment', { direction: 'incoming', date: '2026-07-12', amountMinor: 11620, bankAccountId: fx.accId('1020'), allocations: [{ documentId: invoiceId, amountMinor: 11620 }], intent: 'post_payment', idempotencyKey: 'gso-pay-2' });
  },

  /** A sales order straight from an accepted quote, then cancelled before any delivery. */
  'verkauf.sales_order_from_quote_cancel': (fx) => {
    const c = salesBook(fx, 'gsq');
    const q = must(fx, 'quotes_create', { contactId: c, validUntil: '2027-01-31', lines: [{ description: 'Montage', unitPriceMinor: 50000 }], idempotencyKey: 'gsq-quote' });
    must(fx, 'quotes_send', { quoteId: q.document.id, idempotencyKey: 'gsq-send' });
    must(fx, 'quotes_accept', { quoteId: q.document.id, actor: 'Kundin', idempotencyKey: 'gsq-accept' });
    const so = must(fx, 'sales_order_from_quote', { quoteId: q.document.id, idempotencyKey: 'gsq-so' });
    must(fx, 'sales_order_cancel', { salesOrderId: so.salesOrder.id, idempotencyKey: 'gsq-cancel' });
  },

  /** An issued invoice, a partial credit note issued against it, and a cancelled second invoice. */
  'verkauf.credit_note_and_cancel': (fx) => {
    const c = salesBook(fx, 'gcn');
    const invoiceId = issuedInvoice(fx, 'gcn-a', c, 100000);
    const cn = must(fx, 'create_credit_note', { fromInvoiceId: invoiceId, mode: 'partial', amountMinor: 20000, reason: 'Kulanz', idempotencyKey: 'gcn-cn' });
    must(fx, 'issue_credit_note', { creditNoteId: cn.creditNote?.id ?? cn.document?.id ?? cn.creditNoteId, idempotencyKey: 'gcn-cn-issue' });
    const second = issuedInvoice(fx, 'gcn-b', c, 30000);
    must(fx, 'transition_document', { documentId: second, to: 'cancelled', idempotencyKey: 'gcn-cancel' });
  },

  /** An overdue invoice, a Mahnlauf with a booked fee, the invoice and the fee paid. */
  'verkauf.dunning_fee_paid': (fx) => {
    const c = salesBook(fx, 'gdf');
    const invoiceId = issuedInvoice(fx, 'gdf', c, 100000);
    must(fx, 'set_dunning_config', {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 3000, bookFee: true, feeIncomeAccountId: fx.accId('3200'), showInterest: true, interestBp: 500 },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: 'gdf-cfg',
    });
    const proposed = must(fx, 'propose_dunning_run', { idempotencyKey: 'gdf-propose' });
    const issued = must(fx, 'issue_dunning_run', { runId: proposed.runId, confirmed: true, idempotencyKey: 'gdf-issue-run' });
    const item = issued.items.find((i) => i.documentId === invoiceId);
    must(fx, 'record_payment', {
      direction: 'incoming',
      date: '2026-07-16',
      amountMinor: 108100 + 3000,
      bankAccountId: fx.accId('1020'),
      allocations: [{ documentId: invoiceId, amountMinor: 108100 }, { dunningItemId: item.id, amountMinor: 3000 }],
      intent: 'post_payment',
      idempotencyKey: 'gdf-pay',
    });
  },

  /** A purchase order sent, received in full, its bill captured and posted, then voided. */
  'einkauf.po_receipt_bill_void': (fx) => {
    const s = purchasing(fx, 'gpo');
    const po = must(fx, 'po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 10, unitPriceRappen: 10000 }], idempotencyKey: 'gpo-po' });
    must(fx, 'po_send', { poId: po.poId, actor: 'Einkäuferin', idempotencyKey: 'gpo-send' });
    const lineId = must(fx, 'po_get', { poId: po.poId }).lines[0].id;
    must(fx, 'receipt_record', { poId: po.poId, locationId: s.locationId, lines: [{ poLineId: lineId, qty: 10 }], actor: 'Lagerist', idempotencyKey: 'gpo-recv' });
    const bill = must(fx, 'create_vendor_bill', {
      vendorId: s.vendorId,
      billDate: '2026-03-05',
      dueDate: '2026-04-04',
      vendorReference: 'GL-PO-0001',
      amountMinor: 108100,
      amountIsGross: true,
      taxCode: 'VST-M',
      expenseAccountId: fx.accId('4000'),
      idempotencyKey: 'gpo-bill',
    });
    must(fx, 'post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: 'gpo-post' });
    must(fx, 'void_vendor_bill', { vendorBillId: bill.vendorBillId, reason: 'Doppelt erfasst', date: '2026-03-06', idempotencyKey: 'gpo-void' });
  },

  /** A goods receipt document (draft, lines, posted, reversed) on a sent order, and a bill paid with Skonto. */
  'einkauf.goods_receipt_reverse_bill_skonto': (fx) => {
    const s = purchasing(fx, 'ggr');
    const po = must(fx, 'po_upsert', { supplierContactId: s.vendorId, lines: [{ itemId: s.itemId, qty: 6, unitPriceRappen: 10000 }], idempotencyKey: 'ggr-po' });
    must(fx, 'po_send', { poId: po.poId, idempotencyKey: 'ggr-send' });
    const lineId = must(fx, 'po_get', { poId: po.poId }).lines[0].id;
    const gr = must(fx, 'goods_receipt_create', { poId: po.poId, receivedAt: '2026-03-04', defaultLocationId: s.locationId, idempotencyKey: 'ggr-gr' });
    must(fx, 'goods_receipt_upsert_lines', { grId: gr.goodsReceipt.id, ops: [{ op: 'add', poLineId: lineId, qty: 4 }], idempotencyKey: 'ggr-line' });
    must(fx, 'goods_receipt_post', { grId: gr.goodsReceipt.id, idempotencyKey: 'ggr-post' });
    must(fx, 'goods_receipt_reverse', { grId: gr.goodsReceipt.id, reason: 'Falsch erfasst', idempotencyKey: 'ggr-reverse' });
    const bill = must(fx, 'record_expense', {
      vendorId: s.vendorId,
      billDate: '2026-03-01',
      dueDate: '2026-03-31',
      vendorReference: 'GL-GR-0002',
      amountMinor: 100000,
      amountIsGross: true,
      taxCode: 'VST-M',
      expenseAccountId: fx.accId('6500'),
      idempotencyKey: 'ggr-bill',
    });
    // Gross 1'000.00: 978.38 paid, a net Skonto of 20.00 whose 1.62 Vorsteuer the engine reverses.
    must(fx, 'record_payment', {
      direction: 'outgoing',
      date: '2026-03-08',
      amountMinor: 97838,
      bankAccountId: fx.accId('1020'),
      allocations: [{ vendorBillId: bill.vendorBillId, amountMinor: 97838, skontoMinor: 2000 }],
      intent: 'post_payment',
      idempotencyKey: 'ggr-pay',
    });
  },
  /**
   * K6-M2 (R35): cost centres on revenue and expense lines, through the manual door and through A17's vendor bill
   * (a line on one cost centre and a line split across two), so a poster that drops the cost centre fails here.
   */
  'kostenstellen.manual_and_bill': (fx) => {
    must(fx, 'vat_seed_defaults', {});
    must(fx, 'set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const ccA = must(fx, 'create_cost_center', { code: 'KS-100', name: 'Golden Werkstatt', idempotencyKey: 'gks-cc-a' });
    const ccB = must(fx, 'create_cost_center', { code: 'KS-200', name: 'Golden Verwaltung', idempotencyKey: 'gks-cc-b' });
    const a = ccA.costCenter?.id ?? ccA.costCenterId ?? ccA.id;
    const b = ccB.costCenter?.id ?? ccB.costCenterId ?? ccB.id;
    must(fx, 'post_entry', {
      date: '2026-04-10',
      source: 'manual',
      description: 'Golden Erlös mit Kostenstelle',
      idempotencyKey: 'gks-rev',
      lines: [
        { account: fx.accId('1020'), debit: 64000 },
        { account: fx.accId('3200'), credit: 40000, costCenter: a },
        { account: fx.accId('3200'), credit: 24000, costCenter: b },
      ],
    });
    must(fx, 'post_entry', {
      date: '2026-04-11',
      source: 'manual',
      description: 'Golden Aufwand mit Kostenstelle',
      idempotencyKey: 'gks-exp',
      lines: [
        { account: fx.accId('6500'), debit: 15500, costCenter: b },
        { account: fx.accId('1020'), credit: 15500 },
      ],
    });
    // A split over cost centres is the workspace's choice (`bills.line_split`, default off); this book turns it on.
    must(fx, 'settings_set', { key: 'bills.line_split', value: 'on', idempotencyKey: 'gks-split-on' });
    const vendor = must(fx, 'create_contact', { partyRole: 'vendor', name: 'Golden Kostenstelle Lieferant GmbH', idempotencyKey: 'gks-vendor' });
    const bill = must(fx, 'create_vendor_bill', {
      vendorId: vendor.contact.id,
      billDate: '2026-04-12',
      dueDate: '2026-05-12',
      vendorReference: 'GL-KS-0001',
      lines: [
        { text: 'Werkzeug', amountMinor: 32430, taxCode: 'VST-M', accountId: fx.accId('4000'), costCenterId: a },
        {
          text: 'Büromaterial',
          amountMinor: 21620,
          taxCode: 'VST-I',
          accountId: fx.accId('6500'),
          splits: [
            { costCenterId: a, percent: 25 },
            { costCenterId: b, percent: 75 },
          ],
        },
      ],
      idempotencyKey: 'gks-bill',
    });
    must(fx, 'post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: 'gks-post' });
  },

  /** K6-M2: foreign currency through three posters (an EUR invoice, an EUR vendor bill, a USD manual entry). */
  'fremdwaehrung.invoice_bill_entry': (fx) => {
    const c = salesBook(fx, 'gfx');
    // The fixture's day is 2026-07-16; the rates are recorded the day before, inside the freshness window.
    for (const [cur, rate, key] of [['EUR', '0.9412', 'gfx-eur'], ['USD', '0.8015', 'gfx-usd']]) {
      must(fx, 'record_exchange_rate', { baseCurrency: cur, rate, asOf: '2026-07-15', source: 'manual', method: 'daily', idempotencyKey: key });
    }
    const doc = must(fx, 'create_document', {
      type: 'invoice',
      contactId: c,
      currency: 'EUR',
      dueDate: '2026-08-15',
      lines: [
        { description: 'Golden Lizenz', unitPriceMinor: 125000, taxCode: 'UST81' },
        { description: 'Golden Schulung', quantityMilli: 2500, unitPriceMinor: 18000, taxCode: 'UST81' },
      ],
      idempotencyKey: 'gfx-doc',
    });
    must(fx, 'issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'gfx-issue' });
    const vendor = must(fx, 'create_contact', { partyRole: 'vendor', name: 'Golden Fremdwährung Lieferant GmbH', idempotencyKey: 'gfx-vendor' });
    const bill = must(fx, 'create_vendor_bill', {
      vendorId: vendor.contact.id,
      billDate: '2026-07-15',
      dueDate: '2026-08-14',
      vendorReference: 'GL-FX-0001',
      currency: 'EUR',
      amountMinor: 54050,
      amountIsGross: true,
      taxCode: 'VST-M',
      expenseAccountId: fx.accId('4000'),
      idempotencyKey: 'gfx-bill',
    });
    must(fx, 'post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: 'gfx-post' });
    must(fx, 'post_entry', {
      date: '2026-07-15',
      source: 'manual',
      currency: 'USD',
      fxRate: '0.8015',
      description: 'Golden USD-Aufwand',
      idempotencyKey: 'gfx-usd-entry',
      lines: [
        { account: fx.accId('6500'), debit: 33333 },
        { account: fx.accId('1020'), credit: 33333 },
      ],
    });
  },

  /** K6-M2: every sales tax code of the default set on one issued invoice (output, zero, abroad, exempt). */
  'mwst.every_sales_code': (fx) => {
    const c = salesBook(fx, 'gms');
    const codes = ['UST81', 'UST26', 'UST38', 'EXPORT0', 'AUSLAND0', 'AUSGENOMMEN'];
    const doc = must(fx, 'create_document', {
      type: 'invoice',
      contactId: c,
      currency: 'CHF',
      dueDate: '2026-08-15',
      lines: codes.map((taxCode, i) => ({ description: `Golden Leistung ${taxCode}`, unitPriceMinor: 10000 + 1111 * (i + 1), taxCode })),
      idempotencyKey: 'gms-doc',
    });
    must(fx, 'issue_invoice', { invoiceId: doc.document.id, idempotencyKey: 'gms-issue' });
  },

  /** K6-M2: every purchase tax code of the default set on one posted vendor bill (Vorsteuer, Bezug, Einfuhr). */
  'mwst.every_purchase_code': (fx) => {
    must(fx, 'vat_seed_defaults', {});
    must(fx, 'set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const vendor = must(fx, 'create_contact', { partyRole: 'vendor', name: 'Golden Vorsteuer Lieferant GmbH', idempotencyKey: 'gmp-vendor' });
    const codes = ['VST-M', 'VST-M26', 'VST-M38', 'VST-I', 'VST-I26', 'VST-I38', 'BEZUG', 'IMPORT'];
    const bill = must(fx, 'create_vendor_bill', {
      vendorId: vendor.contact.id,
      billDate: '2026-05-04',
      dueDate: '2026-06-03',
      vendorReference: 'GL-MW-0001',
      lines: codes.map((taxCode, i) => ({ text: `Golden Bezug ${taxCode}`, amountMinor: 20000 + 777 * (i + 1), taxCode, accountId: fx.accId(i % 2 === 0 ? '4000' : '6500') })),
      idempotencyKey: 'gmp-bill',
    });
    must(fx, 'post_vendor_bill', { vendorBillId: bill.vendorBillId, idempotencyKey: 'gmp-post' });
  },
};


/** A path that must post: a scripted path whose verbs all answered ok but booked nothing proves nothing. */
function mustPost(fx, path) {
  const n = fx.deps.store.db.prepare('SELECT COUNT(*) AS n FROM journal_entry WHERE workspace_id = ?').get(fx.workspaceId).n;
  if (n === 0) throw new Error(`golden path ${path} posted nothing`);
}

Object.assign(SCRIPTED_PATHS, {
  /** K6R3-L3 (K6 round-3 critic): the recurring tick's AUTO-ISSUE path: the Serie issues its invoice and posts it. */
  'recurring.auto_issue': (fx) => {
    const c = salesBook(fx, 'gra');
    must(fx, 'create_recurring_schedule', {
      contactId: c,
      lines: [{ description: 'Golden Wartung', unitPriceMinor: 120000, taxCode: 'UST81' }],
      interval: 'monthly',
      anchorDate: '2026-07-16',
      autoIssue: true,
      idempotencyKey: 'gra-seed',
    });
    must(fx, 'run_due_recurring', { asOf: '2026-07-16T09:00:00.000Z', until: '2026-07-16', confirm: true });
    mustPost(fx, 'recurring.auto_issue');
  },

  /** G24 K6b (the corpus posts every event): an approved claim credited to the owner's current account (D240). */
  'spesen.owner_account': (fx) => {
    const contactId = must(fx, 'create_contact', { partyRole: 'vendor', name: 'Golden Mitarbeiterin', idempotencyKey: 'gow-ct' }).contact.id;
    const employeeId = must(fx, 'hr_employee_upsert', {
      employee: { firstName: 'Gina', lastName: 'Golden', ahvNr: '756.1234.5678.97', employmentPct: 100, startsOn: '2026-01-01', actorRef: 'claimant', contactId },
      idempotencyKey: 'gow-emp',
    }).employeeId;
    const claimId = must(fx, 'expense_claim_create', { employeeId, title: 'Golden Reise', idempotencyKey: 'gow-c' }).claimId;
    must(fx, 'expense_line_upsert', { claimId, line: { expenseDate: '2026-06-15', category: 'travel', amountMinor: 4321 }, idempotencyKey: 'gow-l' });
    must(fx, 'expense_claim_submit', { claimId, idempotencyKey: 'gow-s' });
    // The conformance contract's own four-eyes seed write: the claim was created by the claimant, not the approver.
    fx.deps.store.db.prepare("UPDATE expense_claim SET created_by = 'claimant' WHERE workspace_id = ? AND id = ?").run(fx.workspaceId, claimId);
    fx.deps.actor = 'studio';
    must(fx, 'expense_claim_approve', { claimId, confirm: true, idempotencyKey: 'gow-ap' });
    must(fx, 'settings_set', { key: 'spesen.owner_account', value: '2850', idempotencyKey: 'gow-set' });
    must(fx, 'expense_claim_reimburse', { claimId, payoutMode: 'owner_account', reason: 'Golden Privatkonto', confirm: true, idempotencyKey: 'gow-pay' });
    mustPost(fx, 'spesen.owner_account');
  },

  /** G24 K6b (the corpus posts every event): an asset bought below the capitalisation limit is expensed. */
  'anlagen.below_threshold_expense': (fx) => {
    must(fx, 'settings_set', { key: 'assets.capitalise_min_rappen', value: 100000, idempotencyKey: 'gab-set' });
    const cat = must(fx, 'asset_category_create', {
      code: 'GOLD-KLEIN',
      name: 'Kleingeräte',
      depreciationMethod: 'straight_line',
      usefulLifeMonths: 36,
      glAssetAccountId: fx.accId('1500'),
      glAccumDeprAccountId: fx.accId('1510'),
      glDeprExpenseAccountId: fx.accId('6800'),
      idempotencyKey: 'gab-cat',
    });
    const asset = must(fx, 'asset_create', { categoryId: cat.category.id, name: 'Golden Bohrmaschine', acquisitionDate: '2026-03-15', acquisitionCostRappen: 45000, idempotencyKey: 'gab-asset' });
    must(fx, 'asset_acquire', { assetId: asset.asset.id, date: '2026-03-15', acquisitionCostRappen: 45000, creditAccountId: fx.accId('1020'), idempotencyKey: 'gab-acq' });
    mustPost(fx, 'anlagen.below_threshold_expense');
  },
});

Object.assign(SCRIPTED_PATHS, {
  /**
   * G24 K6b (the corpus posts every event): a Mahngebühr a hard period lock skipped at issue, booked once the period
   * reopens (C8's recovery through issue_dunning_run under its own key): the event `dunning fee recovered`.
   */
  'verkauf.dunning_fee_recovered': (fx) => {
    const c = salesBook(fx, 'gdr');
    issuedInvoice(fx, 'gdr', c, 100000);
    must(fx, 'set_dunning_config', {
      levels: [
        { level: 1, daysOverdue: 10, feeMinor: 2000, bookFee: true, feeIncomeAccountId: fx.accId('3200') },
        { level: 2, daysOverdue: 20, feeMinor: 0 },
        { level: 3, daysOverdue: 30, feeMinor: 0 },
      ],
      idempotencyKey: 'gdr-cfg',
    });
    must(fx, 'lock_period', { period: '2026-07', kind: 'hard', idempotencyKey: 'gdr-lock' });
    const proposed = must(fx, 'propose_dunning_run', { idempotencyKey: 'gdr-propose' });
    const issued = must(fx, 'issue_dunning_run', { runId: proposed.runId, confirmed: true, idempotencyKey: 'gdr-issue' });
    if (issued.feeSkippedReason !== 'period_locked') throw new Error(`golden path verkauf.dunning_fee_recovered: the fee was not deferred: ${JSON.stringify(issued)}`);
    must(fx, 'unlock_period', { period: '2026-07', reason: 'Golden Korrektur', idempotencyKey: 'gdr-unlock' });
    const recovered = must(fx, 'issue_dunning_run', { runId: proposed.runId, confirmed: true, idempotencyKey: 'gdr-recover' });
    if (recovered.feeRecovered !== true) throw new Error(`golden path verkauf.dunning_fee_recovered: no recovery: ${JSON.stringify(recovered)}`);
  },

  /**
   * G24 K6b (the corpus posts every event): a 0.00 payout whose members fall in an earlier MWST period than the
   * payout day: the members are booked on an entry of their own period (`payout plan side posted`, D216 critic F3).
   */
  'settlement.payout_earlier_period': (fx) => {
    const clearing = must(fx, 'create_account', { number: '1095', name: 'Durchlaufkonto Plattform', type: 'asset', idempotencyKey: 'gsp-1095' }).accountId;
    must(fx, 'set_settlement_template', {
      system: 'Musterplattform',
      processor: 'Beispielzahl',
      clearingAccountId: clearing,
      kinds: { sale: { action: 'book', accountId: fx.accId('3400'), taxCode: null }, processing_fee: { action: 'book', accountId: fx.accId('6900'), taxCode: null } },
      idempotencyKey: 'gsp-tpl',
    });
    must(fx, 'import_settlement', {
      settlement: {
        schema: 'till-settlement/v1',
        source: { system: 'Musterplattform', processor: 'Beispielzahl' },
        events: [
          { id: 'gsp-sale-1', kind: 'sale', day: '2026-03-02', currency: 'CHF', amount: '7.00', net: '7.00', vat: null, refs: { payoutId: 'gsp-po-1' } },
          { id: 'gsp-fee-1', kind: 'processing_fee', day: '2026-03-02', currency: 'CHF', amount: '-7.00', net: '-7.00', vat: null, refs: { payoutId: 'gsp-po-1' } },
          { id: 'gsp-payout-1', kind: 'bank_payout', day: '2026-07-03', currency: 'CHF', amount: '0.00', net: '0.00', vat: null, refs: { payoutId: 'gsp-po-1' } },
        ],
      },
      idempotencyKey: 'gsp-imp',
    });
    const open = must(fx, 'settlement_open_payouts', {});
    const plan = open.payouts?.find((p) => p.payoutEventId === 'gsp-payout-1')?.plan;
    if (plan === undefined) throw new Error(`golden path settlement.payout_earlier_period: no plan: ${JSON.stringify(open)}`);
    must(fx, 'book_settlement_payout', { system: 'Musterplattform', processor: 'Beispielzahl', payoutEventId: 'gsp-payout-1', planSha256: plan.planSha256, idempotencyKey: 'gsp-book' });
    mustPost(fx, 'settlement.payout_earlier_period');
  },
});

Object.assign(SCRIPTED_PATHS, {
  /**
   * G24 K6b (the corpus posts every event): a March list whose only line is a negative net, under
   * `payroll.negative_net` = carry_forward and `payroll.claim_only_list` = post (Lohn US-Q02.9, R-L21): the claim-only
   * run posts its two claim lines, the event `net claim run posted`. SYNTHETIC: invented person and account.
   */
  'lohn.claim_only_run': (fx) => {
    fx.deps.actor = 'studio';
    const employeeId = must(fx, 'hr_employee_upsert', {
      employee: { firstName: 'Gabi', lastName: 'Golden', ahvNr: '756.1234.5678.97', employmentPct: 100, startsOn: '2026-01-01' },
      idempotencyKey: 'gcr-emp',
    }).employeeId;
    const bankAccountId = must(fx, 'create_bank_account', { name: 'Golden Lohnkonto', iban: 'CH9300762011623852957', ledgerAccountId: fx.accId('1020'), idempotencyKey: 'gcr-bank' }).bankAccountId;
    must(fx, 'create_account', { number: '1140', name: 'Vorschüsse und Darlehen', type: 'asset', idempotencyKey: 'gcr-1140' });
    must(fx, 'settings_set', { key: 'payroll.pay_net', value: 'on', idempotencyKey: 'gcr-on' });
    must(fx, 'settings_set', { key: 'payroll.negative_net', value: 'carry_forward', idempotencyKey: 'gcr-carry' });
    must(fx, 'settings_set', { key: 'payroll.claim_only_list', value: 'post', idempotencyKey: 'gcr-post' });
    const run = must(fx, 'payroll_net_pay', { runMonth: '2026-03', bankAccountId, lines: [{ employeeId, netMinor: -6215 }], confirm: true, idempotencyKey: 'gcr-run' });
    if (run.claimRunId === undefined) throw new Error(`golden path lohn.claim_only_run: no claim-only run: ${JSON.stringify(run)}`);
    mustPost(fx, 'lohn.claim_only_run');
  },
});

Object.assign(SCRIPTED_PATHS, {
  /**
   * D341 (bills-credit): a euro credit of several VAT codes set off against a euro bill booked at another rate: the
   * realised difference goes from 2000 to 4906 (`vendor credit applied`). A second credit is voided with its set-off,
   * so both reversals are recorded. SYNTHETIC: invented supplier, amounts and rates.
   */
  'einkauf.euro_credit_applied': (fx) => {
    must(fx, 'vat_seed_defaults', {});
    must(fx, 'set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    const vendorId = must(fx, 'create_contact', { partyRole: 'vendor', name: 'Golden Papier SARL', idempotencyKey: 'gec-v' }).contact.id;
    must(fx, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-06-01', idempotencyKey: 'gec-r1' });
    const lines = [
      { text: 'Papier', amountMinor: 54050, taxCode: 'VST-M', accountId: fx.accId('6500') },
      { text: 'Fachbuch', amountMinor: 10260, taxCode: 'VST-M26', accountId: fx.accId('6500') },
    ];
    const billId = must(fx, 'record_expense', { vendorId, billDate: '2026-06-01', dueDate: '2026-07-01', vendorReference: 'GEC-1', currency: 'EUR', lines, idempotencyKey: 'gec-b' }).vendorBillId;
    must(fx, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.92', asOf: '2026-06-15', idempotencyKey: 'gec-r2' });
    for (const n of ['a', 'b']) {
      const creditLines = lines.map((l, i) => ({ ...l, amountMinor: i === 0 ? 10810 : 2052 }));
      const id = must(fx, 'create_vendor_credit', { vendorId, creditDate: '2026-06-15', vendorReference: `GEC-G${n}`, currency: 'EUR', lines: creditLines, idempotencyKey: `gec-c${n}` }).vendorCreditId;
      must(fx, 'post_vendor_credit', { vendorCreditId: id, idempotencyKey: `gec-p${n}` });
      must(fx, 'apply_vendor_credit', { vendorCreditId: id, applications: [{ vendorBillId: billId, amountMinor: 12862 }], date: '2026-06-20', idempotencyKey: `gec-a${n}` });
      if (n === 'b') must(fx, 'void_vendor_credit', { vendorCreditId: id, date: '2026-06-25', idempotencyKey: 'gec-x' });
    }
    mustPost(fx, 'einkauf.euro_credit_applied');
  },
});

Object.assign(SCRIPTED_PATHS, {
  /**
   * A47: a euro Anzahlung of 324.30 paid at 0.95 and used at other rates, each difference in an entry of its own against
   * 4906 (`supplier prepayment difference booked`): set off against a bill booked at 0.93, taken back with all its
   * entries, set off again in part, the rest partly refunded and partly written off. SYNTHETIC: invented supplier, amounts and rates.
   */
  'einkauf.euro_prepayment_used': (fx) => {
    must(fx, 'vat_seed_defaults', {});
    must(fx, 'set_vat_method', { vatMethod: 'effektiv', vatAccounting: 'soll' });
    must(fx, 'create_account', { number: '1190', name: 'Geleistete Anzahlungen', type: 'asset', idempotencyKey: 'gep-1190' });
    const vendorId = must(fx, 'create_contact', { partyRole: 'vendor', name: 'Golden Kessel GmbH', idempotencyKey: 'gep-v' }).contact.id;
    must(fx, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.95', asOf: '2026-03-15', idempotencyKey: 'gep-r1' });
    const supplierPrepaymentId = must(fx, 'create_supplier_prepayment', { vendorId, amountMinor: 32430, currency: 'EUR', date: '2026-03-15', bankAccountId: fx.accId('1020'), idempotencyKey: 'gep-p' }).supplierPrepaymentId;
    must(fx, 'record_exchange_rate', { baseCurrency: 'EUR', rate: '0.93', asOf: '2026-05-20', idempotencyKey: 'gep-r2' });
    const lines = [{ text: 'Kessel', amountMinor: 108100, taxCode: 'VST-M', accountId: fx.accId('6500') }];
    const vendorBillId = must(fx, 'record_expense', { vendorId, billDate: '2026-05-20', dueDate: '2026-06-20', vendorReference: 'GEP-1', currency: 'EUR', lines, idempotencyKey: 'gep-b' }).vendorBillId;
    const { applicationId } = must(fx, 'apply_supplier_prepayment', { supplierPrepaymentId, vendorBillId, amountMinor: 32430, date: '2026-05-21', idempotencyKey: 'gep-a1' });
    must(fx, 'release_supplier_prepayment_application', { applicationId, date: '2026-05-25', reason: 'Falsche Rechnung', idempotencyKey: 'gep-x' });
    must(fx, 'apply_supplier_prepayment', { supplierPrepaymentId, vendorBillId, amountMinor: 10033, date: '2026-05-26', idempotencyKey: 'gep-a2' });
    must(fx, 'refund_supplier_prepayment', { supplierPrepaymentId, amountMinor: 12397, date: '2026-05-27', bankAccountId: fx.accId('1020'), idempotencyKey: 'gep-f' });
    must(fx, 'write_off_supplier_prepayment', { supplierPrepaymentId, amountMinor: 10000, date: '2026-05-28', reason: 'Konkurs', idempotencyKey: 'gep-w' });
    mustPost(fx, 'einkauf.euro_prepayment_used');
  },
});

/** Run one corpus path on a fresh fixture and read back its journal and statuses. */
function recordOne(run) {
  const fx = fixture();
  try {
    run(fx);
    return {
      journal: journalOf(fx.deps.store, fx.workspaceId),
      statuses: statusesOf(fx.deps.store, fx.workspaceId),
      keys: keysOf(fx.deps.store, fx.workspaceId),
    };
  } finally {
    fx.deps.store.close();
  }
}

/**
 * The whole corpus, recorded: `{ scenarios: { verb: {journal, statuses} }, paths: { name: {journal, statuses} } }`.
 * A scenario whose single call fails is recorded with its failure code, so a later commit that makes it succeed (or
 * fail differently) shows up too. A scenario that posts nothing and moves no family row records only its status map.
 */
export function recordCorpus() {
  const scenarios = {};
  for (const a of ACTIONS) {
    if (a.kind !== 'write') continue;
    const scenario = SCENARIOS[a.name];
    if (scenario === undefined) continue;
    let failed;
    const rec = recordOne((fx) => {
      const r = a.run(seatFor(fx, a.name), scenario(fx));
      if (r?.ok !== true) failed = r?.error ?? 'not_ok';
    });
    scenarios[a.name] = failed === undefined ? rec : { ...rec, failed };
  }
  const paths = {};
  for (const [name, run] of Object.entries(SCRIPTED_PATHS)) paths[name] = recordOne(run);
  return { scenarios, paths };
}

/** The journal half of a recorded corpus (what `golden-journal.json` holds). */
export function journalHalf(corpus) {
  const strip = (obj) => Object.fromEntries(Object.entries(obj).map(([k, { keys: _keys, ...rest }]) => [k, rest]));
  return { scenarios: strip(corpus.scenarios), paths: strip(corpus.paths) };
}

/** The key half of a recorded corpus (what `golden-keys.json` holds): only paths that post. */
export function keyHalf(corpus) {
  const pick = (obj) => Object.fromEntries(Object.entries(obj).filter(([, r]) => r.keys.length > 0).map(([k, r]) => [k, r.keys]));
  return { scenarios: pick(corpus.scenarios), paths: pick(corpus.paths) };
}

/** The serialised form: one corpus path per line, so a diff names the path that moved. */
export function serialise(corpus) {
  const section = (obj) =>
    Object.keys(obj)
      .sort()
      .map((k) => `    ${JSON.stringify(k)}: ${JSON.stringify(obj[k])}`)
      .join(',\n');
  return `{\n  "scenarios": {\n${section(corpus.scenarios)}\n  },\n  "paths": {\n${section(corpus.paths)}\n  }\n}\n`;
}

export function readGolden() {
  return JSON.parse(readFileSync(GOLDEN_FILE, 'utf8'));
}

export function readGoldenKeys() {
  return JSON.parse(readFileSync(GOLDEN_KEYS_FILE, 'utf8'));
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv.includes('--record')) {
  const first = recordCorpus();
  const second = recordCorpus();
  const a = serialise(keyHalf(first));
  if (a !== serialise(keyHalf(second)) || serialise(journalHalf(first)) !== serialise(journalHalf(second))) {
    throw new Error('two recordings of the corpus differ: normalise the differing part before recording');
  }
  if (!process.argv.includes('--keys-only')) writeFileSync(GOLDEN_FILE, serialise(journalHalf(first)));
  writeFileSync(GOLDEN_KEYS_FILE, a);
  process.stdout.write(`recorded ${GOLDEN_FILE} and ${GOLDEN_KEYS_FILE}\n`);
  // The fixture's temp directories are removed by the contract's exit hook.
}

const adding = process.argv.indexOf('--add');
if (process.argv[1] === fileURLToPath(import.meta.url) && adding !== -1) {
  const name = process.argv[adding + 1];
  const run = SCRIPTED_PATHS[name];
  const [golden, goldenKeys] = [readGolden(), readGoldenKeys()];
  if (run === undefined) throw new Error(`no scripted path ${name}`);
  if (name in golden.paths) throw new Error(`${name} is already recorded: a recorded path is never re-recorded alone`);
  const [first, second] = [recordOne(run), recordOne(run)];
  if (JSON.stringify(first) !== JSON.stringify(second)) throw new Error('two recordings of the path differ: normalise the differing part before recording');
  const { keys, ...rest } = first;
  golden.paths[name] = rest;
  goldenKeys.paths[name] = keys;
  writeFileSync(GOLDEN_FILE, serialise(golden));
  writeFileSync(GOLDEN_KEYS_FILE, serialise(goldenKeys));
  process.stdout.write(`added ${name}\n`);
}
