// @ts-nocheck
/**
 * The book-day guard (engine-book-day, 12.12.2026; D267's follow-up recorded by name): the product has ONE calendar,
 * the book's day in `time.zone`, cut in ONE place per runtime: `src/core/time/day.ts` for the engine and its doors
 * (all of `src/`, `src/api` included since critic r1 EBD-1/EBD-2), `app/src/lib/bookDay.ts` for the Studio (EBD-7).
 * A new UTC day cut anywhere else (the clock sliced, the machine's clock cut, a stored instant sliced,
 * `substr(created_at, 1, 10)` in SQL, `utcDayOf(`) fails this file until it goes through a chokepoint or joins the list
 * below WITH its reason.
 *
 * The list is short on purpose and has two kinds:
 *  - GIVEN: the slice reads a day that arrived as a day (a caller's input, a day the source states, a stored column
 *    that holds a day). Never re-cut through a zone.
 *  - KEPT: an act day left on UTC on purpose, each with the reason. A row that no longer matches a line fails too, so
 *    the list cannot rot into blanket cover.
 *
 * Matching is by file and a piece of the line's text, not by line number, so an unrelated edit above a line does not
 * move it off the list. The scanner and its patterns: `./book-day-scan.mjs`. Inventory: docs/planning/engine-book-day-inventory.md.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { scanAll, scanSource } from './book-day-scan.mjs';

const BANK_FALLBACK =
  'KEPT: the fallback day of a bank line the bank sent with neither booking nor value date (its import instant). Its ' +
  'readers cut it in SQL range filters and in JS alike; all stay on one calendar, the UTC day of the import instant. ' +
  'A dated line (every camt, MT940 and CSV line that carries a date) never reaches it. Follow-up: a SQL book-day function';
const STATEMENT_FALLBACK =
  'KEPT: the fallback day of a statement without a to_date (its import instant), read in SQL and JS alike; one calendar ' +
  'with the bank-line fallback';
const PO_LEGACY =
  'KEPT: the fallback of a legacy NULL purchase_order.order_date, which the one-time D236 migration backfills with the UTC ' +
  'cut; every reader agrees with the backfilled rows';
const RECEIVED_DAY = 'GIVEN: goods_receipt.received_at holds a day (the caller\'s, or the receipt act\'s book day)';
const MOVED_DAY =
  'GIVEN: stock_movement.moved_at holds a day: its one INSERT (writeMovement) gets the caller\'s effectiveDate cut to ten ' +
  'characters, or a receipt, return, delivery or count day; none of them writes an instant';
const DUE =
  'GIVEN: the recurrence anchor is task.due_at as the user WROTE it (the series keeps its written calendar and time of ' +
  'day); the due BUCKET and the reminders read it through the chokepoint (critic r2 R2-1, test/time/book-day-moments)';
const DISPOSED = 'GIVEN: asset.disposed_at holds the disposal DATE the user gave; the slice takes its month';
const STORED_DAY = 'GIVEN: a stored day (the freeze day and the movement day are written as days)';
const STUDIO_DUE =
  'GIVEN: a task\'s dueAt / reminderAt is the day the person gave, stored as written; the engine reads it the same way ' +
  '(src/core/tasks, DUE), so the Studio shows and sends back the written day';
const MIGRATION_TASK = 'KEPT: a one-time storage migration without a workspace context (the due day of a migrated task)';

export const ALLOWED = [
  ['src/core/assets/privateShare.ts', 'a.disposed_at.slice(0, 7)', DISPOSED],
  ['src/core/assets/reports.ts', 'disposedAt.slice(0, 7)', DISPOSED],
  ['src/core/checklists/probes.ts', 'a.disposed_at.slice(0, 7)', DISPOSED],
  ['src/core/banking/autobook.ts', 'substr(t.created_at, 1, 10)) AS lineDate', BANK_FALLBACK],
  ['src/core/banking/bankModelSuggest.ts', 'substr(t.created_at, 1, 10)) DESC', BANK_FALLBACK],
  ['src/core/banking/belegMatch.ts', '[r.created_at.slice(0, 10)]', BANK_FALLBACK],
  ['src/core/banking/belegMatch.ts', 'substr(t.created_at, 1, 10)) BETWEEN', BANK_FALLBACK],
  ['src/core/banking/bankInbox.ts', 'const LINE_DATE = (t: string): string => `COALESCE(${t}.booking_date, ${t}.value_date, substr(${t}.created_at, 1, 10))`', BANK_FALLBACK],
  ['src/core/banking/bankLines.ts', 'row.created_at.slice(0, 10)', BANK_FALLBACK],
  ['src/core/banking/revenueEstimate.ts', 'substr(t.created_at, 1, 10)) >= ?', BANK_FALLBACK],
  ['src/core/banking/revenueEstimate.ts', 'substr(t.created_at, 1, 10)) <= ?', BANK_FALLBACK],
  ['src/core/banking/ruleMiner.ts', 'const LINE_DATE = `COALESCE(t.booking_date, t.value_date, substr(t.created_at, 1, 10))`', BANK_FALLBACK],
  ['src/core/checklists/bankCheck.ts', "const LINE_DAY = 'COALESCE(t.booking_date, t.value_date, substr(t.created_at, 1, 10))'", BANK_FALLBACK],
  ['src/core/dashboards/kpis.ts', 'const LINE_DAY = `COALESCE(t.booking_date, t.value_date, substr(t.created_at, 1, 10))`', BANK_FALLBACK],
  ['src/core/search/records.ts', 'r.created_at.slice(0, 10)', BANK_FALLBACK],
  ['src/core/settlement/payerBelege.ts', 'COALESCE(booking_date, value_date, substr(created_at, 1, 10)) FROM bank_txn b', BANK_FALLBACK],
  ['src/core/settlement/payoutPairs.ts', 'r.value_date ?? r.created_at.slice(0, 10)', BANK_FALLBACK],
  ['src/core/settlement/payoutLink.ts', 'row.created_at.slice(0, 10)', BANK_FALLBACK],
  ['src/core/settlement/payoutLink.ts', 'r.created_at.slice(0, 10), payout.day', BANK_FALLBACK],
  [
    'src/core/banking/camtReconcile.ts',
    '(stmt.toDate ?? now.slice(0, 10))',
    'KEPT: the value day of a camt credit whose entry and statement carry no date; that line\'s day is the bank-line fallback (UTC), so the credit stays on its line\'s calendar',
  ],
  ['src/core/banking/camtReconcile.ts', 'stmt.imported_at.slice(0, 10)', STATEMENT_FALLBACK],
  ['src/core/banking/accountBalances.ts', 'SELECT MAX(COALESCE(to_date, substr(imported_at, 1, 10))) AS day', STATEMENT_FALLBACK],
  ['src/core/banking/accountBalances.ts', 'COALESCE(to_date, substr(imported_at, 1, 10)) <= ?', STATEMENT_FALLBACK],
  ['src/core/banking/bankInbox.ts', 'substr(imported_at, 1, 10)) <= ?', STATEMENT_FALLBACK],
  ['src/core/banking/bankInbox.ts', 'ORDER BY COALESCE(to_date, substr(imported_at, 1, 10)) DESC', STATEMENT_FALLBACK],
  ['src/core/banking/bankInbox.ts', 'stmt.imported_at.slice(0, 10)', STATEMENT_FALLBACK],
  ['src/core/checklists/bankCheck.ts', 'COALESCE(to_date, date(imported_at)) AS until', STATEMENT_FALLBACK],
  ['src/core/costing/components.ts', 'substr(gr.received_at, 1, 10) <= ?', RECEIVED_DAY],
  ['src/core/costing/goods.ts', 'substr(g.received_at, 1, 10) <= ?', RECEIVED_DAY],
  ['src/core/procurement/supplierReturn.ts', 'doc.received_at.slice(0, 10)', RECEIVED_DAY],
  ['src/core/procurement/threeWayMatch.ts', 'r.received_at.slice(0, 10)', RECEIVED_DAY],
  ['src/core/stock/itemStock.ts', 'substr(g.received_at, 1, 10) AS receivedAt', RECEIVED_DAY],
  ['src/core/stock/itemStock.ts', 'substr(m.moved_at, 1, 10) <= ?', MOVED_DAY],
  ['src/core/stock/itemStock.ts', 'substr(m.moved_at, 1, 10) AS day', MOVED_DAY],
  ['src/core/stock/itemStock.ts', 'substr(m.moved_at, 1, 10) > ?', MOVED_DAY],
  ['src/core/stock/itemStock.ts', 'GROUP BY m.item_id, substr(m.moved_at, 1, 10), m.lot_id', MOVED_DAY],
  ['src/core/inventory/lotMerge.ts', 'ORDER BY substr(moved_at, 1, 10), rowid', MOVED_DAY],
  ['src/core/inventory/lotMerge.ts', 'substr(m.moved_at, 1, 10) AS day', MOVED_DAY],
  ['src/core/inventory/lotFacts.ts', 'substr(g.received_at, 1, 10) AS day', RECEIVED_DAY],
  ['src/core/inventory/stockRepeatDay.ts', 'm.qty < 0 AND substr(m.moved_at, 1, 10) >= ?', MOVED_DAY],
  ['src/core/inventory/stockRepeatDay.ts', 'WHERE substr(x.moved_at, 1, 10) >= ?', MOVED_DAY],
  ['src/core/inventory/stockRepeatDay.ts', 'on: m.moved_at.slice(0, 10)', MOVED_DAY],
  ['src/core/inventory/tracking.ts', 'CASE WHEN substr(moved_at, 1, 10) <= ?', MOVED_DAY],
  [
    'src/core/inventory/balance.ts',
    'AND m.moved_at = date(m.moved_at)',
    'GIVEN: no cut, a check that the stored movement day is a real day; an older book can hold any text there',
  ],
  ['src/core/purchase/billFromPo.ts', 'r.received_at.slice(0, 10)', RECEIVED_DAY],
  ['src/core/purchase/poIo.ts', 'substr(r.received_at, 1, 10) AS received_on', RECEIVED_DAY],
  ['src/core/purchase/poIo.ts', 'substr(d.received_at, 1, 10)', RECEIVED_DAY],
  ['src/core/procurement/receipt.ts', 'input.receivedAt.slice(0, 10)', 'GIVEN: the caller\'s receivedAt, taken as written'],
  ['src/core/procurement/receipt.ts', 'input.expectedAt.slice(0, 10)', 'GIVEN: the caller\'s expectedAt, taken as written'],
  [
    'src/core/data/portability.ts',
    'expires_at >= ?`).get(newWsId, now.slice(0, 10))',
    'KEPT: a restore on the raw database with no workspace context; it counts portal links still live and dates nothing',
  ],
  ['src/core/inventory/agent.ts', '(s.freezeAt as string).slice(0, 10)', 'GIVEN: the caller\'s freezeAt, taken as written'],
  ['src/core/inventory/stocktake.ts', 'session.freezeAt.slice(0, 10)', STORED_DAY],
  ['src/core/inventory/stocktake.ts', 'session.freeze_at.slice(0, 10)', STORED_DAY],
  ['src/core/stock/stocktake.ts', 'input.frozenAt.slice(0, 10)', 'GIVEN: the caller\'s frozenAt, taken as written'],
  ['src/core/stock/stocktake.ts', 'session.frozen_at.slice(0, 10)', STORED_DAY],
  ['src/core/sales/deliveryNotes.ts', 'substr(s.frozen_at, 1, 10) >= ?', STORED_DAY],
  ['src/core/sales/deliveryNotes.ts', 'substr(s.freeze_at, 1, 10) >= ?', STORED_DAY],
  ['src/core/sales/deliveryNotes.ts', 'issue.moved_at.slice(0, 10)', STORED_DAY],
  ['src/core/sales/orderSupplyDates.ts', 'substr(dn.issued_at, 1, 10)', 'GIVEN: delivery_note.issued_at is a stored day (the issue act\'s book day)'],
  ['src/core/sales/orderInvoiceLink.ts', "COALESCE(dn.shipped_on, substr(dn.issued_at, 1, 10))", 'GIVEN: delivery_note.issued_at is a stored day (the issue act\'s book day)'],
  ['src/core/sales/pickingList.ts', 'substr(m.moved_at, 1, 10) <= ?', MOVED_DAY],
  ['src/core/sales/salesAgreements.ts', 'bookToday(ctx, at).slice(0, 4)', 'GIVEN: the year of the book\'s day, which bookToday just cut'],
  ['src/core/sales/yearEndAccrual.ts', 'substr(dn.issued_at, 1, 10)', 'GIVEN: delivery_note.issued_at is a stored day (the issue act\'s book day)'],
  ['src/core/vat/rateChange.ts', 'substr(n.issued_at, 1, 10)', 'GIVEN: delivery_note.issued_at is a stored day (the issue act\'s book day)'],
  ['src/core/migration/controls/sourceAsAt.ts', 'file.asAt.slice(0, 10)', 'GIVEN: the as-at day the source file states'],
  ['src/core/purchase/poD236Migrate.ts', 'SET order_date = substr(created_at, 1, 10)', PO_LEGACY],
  ['src/core/purchase/purchaseOrders.ts', 'p.order_date ?? po.created_at.slice(0, 10)', PO_LEGACY],
  ['src/core/purchase/purchaseOrders.ts', "COALESCE(po.order_date, substr(po.created_at, 1, 10)) >= ?", PO_LEGACY],
  ['src/core/purchase/purchaseOrders.ts', "COALESCE(po.order_date, substr(po.created_at, 1, 10)) <= ?", PO_LEGACY],
  [
    'src/core/store/migrations.ts',
    'insertTask.run(systemIdGen.next(\'task\'), r.ws, title, notes, now.slice(0, 10)',
    MIGRATION_TASK,
  ],
  ['src/core/store/migrations.ts', 'insertTask.run(systemIdGen.next(\'task\'), q.workspace_id, title, notes, at.slice(0, 10)', MIGRATION_TASK],
  ['src/core/tasks/tasks.ts', 'dueAt.slice(0, 10)', DUE],
  ['src/core/debtors/followup.ts', 'row.due_at.slice(0, 10)', DUE],
  // The Studio (app/src, critic r1 EBD-7): the person's own task days and the day of a goods receipt stay as written.
  [
    'app/src/components/warningModel.ts',
    'const today = d.getFullYear() === now.getFullYear()',
    'KEPT: the moment TILL installs a repair on this computer, told on the clock of this computer; it dates nothing in the books',
  ],
  ['app/src/surfaces/Items/page/einkauf/model.ts', 'r.receivedAt.slice(0, 10)', RECEIVED_DAY],
  ['app/src/surfaces/Items/page/lager/FigureCards.tsx', 'i.receivedAt.slice(0, 10)', RECEIVED_DAY],
  ['app/src/surfaces/Items/page/lager/model.ts', 'i.receivedAt.slice(0, 10)', RECEIVED_DAY],
  ['app/src/surfaces/Attention/AttentionRow.tsx', 'formatDate(item.dueAt.slice(0, 10))', STUDIO_DUE],
  ['app/src/surfaces/Contacts/ContactDrawer.tsx', 'formatDate(task.dueAt.slice(0, 10))', STUDIO_DUE],
  ['app/src/surfaces/Contacts/ContactDrawer.tsx', 'formatDate(task.reminderAt.slice(0, 10))', STUDIO_DUE],
  ['app/src/surfaces/Deals/Deals.tsx', 'formatDate(deal.nextTask.dueAt.slice(0, 10))', STUDIO_DUE],
  // The task form's fields, shared by Tasks and ContactDrawer.
  ['app/src/surfaces/Tasks/taskFields.ts', 'dueAt: task.dueAt?.slice(0, 10)', STUDIO_DUE],
  [
    'app/src/surfaces/Tasks/taskFields.ts',
    'const offset = -moved.getTimezoneOffset();',
    'GIVEN: the day is the one the person picked, and every answer of movedDue begins with it; the offset only writes the ' +
      'kept time of day on this device\'s clock, the clock the reminder field shows',
  ],
  ['app/src/surfaces/Tasks/Tasks.tsx', 'formatDate(task.dueAt.slice(0, 10))', STUDIO_DUE],
  ['app/src/surfaces/Tasks/Tasks.tsx', 'formatDate(task.reminderAt.slice(0, 10))', STUDIO_DUE],
  ['app/src/surfaces/Uebersicht/widgets.tsx', 'formatDate(task.dueAt.slice(0, 10))', STUDIO_DUE],
];

/** The hits no row covers, and the rows that cover no hit. */
export function judge(hits, allowed = ALLOWED) {
  const used = new Set();
  const uncovered = [];
  for (const h of hits) {
    const i = allowed.findIndex(([file, piece]) => file === h.file && h.text.includes(piece));
    if (i === -1) uncovered.push(`${h.file}:${h.line} [${h.kinds.join(',')}] ${h.text}`);
    else used.add(i);
  }
  const stale = allowed.filter((_, i) => !used.has(i)).map(([file, piece]) => `${file}: ${piece}`);
  return { uncovered, stale };
}

