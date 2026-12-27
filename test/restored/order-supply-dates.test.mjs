// THE NEXT INVOICE OF A PARTLY BILLED ORDER STATES THE SAME SUPPLY DATE IN A COMPANY AND IN ITS RESTORED COPY.
//
// An invoice line made from an order line states when the goods were supplied (MWSTG Art. 26 Abs. 2 lit. c), and that
// day decides the VAT period. A link from before the Lieferscheine were stored with it (1.0.0-beta.11 and earlier)
// takes its goods in the order of the links, which `orderSupplyDates.ts` read by the place of the row. A company
// restored by beta 7 to 11 holds the links of one order line sorted by a random id, so the rest of an order billed
// there carried another supply date than in the original (2031-08-08 against 2031-09-20 on one order of this book),
// on the invoice line and on the revenue line of the journal.
//
// The book was written and restored by the published beta 11 (`open.mjs`): order lines delivered on several days and
// billed in parts, credit notes in between, a rest open. Asserted: the links read in the order they were made, which in
// the company nobody restored is the order of the rows; and billing what is open, crediting a unit of two earlier
// invoices and billing again gives the same documents, the same dates and the same journal lines in both.

import test from 'node:test';
import assert from 'node:assert/strict';

import { makeContext } from '../../dist/core/context.js';
import { ledgerPorts } from '../../dist/core/ledger/index.js';
import { heldByNote, standingByNote } from '../../dist/core/sales/orderSupplyDates.js';
import { openBook } from './open.mjs';

const NAME = 'beta-11-orders-1';
const IN_TIME = "l.created_at, d.created_at, COALESCE(d.number, ''), dl.position";
const linksOf = (db, ws, order) =>
  db
    .prepare(
      `SELECT s.number || '/' || sl.sort AS line, d.number AS invoice, dl.position, l.qty
         FROM so_line_invoice l JOIN so_line sl ON sl.id = l.so_line_id JOIN sales_order s ON s.id = sl.sales_order_id
         JOIN document d ON d.workspace_id = l.workspace_id AND d.id = l.invoice_id
         JOIN document_line dl ON dl.workspace_id = l.workspace_id AND dl.document_id = l.invoice_id AND dl.id = l.invoice_line_id
        WHERE l.workspace_id = ? ORDER BY s.number, sl.sort, ${order}`,
    )
    .all(ws);

test('the links of an order line read in the order they were made: the rows of the company, not of its copy', (t) => {
  const book = openBook(NAME, t);
  const [original, copy] = book.companies;
  const made = linksOf(book.db, original, IN_TIME);
  assert.ok(made.length >= 20, `links ${made.length}`);
  assert.deepEqual(made, linksOf(book.db, original, 'l.rowid'), 'in a company nobody restored, time and place agree');
  assert.deepEqual(linksOf(book.db, copy, IN_TIME), made, 'the copy reads the same order');
  assert.notDeepEqual(linksOf(book.db, copy, 'l.rowid'), made, 'the book does not show the old restore any more');
});

