/**
 * D236 Einkauf (slice C2): THE SWISS PURCHASE FORMS. Four rows of D02 and I03, each off by default:
 *
 *  - ek-ch-margin (US-D02.80, `purchasing.margin_scheme`, money): an item flagged a Sammlerstück under the margin
 *    scheme (MWSTG Art. 24a, MWSTV Art. 48a) bought from a supplier without a Swiss MWST number carries no
 *    Vorsteuer. The flag is written here (`item_set_margin_scheme`); the VAT effect lives in THE chokepoint
 *    (`marginSchemeLine` in `src/core/purchase/poTaxCode.ts`), so the order, the amendment and the bill drafted
 *    from an order all read it once.
 *  - ek-ch-bezug-threshold (US-D02.79, `purchasing.bezug_threshold_check`): a book NOT registered for MWST owes the
 *    Bezugsteuer once its services from abroad exceed CHF 10'000 in a calendar year (MWSTG Art. 45 Abs. 2 lit. b:
 *    "mehr als Fr. 10 000 pro Kalenderjahr"). `bezugThresholdStatus` sums the posted bills of suppliers without a
 *    Swiss MWST number (decision e13: the number first, then the country), leaving out what belongs to an import
 *    of goods (the Einfuhrsteuer's base, Art. 54): a bill with an Einfuhrsteuer code, a bill of an order whose
 *    goods were received, a bill a landed-cost voucher was made from.
 *  - ek-ch-import-goods (US-D02.78): the expected-Einfuhrsteuer reminder. Goods received on an order from a
 *    supplier without a Swiss MWST number, unless the Incoterm is DDP (the seller imports), wait for their
 *    Einfuhrsteuer proof: a Veranlagungsverfügung on a receipt or a bill of that order, a landed-cost voucher
 *    with an Einfuhrsteuer line on its receipt lines, or a posted bill of that order with an Einfuhrsteuer code.
 *  - ek-ch-evv (US-I03.20, `purchasing.evv_check`): the Veranlagungsverfügung filed on a goods receipt or a
 *    supplier bill (`evv_file`), not only on the landed-cost voucher; the Pendenz reads all of them
 *    (`landedCostAttention.ts`).
 *
 * The writes are document facts: nothing here posts, and every query is fenced by `workspace_id` (§H-TENANT).
 * Statutory values: MWSTG Art. 24a, 28a, 45 Abs. 2 lit. b, MWSTV Art. 48a (secondary sources, the ESTV pages were
 * not reachable from the build machine; see the build report).
 */

import type { WorkspaceContext } from '../context.js';
import { prepaymentUsedMinor } from '../purchase/prepaymentFacts.js';
import { notPrepaymentInvoice, setOffCosts } from '../purchase/setOffCosts.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { bringsGoodsSql } from '../purchase/openOrders.js';
import { runTx } from '../purchase/poShared.js';
import { getSetting } from '../settings/settings.js';
import { isVatRegisteredBook } from '../vat/generatedLineTax.js';
import { supplierVatProfile } from '../purchase/poTaxCode.js';
import { resolveContactRef } from '../sales/contact.js';
import { bookThisYear, bookToday } from '../time/day.js';
import { joinItemAct } from '../sales/itemHistoryLedger.js';

/** The records a Veranlagungsverfügung is filed on here (the voucher keeps its own columns). §H-ENUM. */
export const EVV_ENTITY_KINDS = ['goods_receipt', 'vendor_bill'] as const;
export type EvvEntityKind = (typeof EVV_ENTITY_KINDS)[number];

/** MWSTG Art. 45 Abs. 2 lit. b: services from abroad of MORE than CHF 10'000 in a calendar year, in Rappen. */
export const BEZUG_THRESHOLD_RAPPEN = 1_000_000;

const EVV_CAP = 'procurement.landed_cost';

function isEvvKind(v: unknown): v is EvvEntityKind {
  return typeof v === 'string' && (EVV_ENTITY_KINDS as readonly string[]).includes(v);
}

// --- ek-ch-margin: the item flag -------------------------------------------------------------------------------

export interface ItemSetMarginSchemeInput {
  itemId?: string;
  marginScheme?: boolean;
  idempotencyKey?: string;
}

/**
 * Flag (or unflag) an item as a Sammlerstück under the margin scheme. Needs `post` (it decides the Vorsteuer of every
 * later purchase line of the item). Flagging needs `purchasing.margin_scheme` on (`setting_off`); unflagging always
 * works, so a book that turns the setting off can still clean up. Lines already written keep their code.
 */