test('src/ and app/src cut no calendar day outside the chokepoints, except the listed given days and kept cuts', () => {
  const { uncovered, stale } = judge(scanAll());
  assert.deepEqual(uncovered, [], 'a UTC day cut outside src/core/time/day.ts or app/src/lib/bookDay.ts: cut it with bookToday / bookDayOf / the UTC bounds of a book day, or list it here with its reason');
  assert.deepEqual(stale, [], 'a listed exemption no longer matches any line: drop it');
});

test('every listed exemption names its class and a reason', () => {
  for (const [file, piece, reason] of ALLOWED) {
    assert.match(reason, /^(GIVEN|KEPT): .{20,}/, `${file}: ${piece}`);
    assert.ok((file.startsWith('src/') || file.startsWith('app/src/')) && file !== 'src/core/time/day.ts' && file !== 'app/src/lib/bookDay.ts', file);
  }
});

test('the guard bites: a planted UTC day cut in any of its forms fails, the chokepoint form passes', () => {
  const planted = [
    'const today = ctx.clock.now().slice(0, 10);',
    'const month = ctx.clock.now().slice(0, 7);',
    'const day = (input.at ?? ctx.clock.now()).slice(0, 10);',
    'const d = utcDayOf(at);',
    "const d = ctx.clock.now().split('T')[0];",
    'const y = new Date(ctx.clock.now()).getUTCFullYear();',
    'const day = row.created_at.slice(0, 10);',
    'const day = order.confirmedAt?.slice(0, 10);',
    "const rows = db.prepare('SELECT * FROM x WHERE substr(created_at, 1, 10) = ?').all(day);",
    "const rows = db.prepare('SELECT * FROM x WHERE date(created_at) = ?').all(day);",
    'const n = Math.floor(parsed / DAY_MS);',
    // Critic r1 EBD-5: the forms the first scanner missed.
    'const wall = new Date().toISOString().slice(0, 10);',
    'const y = new Date(Date.now()).getUTCFullYear();',
    'const ago = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);',
    'const t = input.at ?? ctx.clock.now();\nconst tDay = t.slice(0, 10);',
    'const day = ctx.clock\n  .now()\n  .slice(0, 10);',
    "const day = ctx.clock.now().replace(/T.*$/, '');",
    "const r = db.prepare('SELECT * FROM x WHERE SUBSTR(created_at, 1, 10) = ?').all(day);",
    "const r = db.prepare(\"SELECT * FROM x WHERE date(created_at, 'start of month') = ?\").all(m);",
    'const day = row.timestamp.slice(0, 10);',
    'const sql = (t) => `SELECT substr(${t}.created_at, 1, 10) AS day`;',
    'const local = new Date(Date.now() - new Date().getTimezoneOffset() * 60_000);',
    'function f(now: Date = new Date()) {\n  return `${now.getFullYear()}-01-01`;\n}',
  ];
  for (const line of planted) {
    const hits = scanSource('src/core/planted/planted.ts', `const now = ctx.clock.now();\n${line}\n`);
    const { uncovered } = judge(hits);
    assert.equal(uncovered.length, 1, `not caught: ${line}`);
  }
  // A clock variable cut later in the act is caught too.
  const later = scanSource('src/core/planted/planted.ts', 'const stamp = ctx.clock.now();\nwrite(stamp);\nconst day = stamp.slice(0, 10);\n');
  assert.equal(judge(later).uncovered.length, 1);
  // The chokepoint forms and instant arithmetic are not cuts.
  const fine = [
    'const today = bookToday(ctx);',
    'const day = bookToday(ctx, now);',
    'const day = bookDayOf(ctx, row.created_at);',
    "const rows = db.prepare('SELECT * FROM x WHERE created_at >= ? AND created_at < ?').all(fromDayUtc(ctx, d), throughDayUtc(ctx, d));",
    'const expiresAt = new Date(Date.parse(now) + 3_600_000).toISOString();',
    'const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);',
    '// a comment may say ctx.clock.now().slice(0, 10)',
  ];
  for (const line of fine) assert.deepEqual(scanSource('src/core/planted/planted.ts', `const now = ctx.clock.now();\n${line}\n`), [], line);
  // And the whole check on the real tree with a planted file fails by name: in the engine, in an API door and in the
  // Studio (where every form is a Studio default day sent to the engine as given).
  const real = scanAll();
  const withPlant = [
    ...real,
    ...scanSource('src/core/planted/planted.ts', 'const d = ctx.clock.now().slice(0, 10);\n'),
    ...scanSource('src/api/planted.ts', 'const d = deps.clock.now().slice(0, 10);\n'),
    ...scanSource('app/src/surfaces/Planted/Planted.tsx', 'const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));\n'),
  ];
  assert.deepEqual(judge(withPlant).uncovered, [
    'src/core/planted/planted.ts:1 [clock-cut] const d = ctx.clock.now().slice(0, 10);',
    'src/api/planted.ts:1 [clock-cut] const d = deps.clock.now().slice(0, 10);',
    'app/src/surfaces/Planted/Planted.tsx:1 [wall-clock] const [date, setDate] = useState(() => new Date().toISOString().slice(0, 10));',
  ]);
});