test('billing the rest, crediting a unit and billing again states the same supply dates in the company and in its copy', (t) => {
  const book = openBook(NAME, t);
  const { db } = book;
  const all = (sql, ...a) => db.prepare(sql).all(...a);
  let key = 0;
  const act = (ws) => {
    const before = new Set(all('SELECT id FROM journal_entry WHERE workspace_id = ?', ws).map((r) => r.id));
    const run = (verb, input) => book.run(ws, verb, { ...input, idempotencyKey: `act-${ws.slice(-6)}-${key++}` });
    const docLines = (id) => all('SELECT position, quantity_milli AS q, substr(supply_date, 1, 10) AS day, substr(supply_period_end, 1, 10) AS until, line_total_minor AS net FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position', ws, id);
    const log = [];
    const bill = (order, tag) => {
      const r = run('sales_order_invoice', { salesOrderId: order.id });
      const id = r.invoice?.id ?? r.invoiceId ?? r.document?.id;
      const issued = r.ok && id ? run('issue_invoice', { invoiceId: id }) : null;
      log.push([order.number, tag, r.ok ? 'ok' : r.error, issued === null ? null : issued.ok ? 'issued' : issued.error, r.ok && id ? docLines(id) : null]);
    };
    for (const order of all('SELECT id, number FROM sales_order WHERE workspace_id = ? ORDER BY number', ws)) {
      bill(order, 'bill open');
      const invoices = all(
        `SELECT DISTINCT d.id, d.number FROM so_line_invoice l JOIN so_line s ON s.id = l.so_line_id JOIN document d ON d.id = l.invoice_id
          WHERE l.workspace_id = ? AND s.sales_order_id = ? AND d.type = 'invoice' AND d.status NOT IN ('draft', 'cancelled') ORDER BY d.number`,
        ws,
        order.id,
      );
      for (const at of [1, 0]) {
        const invoice = invoices[at];
        if (invoice === undefined) continue;
        const soLineId = all('SELECT l.so_line_id AS s FROM so_line_invoice l JOIN document_line dl ON dl.id = l.invoice_line_id WHERE l.workspace_id = ? AND l.invoice_id = ? AND dl.position = 1', ws, invoice.id)[0]?.s;
        const note = run('create_credit_note', { fromInvoiceId: invoice.id, mode: 'partial', lines: [{ position: 1, quantityMilli: 1000, soLineId }], reason: 'Retoure' });
        const id = note.creditNote?.id ?? note.document?.id;
        const issued = note.ok && id ? run('issue_credit_note', { creditNoteId: id }) : null;
        log.push([order.number, `credit 1 of ${invoice.number}`, note.ok ? 'ok' : note.error, issued === null ? null : issued.ok ? 'issued' : issued.error, note.ok && id ? docLines(id) : null]);
      }
      bill(order, 'bill again');
    }
    const numberOf = new Map(all('SELECT id, number FROM delivery_note WHERE workspace_id = ?', ws).map((r) => [r.id, r.number]));
    const ctx = makeContext(book.store, { workspaceId: ws, actor: 'studio', clock: book.deps.clock, ids: book.deps.ids, ...ledgerPorts({ store: book.store, workspaceId: ws, ids: book.deps.ids }) });
    const named = (m) => [...m].map(([k, v]) => [numberOf.get(k) ?? k, typeof v === 'object' ? v.qty : v]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const held = all('SELECT l.id, s.number, l.invoiced_qty AS inv, l.delivered_qty AS del FROM so_line l JOIN sales_order s ON s.id = l.sales_order_id WHERE l.workspace_id = ? ORDER BY s.number, l.sort', ws).map((l) => [l.number, l.inv, l.del, named(heldByNote(ctx, l.id)), named(standingByNote(ctx, l.id))]);
    const lines = all(
      `SELECT e.id, e.date, a.number, l.base_debit_minor AS d, l.base_credit_minor AS c, l.tax_code AS t, substr(l.supply_date, 1, 10) AS s
         FROM journal_entry e JOIN journal_line l ON l.entry_id = e.id JOIN account a ON a.id = l.account_id WHERE e.workspace_id = ? ORDER BY e.date, a.number, d, c, s`,
      ws,
    )
      .filter((l) => !before.has(l.id))
      .map(({ id: _id, ...l }) => l);
    return { log, held, lines };
  };
  const [original, copy] = book.companies.map(act);
  const billed = original.log.filter((x) => x[2] === 'ok' && x[3] === 'issued');
  assert.ok(billed.length >= 10, `acts that booked: ${billed.length}`);
  assert.ok(original.lines.some((l) => l.s !== null), 'journal lines with a supply date');
  assert.deepEqual(copy.log, original.log);
  assert.deepEqual(copy.held, original.held);
  assert.deepEqual(copy.lines, original.lines);
});