export function itemSetMarginScheme(ctx: WorkspaceContext, input: ItemSetMarginSchemeInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.itemId !== 'string' || input.itemId.length === 0) return err('invalid_input', { field: 'itemId' });
  if (typeof input.marginScheme !== 'boolean') return err('invalid_input', { field: 'marginScheme' });
  if (input.marginScheme && getSetting<boolean>(ctx, 'purchasing.margin_scheme') !== true) {
    return err('setting_off', { setting: 'purchasing.margin_scheme' });
  }
  const want = input.marginScheme ? 1 : 0;
  return joinItemAct(ctx, 'item_set_margin_scheme', () => runTx(ctx, 'item_set_margin_scheme', input.idempotencyKey, () => {
    const row = ctx.store.db
      .prepare('SELECT id, margin_scheme FROM item WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, input.itemId) as { id: string; margin_scheme: number } | undefined;
    if (row === undefined) return err('not_found', { itemId: input.itemId });
    if (row.margin_scheme !== want) {
      ctx.store.db.prepare('UPDATE item SET margin_scheme = ? WHERE workspace_id = ? AND id = ?').run(want, ctx.workspaceId, row.id);
    }
    return ok({ itemId: row.id, marginScheme: want === 1, changed: row.margin_scheme !== want });
  }));
}

// --- ek-ch-evv: the Veranlagungsverfügung on a receipt or a bill ------------------------------------------------

export interface EvvFileInput {
  entityKind?: string;
  entityId?: string;
  evvNumber?: string;
  fileId?: string | null;
  idempotencyKey?: string;
}

interface EvvRow {
  id: string;
  entity_kind: string;
  entity_id: string;
  evv_number: string;
  file_id: string | null;
  filed_at: string;
  filed_by: string | null;
}

function evvPayload(r: EvvRow): Record<string, unknown> {
  return { evvId: r.id, entityKind: r.entity_kind, entityId: r.entity_id, evvNumber: r.evv_number, fileId: r.file_id, filedAt: r.filed_at, filedBy: r.filed_by };
}

function readEvv(ctx: WorkspaceContext, kind: string, id: string): EvvRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, entity_kind, entity_id, evv_number, file_id, filed_at, filed_by FROM procurement_evv WHERE workspace_id = ? AND entity_kind = ? AND entity_id = ?')
    .get(ctx.workspaceId, kind, id) as EvvRow | undefined;
}

/** The record's status, or undefined when it is not a record of this workspace (§H-TENANT: foreign reads as absent). */
function targetStatus(ctx: WorkspaceContext, kind: EvvEntityKind, id: string): string | undefined {
  const table = kind === 'goods_receipt' ? 'goods_receipt_doc' : 'vendor_bill';
  const row = ctx.store.db.prepare(`SELECT status FROM ${table} WHERE workspace_id = ? AND id = ?`).get(ctx.workspaceId, id) as { status: string } | undefined;
  return row?.status;
}

/**
 * File (or correct) the BAZG Veranlagungsverfügung on a goods receipt or a supplier bill: its number and,
 * optionally, the E00 file that holds the electronic original. A document fact: it books nothing. One per record;
 * filing again replaces the number and the file. Refused: an unknown kind (`invalid_input`), a record or a file not
 * of this workspace (`not_found`), a cancelled receipt or a void bill (`invalid_transition`).
 */
