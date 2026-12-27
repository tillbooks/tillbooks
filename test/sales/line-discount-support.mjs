// @ts-nocheck
/** A shop for the suites of the line discount (D04.3a). Invented data. */
import assert from 'node:assert/strict';
import { book } from './so-w0-support.mjs';

export function shop({ units = false, ...more } = {}) {
  const w = book({ name: 'Muster Handel GmbH', ...more });
  const must = (verb, input) => w.must(verb, { ...input, idempotencyKey: w.key('k') });
  if (units) must('settings_set', { key: 'items.units', value: 'on' });
  const customer = must('create_contact', { name: 'Muster Bau AG', partyRole: 'customer' }).contact.id;
  const item = (name, priceMinor) => must('create_item', { name, sku: `${name}-${w.workspaceId}`, unit: 'piece', kind: 'product', defaultUnitPriceMinor: priceMinor, defaultTaxCode: 'UST81' }).item.id;
  const rows = (sql, ...args) => w.store.db.prepare(sql).all(...args).map((r) => ({ ...r }));
  return {
    w, must, customer, item, rows,
    line: (quantityMilli, unitPriceMinor, discount, extra = {}) => ({ description: 'Beratung', quantityMilli, unitPriceMinor, taxCode: 'UST81', ...(discount === undefined ? {} : { discount }), ...extra }),
    doc: (lines, extra = {}) => must('create_document', { type: 'invoice', contactId: customer, lines, ...extra }),
    refused: (verb, input) => {
      const r = w.run(verb, { ...input, idempotencyKey: w.key('k') });
      assert.equal(r.ok, false, `${verb} was meant to be refused`);
      return r;
    },
    edit: (documentId, ops) => must('document_edit', { documentId, ops }),
    columns: (documentId) => rows('SELECT discount_kind AS kind, discount_value AS value, discount_qty AS qty, line_total_minor AS net FROM document_line WHERE document_id = ? ORDER BY position', documentId),
    issue: (invoiceId) => {
      must('issue_invoice', { invoiceId });
      return w.must('get_document', { documentId: invoiceId });
    },
    get: (documentId) => w.must('get_document', { documentId }),
  };
}

/**
 * A shop with a confirmed order of one line (or several), changeable after its confirmation. Whole quantities are goods billed
 * before they are delivered, so the order can be lowered; a service counts as delivered with the confirmation.
 */
export function ordered(line, more = {}) {
  const s = shop(more);
  s.must('settings_set', { key: 'sales_orders.edit_after_confirm', value: 'remainder' });
  s.must('settings_set', { key: 'sales_orders.invoicing_policy', value: 'ordered' });
  const lines = (Array.isArray(line) ? line : [line]).map((l, index) => {
    if (l.ancillary || l.itemId || l.quantityMilli % 1000 !== 0) return l;
    const itemId = s.item(`Ware ${index + 1}`, l.unitPriceMinor);
    s.w.store.db.prepare('UPDATE item SET track_stock = 1 WHERE id = ?').run(itemId);
    return { ...l, itemId };
  });
  const order = s.must('sales_order_create', { contactId: s.customer, lines });
  const id = order.salesOrder.id;
  s.must('sales_order_confirm', { salesOrderId: id });
  const soLines = () => s.rows('SELECT * FROM so_line WHERE sales_order_id = ? ORDER BY sort', id);
  const so = soLines()[0].id;
  const net = (invoiceId) => s.columns(invoiceId).map((c) => c.net);
  return {
    ...s, id, so, soLines, net, order,
    view: () => s.w.must('sales_order_get', { salesOrderId: id }),
    orderNet: () => s.w.must('sales_order_get', { salesOrderId: id }).totals.netMinor,
    bill: (quantityMilli, soLineId = so) => s.must('sales_order_invoice', { salesOrderId: id, ...(quantityMilli === undefined ? {} : { lines: [{ soLineId, quantityMilli }] }) }).invoiceId,
    drop: (invoiceId) => s.must('transition_document', { documentId: invoiceId, to: 'cancelled' }),
    set: (invoiceId, quantityMilli) => {
      const [l] = s.get(invoiceId).lines;
      return s.must('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId: l.id, fields: { quantityMilli } }] });
    },
    tooMuch: (invoiceId, quantityMilli) => {
      const [l] = s.get(invoiceId).lines;
      return s.refused('document_edit', { documentId: invoiceId, ops: [{ op: 'line_set', lineId: l.id, fields: { quantityMilli } }] });
    },
    raise: (quantityMilli, soLineId = so) => s.must('sales_order_update', { salesOrderId: id, lines: [{ soLineId, quantityMilli }] }),
    close: () => s.must('sales_order_close_remainder', { salesOrderId: id, reason: 'Rest entfällt' }),
    links: () => s.rows('SELECT qty, net_minor AS net FROM so_line_invoice WHERE so_line_id = ? ORDER BY rowid', so),
    credit: (fromInvoiceId, quantityMilli, linked = true) => {
      const id_ = s.must('create_credit_note', { fromInvoiceId, mode: 'partial', lines: [{ position: 1, quantityMilli, ...(linked ? { soLineId: so } : {}) }] }).document.id;
      s.must('issue_credit_note', { creditNoteId: id_ });
      return id_;
    },
    snapshot: () => JSON.stringify(['document', 'document_line', 'so_line', 'so_line_invoice', 'document_revision'].map((t) => s.rows(`SELECT * FROM ${t}`))),
  };
}
export const piece = (quantityMilli, unitPriceMinor, discount) => ({ description: 'Montage', quantityMilli, unitPriceMinor, taxCode: 'UST81', ...(discount ? { discount } : {}) });
export const pct = { percentBp: 1000 };