export function evvFile(ctx: WorkspaceContext, input: EvvFileInput): Result {
  const capable = ctx.capabilities.assert(EVV_CAP);
  if (!capable.ok) return capable;
  if (!isEvvKind(input.entityKind)) return err('invalid_input', { field: 'entityKind', expected: [...EVV_ENTITY_KINDS] });
  const kind = input.entityKind;
  if (typeof input.entityId !== 'string' || input.entityId.length === 0) return err('invalid_input', { field: 'entityId' });
  const evvNumber = typeof input.evvNumber === 'string' ? input.evvNumber.trim() : '';
  if (evvNumber.length === 0 || evvNumber.length > 64) return err('invalid_input', { field: 'evvNumber' });
  const fileId = typeof input.fileId === 'string' && input.fileId.length > 0 ? input.fileId : null;
  return runTx(ctx, 'evv_file', input.idempotencyKey, () => {
    const entityId = input.entityId as string;
    const status = targetStatus(ctx, kind, entityId);
    if (status === undefined) return err('not_found', { entityKind: kind, entityId });
    if (status === 'cancelled' || status === 'void') return err('invalid_transition', { entityKind: kind, entityId, status });
    if (fileId !== null) {
      const file = ctx.store.db.prepare('SELECT id FROM stored_file WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, fileId);
      if (file === undefined) return err('not_found', { fileId });
    }
    const now = ctx.clock.now();
    const existing = readEvv(ctx, kind, entityId);
    if (existing === undefined) {
      ctx.store.db
        .prepare('INSERT INTO procurement_evv (id, workspace_id, entity_kind, entity_id, evv_number, file_id, filed_at, filed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(ctx.ids.next('evv'), ctx.workspaceId, kind, entityId, evvNumber, fileId, now, ctx.actor ?? null);
    } else {
      ctx.store.db
        .prepare('UPDATE procurement_evv SET evv_number = ?, file_id = ?, filed_at = ?, filed_by = ? WHERE workspace_id = ? AND id = ?')
        .run(evvNumber, fileId, now, ctx.actor ?? null, ctx.workspaceId, existing.id);
    }
    ctx.audit.record({ entityKind: kind, entityId, action: 'update', actor: ctx.actor, at: now });
    return ok(evvPayload(readEvv(ctx, kind, entityId) as EvvRow));
  });
}

/** The Veranlagungsverfügung filed on a receipt or a bill, or null. A read. */
export function evvGet(ctx: WorkspaceContext, input: { entityKind?: string; entityId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (!isEvvKind(input.entityKind)) return err('invalid_input', { field: 'entityKind', expected: [...EVV_ENTITY_KINDS] });
  if (typeof input.entityId !== 'string' || input.entityId.length === 0) return err('invalid_input', { field: 'entityId' });
  const row = readEvv(ctx, input.entityKind, input.entityId);
  return ok({ evv: row === undefined ? null : evvPayload(row) });
}

// --- ek-ch-bezug-threshold ---------------------------------------------------------------------------------------

export interface BezugThresholdBill {
  billId: string;
  contactId: string;
  date: string;
  amountRappen: number;
}

export interface BezugThresholdStatus {
  year: number;
  /** Whether the threshold applies: a book NOT registered for MWST (a registered one declares every Bezug). */
  applies: boolean;
  totalRappen: number;
  thresholdRappen: number;
  /** More than the threshold (Art. 45 Abs. 2 lit. b says "mehr als"). */
  exceeded: boolean;
  bills: BezugThresholdBill[];
  /** Invoiced in advance in that year and still open, in no sum above: the service has not come, but its tax arises with the payment (Art. 48). */
  openAdvancesRappen: number;
  openAdvances: (BezugThresholdBill & { purchaseOrderId: string | null })[];
}

/**
 * The services from abroad of one calendar year, in CHF base: posted bills of suppliers without a Swiss MWST number
 * (and a country other than CH), dated by their supply date (else the bill date), minus what belongs to an import of
 * goods. A read; it computes the same in a registered book (`applies` says whether the threshold matters).
 */
export function bezugThresholdStatus(ctx: WorkspaceContext, year: number): BezugThresholdStatus {
  const rows = ctx.store.db
    .prepare(
      `SELECT b.id AS id, b.contact_id AS contact_id, COALESCE(b.supply_date, b.bill_date) AS day,
              COALESCE(b.base_gross_minor, b.gross_minor) AS amount
         FROM vendor_bill b
        WHERE b.workspace_id = ? AND b.status = 'posted' AND b.without_bill = 0 AND ${notPrepaymentInvoice('b')}
          AND substr(COALESCE(b.supply_date, b.bill_date), 1, 4) = ?
          AND NOT EXISTS (SELECT 1 FROM tax_code t WHERE t.workspace_id = b.workspace_id AND t.code = b.tax_code AND t.kind = 'import')
          AND NOT EXISTS (SELECT 1 FROM po_bill_link pl JOIN goods_receipt_doc g ON g.workspace_id = pl.workspace_id AND g.po_id = pl.po_id
                           WHERE pl.workspace_id = b.workspace_id AND pl.bill_id = b.id AND g.status = 'posted')
          AND NOT EXISTS (SELECT 1 FROM landed_cost_voucher v, json_each(COALESCE(v.source_bill_ids, '[]')) j
                           WHERE v.workspace_id = b.workspace_id AND v.status <> 'cancelled' AND j.value = b.id)
        ORDER BY day, b.id`,
    )
    .all(ctx.workspaceId, String(year)) as { id: string; contact_id: string; day: string; amount: number }[];
  // A47: the final bill counts, with what was paid in advance where it shows only the rest.
  const notShown = new Map<string, number>();
  for (const c of setOffCosts(ctx)) if (c.notShown.length > 0) notShown.set(c.billId, (notShown.get(c.billId) ?? 0) + c.grossBaseMinor);
  const foreign = new Map<string, boolean>();
  const fromAbroad = (supplier: string): boolean => {
    const known = foreign.get(supplier) ?? supplierVatProfile(ctx, supplier).origin === 'foreign';
    foreign.set(supplier, known);
    return known;
  };
  const bills: BezugThresholdBill[] = [];
  for (const r of rows) {
    // US-C00.8: a posted bill's supplier is frozen while a merge moves the party; the MWST number and the
    // country that decide "from abroad" are the SURVIVOR's, never a merged-away tombstone's.
    const supplier = resolveContactRef(ctx, r.contact_id)?.id ?? r.contact_id;
    if (fromAbroad(supplier)) bills.push({ billId: r.id, contactId: supplier, date: r.day, amountRappen: r.amount + (notShown.get(r.id) ?? 0) });
  }
  // Invoiced in advance and not taken over by a final bill: named, never counted, for no service has come yet.
  const invoicedAhead = ctx.store.db
    .prepare(
      `SELECT sp.id AS id, b.id AS billId, b.contact_id AS contactId, b.bill_date AS date, sp.purchase_order_id AS purchaseOrderId, COALESCE(sp.base_amount_minor, sp.amount_minor) AS amount
         FROM supplier_prepayment sp JOIN vendor_bill b ON b.id = sp.source_bill_id AND b.workspace_id = sp.workspace_id
        WHERE sp.workspace_id = ? AND sp.status = 'posted' AND substr(b.bill_date, 1, 4) = ?
        ORDER BY b.bill_date, b.id`,
    )
    .all(ctx.workspaceId, String(year)) as { id: string; billId: string; contactId: string; date: string; purchaseOrderId: string | null; amount: number }[];
  const openAdvances = invoicedAhead.flatMap(({ id, amount, ...a }) => {
    const supplier = resolveContactRef(ctx, a.contactId)?.id ?? a.contactId;
    const amountRappen = amount - prepaymentUsedMinor(ctx, id, undefined, 'base');
    return amountRappen > 0 && fromAbroad(supplier) ? [{ ...a, contactId: supplier, amountRappen }] : [];
  });
  const totalRappen = bills.reduce((s, b) => s + b.amountRappen, 0);
  return {
    year,
    // By the end of the year asked: a book that is registered since January still owes the question for the year before.
    applies: !isVatRegisteredBook(ctx, `${year}-12-31`),
    totalRappen,
    thresholdRappen: BEZUG_THRESHOLD_RAPPEN,
    exceeded: totalRappen > BEZUG_THRESHOLD_RAPPEN,
    bills,
    openAdvancesRappen: openAdvances.reduce((s, a) => s + a.amountRappen, 0),
    openAdvances,
  };
}

/** The verb: `year` defaults to the current calendar year. */
export function bezugThresholdRead(ctx: WorkspaceContext, input: { year?: number }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  const current = Number(bookThisYear(ctx));
  const year = input.year === undefined ? current : input.year;
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return err('invalid_input', { field: 'year' });
  return ok({ ...bezugThresholdStatus(ctx, year), check: getSetting<string>(ctx, 'purchasing.bezug_threshold_check') });
}

/** The Pendenz reader: under `warn` in a book not registered, the current and the previous year over the threshold. */
export function bezugThresholdHits(ctx: WorkspaceContext): BezugThresholdStatus[] {
  if (getSetting<string>(ctx, 'purchasing.bezug_threshold_check') !== 'warn') return [];
  const current = Number(bookThisYear(ctx));
  return [current, current - 1].map((y) => bezugThresholdStatus(ctx, y)).filter((s) => s.applies && s.exceeded);
}

// --- ek-ch-import-goods: the expected Einfuhrsteuer -------------------------------------------------------------

export interface ImportVatExpected {
  poId: string;
  number: string;
  supplierContactId: string;
  incoterm: string | null;
  firstReceivedAt: string;
}

/**
 * Orders whose goods arrived from a supplier without a Swiss MWST number (and a country other than CH), the Incoterm
 * not DDP, received since the start of the previous year, with no Einfuhrsteuer proof yet. Under
 * `purchasing.import_vat_reminder = warn`; `off` (default): none. A read.
 */
export function importVatExpected(ctx: WorkspaceContext): ImportVatExpected[] {
  if (getSetting<string>(ctx, 'purchasing.import_vat_reminder') !== 'warn') return [];
  const since = `${Number(bookThisYear(ctx)) - 1}-01-01`;
  const rows = ctx.store.db
    .prepare(
      `SELECT p.id AS id, p.number AS number, p.supplier_contact_id AS supplier, p.incoterm AS incoterm, MIN(g.received_at) AS first_at
         FROM purchase_order p
         JOIN goods_receipt_doc g ON g.workspace_id = p.workspace_id AND g.po_id = p.id AND g.status = 'posted'
        WHERE p.workspace_id = ? AND p.status <> 'cancelled' AND g.received_at >= ?
          AND (p.incoterm IS NULL OR UPPER(p.incoterm) <> 'DDP')
          AND EXISTS (SELECT 1 FROM goods_receipt_doc_line gl LEFT JOIN item i ON i.workspace_id = gl.workspace_id AND i.id = gl.item_id
                       WHERE gl.workspace_id = g.workspace_id AND gl.gr_id = g.id AND COALESCE(i.kind, 'product') <> 'service')
          AND NOT EXISTS (SELECT 1 FROM goods_receipt_doc g2 JOIN procurement_evv e
                            ON e.workspace_id = g2.workspace_id AND e.entity_kind = 'goods_receipt' AND e.entity_id = g2.id
                           WHERE g2.workspace_id = p.workspace_id AND g2.po_id = p.id)
          AND NOT EXISTS (SELECT 1 FROM po_bill_link pl JOIN procurement_evv e
                            ON e.workspace_id = pl.workspace_id AND e.entity_kind = 'vendor_bill' AND e.entity_id = pl.bill_id
                           WHERE pl.workspace_id = p.workspace_id AND pl.po_id = p.id)
          AND NOT EXISTS (SELECT 1 FROM po_bill_link pl JOIN vendor_bill b ON b.workspace_id = pl.workspace_id AND b.id = pl.bill_id
                            JOIN tax_code t ON t.workspace_id = b.workspace_id AND t.code = b.tax_code
                           WHERE pl.workspace_id = p.workspace_id AND pl.po_id = p.id AND b.status = 'posted' AND t.kind = 'import')
          AND NOT EXISTS (SELECT 1 FROM goods_receipt_doc_line gl3
                            JOIN landed_cost_target lt ON lt.workspace_id = gl3.workspace_id AND lt.goods_receipt_line_id = gl3.id
                            JOIN landed_cost_voucher v ON v.workspace_id = lt.workspace_id AND v.id = lt.voucher_id AND v.status <> 'cancelled'
                           WHERE gl3.workspace_id = p.workspace_id AND gl3.po_id = p.id
                             AND EXISTS (SELECT 1 FROM landed_cost_line l WHERE l.workspace_id = v.workspace_id AND l.voucher_id = v.id AND l.vat_method IS NOT NULL))
        GROUP BY p.id
        ORDER BY first_at, p.number`,
    )
    .all(ctx.workspaceId, since) as { id: string; number: string; supplier: string; incoterm: string | null; first_at: string }[];
  return rows
    .filter((r) => supplierVatProfile(ctx, r.supplier).origin === 'foreign')
    .map((r) => ({ poId: r.id, number: r.number, supplierContactId: r.supplier, incoterm: r.incoterm, firstReceivedAt: r.first_at }));
}

// --- ek-send-reminder: the overdue deliveries the scan reported ---------------------------------------------------

export interface PoOverdue {
  poId: string;
  number: string;
  expectedOn: string;
}

/**
 * The sent orders `po_overdue_scan` reported overdue for their CURRENT expected date (`overdue_notified_on` equals
 * `expected_on`), under `purchasing.overdue_event`. One row per order: a replayed scan cannot make a second one, a
 * moved date leaves the queue until the scan reports the new date, a received or cancelled order leaves it.
 */
export function poOverdueReported(ctx: WorkspaceContext): PoOverdue[] {
  if (getSetting<boolean>(ctx, 'purchasing.overdue_event') !== true) return [];
  const today = bookToday(ctx);
  const rows = ctx.store.db
    .prepare(
      `SELECT id, number, expected_on FROM purchase_order
        WHERE workspace_id = ? AND status = 'sent' AND expected_on IS NOT NULL AND expected_on < ? AND overdue_notified_on = expected_on AND ${bringsGoodsSql('purchase_order')}
        ORDER BY expected_on, number`,
    )
    .all(ctx.workspaceId, today) as { id: string; number: string; expected_on: string }[];
  return rows.map((r) => ({ poId: r.id, number: r.number, expectedOn: r.expected_on }));
}
