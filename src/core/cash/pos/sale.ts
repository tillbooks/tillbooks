/**
 * D243 R04, Verkauf am Tresen: the three money verbs of the counter.
 *
 * - `posSalePost` (ka-sale-quick and its rows): ONE balanced A02 entry per sale, source `pos`. Per sale rather
 *   than one per day: the receipt is the voucher of the sale (OR 957a), a void reverses exactly one entry, and the
 *   day's figure is the sum R02's Z report reads. The verb is also the plugin seam of a till app or scanner
 *   (ka-sale-device) and of a card terminal, whose approved result arrives as a `card` tender (ka-card-terminal).
 * - `posRefundPost` (ka-ret-refund, ka-ret-unlinked, ka-ret-cap): a NEW `pos` entry that debits revenue and VAT
 *   at the sale's own rate and credits the tender. The sale is never edited.
 * - `posSaleVoid` (ka-ret-void): the same-day Storno, the owned reversal of the sale's entry plus a void record
 *   with its own receipt number, so both stay visible to the Z report.
 *
 * IDEMPOTENT: each verb memoises its answer under its own name (`rememberIdempotent`); the entry inside posts
 * under a MINTED key, so no caller can know or pre-claim it (K1). Any refusal inside the transaction throws
 * `PosAbort`: the entry, the stock movements, the number and every row roll back together, and nothing is
 * memoised. Training sales (ka-sale-training) are stored, numbered in their own series and never posted.
 */
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { err, ok } from '../../result.js';
import type { Err, Result } from '../../result.js';
import type { LineInput } from '../../ledger/postEntry.js';
import { reverseOwnedEntry } from '../../ledger/reverseEntry.js';
import { recordStockMove } from '../../stock/movements.js';
import { createDocument } from '../../sales/document.js';
import { isContainer } from '../../sales/containerDeposits.js';
import { issueInvoice } from '../../sales/invoice.js';
import { computeLineTax } from '../../vat/applyVat.js';
import { refuseBeforeStartDay } from '../../vat/startDay.js';
import { ensureRegister, isRegisterRejection, resolveRegister } from '../registers.js';
import type { CashRegister } from '../registers.js';
import { cashSetting } from '../settings.js';
import { isTender, resolveTenderAccount } from '../tenders.js';
import type { Tender } from '../tenders.js';
import { isAccountRejection } from '../accounts.js';
import { buildSaleVat, isVatRegistered, priceSaleLines, checkSaleCode, defaultRevenueAccount } from './pricing.js';
import type { PricedLine } from './pricing.js';
import {
  POS_SOURCE,
  POS_VOID_OWNER,
  PosAbort,
  businessOf,
  guardedPos,
  isIsoDay,
  linesOf,
  loadSale,
  nextReceiptNo,
  posGate,
  receiptLabel,
  refundedByLine,
  refundsOf,
  renderReceipt,
  roundDiv,
  saleView,
  settingOn,
  storeReceipt,
  tendersOf,
  toMilli,
  today,
  voidOf,
} from './shared.js';
import type { SaleKind, SaleRow, SaleView, VatGroupView } from './shared.js';
import { postEvent } from '../../ledger/postingRules/door.js';

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const isMinor = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function keyOf(v: unknown): string | Err {
  return isStr(v) ? v : err('invalid_input', { field: 'idempotencyKey' });
}

interface ParsedTender {
  tender: Tender;
  amountMinor: number;
  voucherNo: string | null;
}

function parseTenders(raw: unknown, allowVoucher: boolean): ParsedTender[] | Err {
  if (!Array.isArray(raw) || raw.length === 0) return err('invalid_input', { field: 'tenders' });
  if (raw.length > 20) return err('invalid_input', { field: 'tenders', reason: 'at most 20 tenders' });
  const out: ParsedTender[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const t = raw[i] as unknown;
    const field = `tenders[${i}]`;
    if (!isObj(t) || !isTender(t['tender'])) return err('invalid_input', { field: `${field}.tender` });
    if (!isMinor(t['amountMinor']) || t['amountMinor'] === 0) return err('invalid_input', { field: `${field}.amountMinor` });
    const tender = t['tender'];
    if (tender === 'voucher' && !allowVoucher) return err('invalid_input', { field: `${field}.tender`, reason: 'a refund is paid back in cash, by card or by TWINT' });
    let voucherNo: string | null = null;
    if (tender === 'voucher') {
      if (!isStr(t['voucherNo']) || t['voucherNo'].length > 64) return err('invalid_input', { field: `${field}.voucherNo` });
      voucherNo = t['voucherNo'].trim();
    }
    out.push({ tender, amountMinor: t['amountMinor'], voucherNo });
  }
  return out;
}

function contactOf(ctx: WorkspaceContext, id: unknown): { id: string; name: string; email: string | null } | Err | null {
  if (id === undefined || id === null) return null;
  if (!isStr(id)) return err('invalid_input', { field: 'contactId' });
  const row = ctx.store.db.prepare('SELECT id, name, email FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as
    | { id: string; name: string; email: string | null }
    | undefined;
  return row ?? err('not_found', { field: 'contactId', contactId: id });
}

function fileExists(ctx: WorkspaceContext, id: string): boolean {
  return ctx.store.db.prepare('SELECT 1 AS p FROM stored_file WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) !== undefined;
}

/** The tender lines of the entry, one per account (debit for a sale, credit for a refund). */
function tenderLines(
  ctx: WorkspaceContext,
  register: CashRegister,
  tenders: readonly ParsedTender[],
  changeMinor: number,
  side: 'debit' | 'credit',
): { lines: LineInput[]; resolved: { tender: Tender; amountMinor: number; accountId: string; voucherNo: string | null }[] } {
  const byAccount = new Map<string, number>();
  const resolved: { tender: Tender; amountMinor: number; accountId: string; voucherNo: string | null }[] = [];
  let changeLeft = changeMinor;
  for (const t of tenders) {
    const acc = resolveTenderAccount(ctx, t.tender, register);
    if (isAccountRejection(acc)) throw new PosAbort(acc as Err);
    let booked = t.amountMinor;
    if (t.tender === 'cash' && changeLeft > 0) {
      const take = Math.min(changeLeft, booked);
      booked -= take;
      changeLeft -= take;
    }
    resolved.push({ tender: t.tender, amountMinor: t.amountMinor, accountId: acc.id, voucherNo: t.voucherNo });
    if (booked > 0) byAccount.set(acc.id, (byAccount.get(acc.id) ?? 0) + booked);
  }
  const lines: LineInput[] = [...byAccount.entries()].map(([account, amount]) => (side === 'debit' ? { account, debit: amount } : { account, credit: amount }));
  return { lines, resolved };
}

interface StoreSaleInput {
  id: string;
  register: CashRegister;
  kind: SaleKind;
  training: boolean;
  date: string;
  priceMode: 'gross' | 'net';
  consumption: string | null;
  contactId: string | null;
  buyerName: string | null;
  buyerAddress: string | null;
  totalMinor: number;
  tenderedCashMinor: number;
  changeMinor: number;
  cashKeptMinor: number;
  saleDiscountMinor: number;
  vat: readonly VatGroupView[];
  entryId: string | null;
  documentId: string | null;
  refundOfSaleId: string | null;
  voidOfSaleId: string | null;
  reason: string | null;
  gwg: Record<string, unknown> | null;
  warnings: readonly string[];
  lines: readonly (PricedLine & { stockKey?: string | null })[];
  tenders: readonly { tender: Tender; amountMinor: number; accountId: string; voucherNo: string | null }[];
  refersTo: string | null;
  documentRef: string | null;
}

/** Number the record in its Kasse's series, store it with lines, tenders and the frozen receipt. */
function storeSale(ctx: WorkspaceContext, s: StoreSaleInput): SaleRow {
  const no = nextReceiptNo(ctx, s.register.id, s.training);
  const label = receiptLabel(no, s.training);
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO pos_sale (id, workspace_id, register_id, kind, training, receipt_no, receipt_label, date, price_mode, consumption,
         contact_id, buyer_name, buyer_address, total_minor, tendered_cash_minor, change_minor, cash_kept_minor, sale_discount_minor,
         vat_json, entry_id, document_id, refund_of_sale_id, void_of_sale_id, reason, gwg_json, warnings_json, created_at, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      s.id, ctx.workspaceId, s.register.id, s.kind, s.training ? 1 : 0, no, label, s.date, s.priceMode, s.consumption,
      s.contactId, s.buyerName, s.buyerAddress, s.totalMinor, s.tenderedCashMinor, s.changeMinor, s.cashKeptMinor, s.saleDiscountMinor,
      JSON.stringify(s.vat), s.entryId, s.documentId, s.refundOfSaleId, s.voidOfSaleId, s.reason, s.gwg === null ? null : JSON.stringify(s.gwg),
      JSON.stringify(s.warnings), now, ctx.actor,
    );
  const insLine = ctx.store.db.prepare(
    `INSERT INTO pos_sale_line (id, workspace_id, sale_id, position, item_id, description, quantity_milli, unit_price_minor,
       line_discount_minor, sale_discount_minor, amount_minor, tax_code, rate_bp, revenue_account_id, refund_of_line_id, stock_movement_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const l of s.lines) {
    insLine.run(
      ctx.ids.next('posline'), ctx.workspaceId, s.id, l.position, l.itemId, l.description, l.quantityMilli, l.unitPriceMinor,
      l.lineDiscountMinor, l.saleDiscountMinor, l.amountMinor, l.taxCode, l.rateBp, l.revenueAccountId, l.refundOfLineId, l.stockKey ?? null,
    );
  }
  const insTender = ctx.store.db.prepare(
    'INSERT INTO pos_sale_tender (id, workspace_id, sale_id, position, tender, amount_minor, account_id, voucher_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  s.tenders.forEach((t, i) => insTender.run(ctx.ids.next('postnd'), ctx.workspaceId, s.id, i + 1, t.tender, t.amountMinor, t.accountId, t.voucherNo));
  const row = loadSale(ctx, s.id) as SaleRow;
  const biz = businessOf(ctx);
  const text = renderReceipt({
    businessName: biz.name,
    vatNo: biz.vatNo,
    registerName: s.register.name,
    // The counter refuses a Kasse of another currency than the book (`currency_not_supported`).
    currency: s.register.currency,
    row,
    lines: s.lines.map((l) => ({ description: l.description, quantity_milli: l.quantityMilli, amount_minor: l.amountMinor, line_discount_minor: l.lineDiscountMinor, rate_bp: l.rateBp })),
    vat: s.vat,
    tenders: s.tenders.map((t) => ({ tender: t.tender, amount_minor: t.amountMinor, voucher_no: t.voucherNo })),
    refersTo: s.refersTo,
    documentRef: s.documentRef,
  });
  storeReceipt(ctx, 'sale', { saleId: s.id }, text);
  ctx.audit.record({ entityKind: 'pos_sale', entityId: s.id, action: s.kind, actor: ctx.actor, at: now });
  return row;
}

function moveStock(ctx: WorkspaceContext, line: PricedLine, reason: 'issue' | 'return', refId: string, date: string): string | null {
  if (!line.trackStock || line.itemId === null || !settingOn(ctx, 'pos.move_stock')) return null;
  if (line.quantityMilli % 1000 !== 0) throw new PosAbort(err('stock_quantity_not_whole', { itemId: line.itemId, quantityMilli: line.quantityMilli }));
  const key = ctx.ids.next('posstock');
  const moved = recordStockMove(ctx, { itemId: line.itemId, qty: line.quantityMilli / 1000, reason, movedAt: date, refKind: 'pos_sale', refId, idempotencyKey: key });
  if (!moved.ok) throw new PosAbort(moved as Err);
  return key;
}

export type PosResult = {
  sale: SaleView;
  receipt: { text: string; print: string };
  recipientOffer: boolean;
  warnings: string[];
};

function resultOf(ctx: WorkspaceContext, row: SaleRow, recipientOffer: boolean, warnings: string[]): Result<PosResult> {
  const text = (ctx.store.db
    .prepare("SELECT text FROM pos_receipt WHERE workspace_id = ? AND sale_id = ? AND kind = 'sale' LIMIT 1")
    .get(ctx.workspaceId, row.id) as { text: string }).text;
  return ok<PosResult>({
    sale: saleView(ctx, row),
    receipt: { text, print: String(cashSetting<string>(ctx, 'pos.receipt_print')) },
    recipientOffer,
    warnings,
  });
}

function dateOf(input: Record<string, unknown>, ctx: WorkspaceContext): string | Err {
  if (input['date'] === undefined || input['date'] === null) return today(ctx);
  return isIsoDay(input['date']) ? input['date'] : err('invalid_input', { field: 'date' });
}

function textOrNull(v: unknown, field: string, max: number): string | null | Err {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length > max) return err('invalid_input', { field });
  const t = v.trim();
  return t.length === 0 ? null : t;
}

// --- pos_sale_post ----------------------------------------------------------------------------------

export function posSalePost(outer: WorkspaceContext, input: Record<string, unknown>): Result<PosResult> {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const key = keyOf(input['idempotencyKey']);
  if (typeof key !== 'string') return key;
  const replayed = ctx.store.recallIdempotent<Result<PosResult>>(ctx.workspaceId, key, 'pos_sale_post');
  if (replayed !== undefined) return replayed;

  const register = resolveRegister(ctx, input['registerId']);
  if (isRegisterRejection(register)) return register as Err;
  if (register.archived) return err('register_archived', { registerId: register.id });
  if (register.kind !== 'till') return err('register_not_a_till', { registerId: register.id });
  const base = ctx.store.db.prepare('SELECT base_currency FROM workspace WHERE id = ?').get(ctx.workspaceId) as { base_currency: string };
  if (register.currency !== base.base_currency) return err('currency_not_supported', { registerId: register.id, currency: register.currency });

  const date = dateOf(input, ctx);
  if (typeof date !== 'string') return date;
  const priceMode = cashSetting<string>(ctx, 'pos.price_mode') === 'net' ? 'net' : 'gross';
  const consumptionRaw = input['consumption'];
  let consumption: 'onsite' | 'takeaway' | null = null;
  if (consumptionRaw !== undefined && consumptionRaw !== null) {
    if (consumptionRaw !== 'onsite' && consumptionRaw !== 'takeaway') return err('invalid_input', { field: 'consumption' });
    if (!settingOn(ctx, 'pos.takeaway_toggle')) return err('setting_off', { setting: 'pos.takeaway_toggle', field: 'consumption' });
    consumption = consumptionRaw;
  } else if (settingOn(ctx, 'pos.takeaway_toggle')) {
    return err('invalid_input', { field: 'consumption', reason: 'onsite or takeaway' });
  }
  const vatRegistered = isVatRegistered(ctx, date);
  const priced = priceSaleLines(ctx, input['lines'], input, { date, priceMode, consumption, vatRegistered, contactId: typeof input['contactId'] === 'string' ? input['contactId'] : null });
  if (!Array.isArray(priced)) return priced;
  // J02 US-J02.10: the till books turnover and keeps no deposit, so a container is refused here rather than booked wrong.
  // On account it is an invoice, which does know deposits, and carries no VAT.
  const crate = priced.find((l) => isContainer(ctx, l.itemId) && (input['onAccount'] !== true || (l.taxCode ?? 'none') !== 'none'));
  if (crate !== undefined) return err('container_not_at_till', { field: `lines[${crate.position - 1}].itemId`, itemId: crate.itemId, reason: 'the till cannot hold a deposit; charge it on an invoice (onAccount: true, taxCode: none on that line)' });
  const vat = buildSaleVat(ctx, priced, priceMode, { refund: false, supplyDate: date });
  if ('ok' in vat) return vat;
  if (vat.totalMinor <= 0) return err('empty_sale', { totalMinor: vat.totalMinor });

  const contact = contactOf(ctx, input['contactId']);
  if (contact !== null && 'ok' in contact) return contact;
  const buyerName = textOrNull(input['buyerName'], 'buyerName', 200);
  if (buyerName !== null && typeof buyerName !== 'string') return buyerName;
  const buyerAddress = textOrNull(input['buyerAddress'], 'buyerAddress', 500);
  if (buyerAddress !== null && typeof buyerAddress !== 'string') return buyerAddress;
  const nameOnReceipt = buyerName ?? (contact !== null ? contact.name : null);

  // ka-sale-on-account: no tenders, an invoice instead of a cash entry.
  const onAccount = input['onAccount'] === true;
  let tenders: ParsedTender[] = [];
  let tenderedCash = 0;
  let change = 0;
  if (onAccount) {
    if (contact === null) return err('invalid_input', { field: 'contactId', reason: 'a sale on account names the customer' });
    if (input['tenders'] !== undefined && !(Array.isArray(input['tenders']) && input['tenders'].length === 0)) {
      return err('invalid_input', { field: 'tenders', reason: 'a sale on account is paid later' });
    }
  } else {
    const parsed = parseTenders(input['tenders'], true);
    if (!Array.isArray(parsed)) return parsed;
    tenders = parsed;
    const sum = tenders.reduce((a, t) => a + t.amountMinor, 0);
    tenderedCash = tenders.filter((t) => t.tender === 'cash').reduce((a, t) => a + t.amountMinor, 0);
    if (sum < vat.totalMinor) return err('tenders_short', { totalMinor: vat.totalMinor, tenderedMinor: sum, missingMinor: vat.totalMinor - sum });
    change = sum - vat.totalMinor;
    if (change > tenderedCash) return err('tenders_exceed_total', { totalMinor: vat.totalMinor, tenderedMinor: sum, reason: 'only cash gives change' });
  }
  const cashKept = tenderedCash - change;

  // ka-rcpt-400: above the limit the receipt offers (or requires) the buyer.
  const limit = Number(cashSetting<number>(ctx, 'pos.receipt_recipient_limit_minor'));
  const recipientRule = String(cashSetting<string>(ctx, 'pos.receipt_recipient_above_limit'));
  const above = vat.totalMinor > limit;
  if (above && recipientRule === 'require' && (nameOnReceipt === null || (buyerAddress === null && contact === null))) {
    return err('needs_buyer_details', { totalMinor: vat.totalMinor, limitMinor: limit, setting: 'pos.receipt_recipient_above_limit' });
  }
  const recipientOffer = above && recipientRule === 'offer' && nameOnReceipt === null;

  const training = settingOn(ctx, 'pos.training_mode');
  if (training && onAccount) return err('training_no_invoice', { setting: 'pos.training_mode' });

  // ka-law-gwg / ka-law-gwg-docs: the cash of the deal, split payments added up.
  const warnings: string[] = [];
  const gwgIn = isObj(input['gwg']) ? input['gwg'] : {};
  if (input['gwg'] !== undefined && !isObj(input['gwg'])) return err('invalid_input', { field: 'gwg' });
  const dealRef = textOrNull(gwgIn['dealRef'], 'gwg.dealRef', 100);
  if (dealRef !== null && typeof dealRef !== 'string') return dealRef;
  let gwg: Record<string, unknown> | null = dealRef !== null ? { dealRef } : null;
  if (!training && settingOn(ctx, 'cash.gwg_warning')) {
    const kind = String(cashSetting<string>(ctx, 'cash.gwg_dealer_kind'));
    if (kind !== 'bank_metals') {
      const earlier =
        dealRef === null
          ? 0
          : ((ctx.store.db
              .prepare(
                "SELECT COALESCE(SUM(cash_kept_minor), 0) AS n FROM pos_sale WHERE workspace_id = ? AND kind = 'sale' AND training = 0 AND json_extract(gwg_json, '$.dealRef') = ?",
              )
              .get(ctx.workspaceId, dealRef) as { n: number }).n);
      const cashInDeal = earlier + cashKept;
      const limitMinor =
        kind === 'real_estate' ? 0 : kind === 'precious_metals' ? Number(cashSetting<number>(ctx, 'cash.gwg_limit_precious_minor')) : Number(cashSetting<number>(ctx, 'cash.gwg_limit_minor'));
      if (cashInDeal > limitMinor && cashKept > 0) {
        const idCopy = textOrNull(gwgIn['idCopyFileId'], 'gwg.idCopyFileId', 100);
        const owner = textOrNull(gwgIn['beneficialOwnerFileId'], 'gwg.beneficialOwnerFileId', 100);
        const missing: string[] = [];
        if (nameOnReceipt === null) missing.push('buyerName');
        if (buyerAddress === null) missing.push('buyerAddress');
        if (typeof idCopy !== 'string') missing.push('gwg.idCopyFileId');
        if (typeof owner !== 'string') missing.push('gwg.beneficialOwnerFileId');
        if (missing.length > 0) {
          return err('gwg_identification_required', { cashInDealMinor: cashInDeal, limitMinor, dealerKind: kind, missing, setting: 'cash.gwg_warning' });
        }
        for (const [f, id] of [['gwg.idCopyFileId', idCopy], ['gwg.beneficialOwnerFileId', owner]] as const) {
          if (!fileExists(ctx, id as string)) return err('not_found', { field: f, fileId: id });
        }
        gwg = { dealRef, cashInDealMinor: cashInDeal, limitMinor, dealerKind: kind, idCopyFileId: idCopy, beneficialOwnerFileId: owner, buyerName: nameOnReceipt, buyerAddress };
        warnings.push('gwg_limit_reached');
      }
    }
  }

  const saleId = ctx.ids.next('possale');
  const outcome = guardedPos(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, key, 'pos_sale_post', (): Result<PosResult> => {
      const reg = ensureRegister(ctx, register.id === 'default' ? undefined : register.id);
      if (isRegisterRejection(reg)) throw new PosAbort(reg as Err);
      let entryId: string | null = null;
      let documentId: string | null = null;
      let documentRef: string | null = null;
      let resolved: { tender: Tender; amountMinor: number; accountId: string; voucherNo: string | null }[] = [];
      if (!training && !onAccount) {
        const t = tenderLines(ctx, reg, tenders, change, 'debit');
        resolved = t.resolved;
        const posted = postEvent(ctx, 'pos sale posted', {
          date,
          source: POS_SOURCE,
          description: `Verkauf am Tresen, Kasse ${reg.name}`,
          idempotencyKey: ctx.ids.next('posentry'),
          lines: [...t.lines, ...vat.lines],
        });
        if (!posted.ok) throw new PosAbort(posted as Err);
        entryId = posted.entryId;
      } else if (training) {
        resolved = tenders.map((t) => ({ tender: t.tender, amountMinor: t.amountMinor, accountId: t.tender === 'cash' ? reg.ledgerAccountId : '', voucherNo: t.voucherNo }));
      }
      if (onAccount) {
        const doc = createDocument(ctx, {
          type: 'invoice',
          contactId: contact!.id,
          supplyDate: date,
          lines: priced.map((l) => ({
            ...(l.itemId !== null ? { itemId: l.itemId } : {}),
            description: l.description,
            quantityMilli: l.quantityMilli,
            unitPriceMinor: netUnitPrice(ctx, l, priceMode, date),
            taxCode: l.taxCode,
          })),
          notes: 'Verkauf am Tresen, auf Rechnung',
          ...(typeof input['overrideReason'] === 'string' ? { overrideReason: input['overrideReason'] } : {}),
          idempotencyKey: ctx.ids.next('posdoc'),
        });
        if (!doc.ok) throw new PosAbort(doc as Err);
        documentId = (doc['document'] as { id: string }).id;
        // D343: a late customer or a passed limit is said at the counter too. The issue below asks nothing twice.
        for (const w of (doc['warnings'] as { code?: unknown; overrideReason?: unknown }[] | undefined) ?? []) {
          if (String(w.code).startsWith('customer_') && w.overrideReason === undefined) warnings.push(String(w.code));
        }
        if (String(cashSetting<string>(ctx, 'pos.on_account_issue')) === 'issue') {
          const issued = issueInvoice(ctx, { invoiceId: documentId, idempotencyKey: ctx.ids.next('posissue') });
          if (!issued.ok) throw new PosAbort(issued as Err);
          // Goods that left without their containers: the sale says so, for nobody sees the draft any more.
          if (((issued as { warnings?: { code?: unknown }[] }).warnings ?? []).some((w) => w.code === 'containers_missing')) warnings.push('containers_missing');
        }
        const numberRow = ctx.store.db.prepare('SELECT number FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as { number: string | null } | undefined;
        documentRef = numberRow?.number ?? 'Entwurf';
      }
      const lines = training || onAccount ? priced : priced.map((l) => ({ ...l, stockKey: moveStock(ctx, l, 'issue', saleId, date) }));
      const row = storeSale(ctx, {
        id: saleId, register: reg, kind: 'sale', training, date, priceMode, consumption,
        contactId: contact?.id ?? null, buyerName: nameOnReceipt, buyerAddress, totalMinor: vat.totalMinor,
        tenderedCashMinor: tenderedCash, changeMinor: change, cashKeptMinor: onAccount ? 0 : cashKept,
        saleDiscountMinor: priced.reduce((a, l) => a + l.saleDiscountMinor, 0), vat: vat.groups,
        entryId, documentId, refundOfSaleId: null, voidOfSaleId: null, reason: null, gwg, warnings,
        lines, tenders: resolved, refersTo: null, documentRef,
      });
      return resultOf(ctx, row, recipientOffer, warnings);
    }),
  );
  return outcome;
}

/** A gross unit price brought to the invoice's net unit price at the line's rate (A11 recomputes the total). */
function netUnitPrice(ctx: WorkspaceContext, l: PricedLine, priceMode: 'gross' | 'net', date: string): number {
  const effective = roundDiv(l.amountMinor * 1000, l.quantityMilli);
  if (priceMode === 'net' || l.taxCode === null) return effective;
  const c = computeLineTax(ctx, { amountMinor: effective, amountIsGross: true, taxCode: l.taxCode, supplyDate: date });
  return c.ok ? (c['netMinor'] as number) : effective;
}

// --- pos_refund_post --------------------------------------------------------------------------------

export function posRefundPost(outer: WorkspaceContext, input: Record<string, unknown>): Result<PosResult> {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const key = keyOf(input['idempotencyKey']);
  if (typeof key !== 'string') return key;
  const replayed = ctx.store.recallIdempotent<Result<PosResult>>(ctx.workspaceId, key, 'pos_refund_post');
  if (replayed !== undefined) return replayed;

  const date = dateOf(input, ctx);
  if (typeof date !== 'string') return date;
  const reason = textOrNull(input['reason'], 'reason', 500);
  if (reason !== null && typeof reason !== 'string') return reason;
  const warnings: string[] = [];
  let lines: PricedLine[];
  let sale: SaleRow | undefined;
  let register: CashRegister;
  let priceMode: 'gross' | 'net';
  let supplyDate: string;
  let training: boolean;
  /** D00 US-D00.57: refund line position to the sale line's stock movement key (only lines whose sale moved stock). */
  const saleMovementKeys = new Map<number, string>();

  if (input['saleId'] !== undefined && input['saleId'] !== null) {
    sale = loadSale(ctx, input['saleId']);
    if (sale === undefined || sale.kind !== 'sale') return err('not_found', { field: 'saleId', saleId: input['saleId'] });
    if (voidOf(ctx, sale.id) !== undefined) return err('sale_voided', { saleId: sale.id });
    if (sale.document_id !== null) return err('on_account_use_credit_note', { saleId: sale.id, documentId: sale.document_id });
    const reg = resolveRegister(ctx, sale.register_id);
    if (isRegisterRejection(reg)) return reg as Err;
    register = reg;
    priceMode = sale.price_mode;
    supplyDate = sale.date;
    training = sale.training === 1;
    const saleLines = linesOf(ctx, sale.id);
    const done = refundedByLine(ctx, sale.id);
    const wanted: { lineId: string; qtyMilli: number }[] = [];
    if (input['lines'] === undefined) {
      for (const l of saleLines) {
        const q = l.quantity_milli - (done.get(l.id)?.qtyMilli ?? 0);
        if (q > 0) wanted.push({ lineId: l.id, qtyMilli: q });
      }
    } else {
      if (!Array.isArray(input['lines']) || input['lines'].length === 0) return err('invalid_input', { field: 'lines' });
      for (let i = 0; i < input['lines'].length; i += 1) {
        const r = input['lines'][i] as unknown;
        if (!isObj(r) || !isStr(r['saleLineId'])) return err('invalid_input', { field: `lines[${i}].saleLineId` });
        const q = toMilli(r['quantity']);
        if (q === null) return err('invalid_input', { field: `lines[${i}].quantity` });
        wanted.push({ lineId: r['saleLineId'], qtyMilli: q });
      }
    }
    if (wanted.length === 0) return err('refund_exceeds_sale', { saleId: sale.id, reason: 'everything is refunded already' });
    lines = [];
    const seen = new Map<string, number>();
    for (let i = 0; i < wanted.length; i += 1) {
      const w = wanted[i]!;
      const l = saleLines.find((x) => x.id === w.lineId);
      if (l === undefined) return err('not_found', { field: `lines[${i}].saleLineId`, saleLineId: w.lineId });
      const already = (seen.get(l.id) ?? 0) + (done.get(l.id)?.qtyMilli ?? 0);
      const after = already + w.qtyMilli;
      // ka-ret-cap: never more back than sold, per line and across partial refunds.
      if (after > l.quantity_milli) {
        return err('refund_exceeds_sale', { saleLineId: l.id, soldQuantityMilli: l.quantity_milli, refundedQuantityMilli: already, requestedQuantityMilli: w.qtyMilli });
      }
      seen.set(l.id, (seen.get(l.id) ?? 0) + w.qtyMilli);
      // The amount follows the quantity cumulatively, so the parts of a line refunded in pieces sum to the line.
      const amount = roundDiv(l.amount_minor * after, l.quantity_milli) - roundDiv(l.amount_minor * already, l.quantity_milli);
      // D00 US-D00.57 (repairs D4): what goes back is what the SALE took out, read off the sale line's own stock
      // movement, never the item's `track_stock` of today (a service sold then, stocked now, returns nothing).
      if (l.stock_movement_key !== null) saleMovementKeys.set(i + 1, l.stock_movement_key);
      lines.push({
        position: i + 1, itemId: l.item_id, description: l.description, quantityMilli: w.qtyMilli, unitPriceMinor: l.unit_price_minor,
        lineDiscountMinor: 0, saleDiscountMinor: 0, amountMinor: amount, taxCode: l.tax_code, rateBp: l.rate_bp,
        revenueAccountId: l.revenue_account_id, trackStock: l.stock_movement_key !== null, refundOfLineId: l.id,
      });
    }
  } else {
    // ka-ret-unlinked: no sale, a reason always; pos.refund_needs_original decides warn or refuse.
    if (String(cashSetting<string>(ctx, 'pos.refund_needs_original')) === 'refuse') return err('refund_needs_original', { setting: 'pos.refund_needs_original' });
    if (reason === null) return err('reason_required', { field: 'reason' });
    warnings.push('refund_without_sale');
    const reg = resolveRegister(ctx, input['registerId']);
    if (isRegisterRejection(reg)) return reg as Err;
    if (reg.archived) return err('register_archived', { registerId: reg.id });
    register = reg;
    priceMode = cashSetting<string>(ctx, 'pos.price_mode') === 'net' ? 'net' : 'gross';
    supplyDate = date;
    training = settingOn(ctx, 'pos.training_mode');
    if (!Array.isArray(input['lines']) || input['lines'].length === 0) return err('invalid_input', { field: 'lines' });
    const registered = isVatRegistered(ctx, date);
    const fallbackCode = String(cashSetting<string>(ctx, 'pos.default_tax_code'));
    const revenue = defaultRevenueAccount(ctx);
    if (typeof revenue !== 'string') return revenue;
    lines = [];
    for (let i = 0; i < input['lines'].length; i += 1) {
      const r = input['lines'][i] as unknown;
      if (!isObj(r) || !isStr(r['description'])) return err('invalid_input', { field: `lines[${i}].description` });
      if (!isMinor(r['amountMinor']) || r['amountMinor'] === 0) return err('invalid_input', { field: `lines[${i}].amountMinor` });
      const code = registered ? (isStr(r['taxCode']) ? r['taxCode'] : fallbackCode) : null;
      const checked = checkSaleCode(ctx, code, date, `lines[${i}].taxCode`);
      if ('ok' in checked) return checked;
      // erf-V10: a refund without its sale corrects nothing that stands, so its code is a new choice.
      const early = refuseBeforeStartDay(ctx, code, date);
      if (early !== null) return { ...early, field: `lines[${i}].taxCode` } as Err;
      lines.push({
        position: i + 1, itemId: null, description: r['description'].trim().slice(0, 200), quantityMilli: 1000, unitPriceMinor: r['amountMinor'],
        lineDiscountMinor: 0, saleDiscountMinor: 0, amountMinor: r['amountMinor'], taxCode: code, rateBp: checked.rateBp,
        revenueAccountId: revenue, trackStock: false, refundOfLineId: null,
      });
    }
  }
  const vat = buildSaleVat(ctx, lines, priceMode, { refund: true, supplyDate });
  if ('ok' in vat) return vat;
  if (vat.totalMinor <= 0) return err('empty_sale', { totalMinor: vat.totalMinor });
  let tenders: ParsedTender[];
  if (input['tenders'] === undefined) {
    tenders = [{ tender: 'cash', amountMinor: vat.totalMinor, voucherNo: null }];
  } else {
    const parsed = parseTenders(input['tenders'], false);
    if (!Array.isArray(parsed)) return parsed;
    tenders = parsed;
    const sum = tenders.reduce((a, t) => a + t.amountMinor, 0);
    if (sum !== vat.totalMinor) return err('tenders_not_total', { totalMinor: vat.totalMinor, tenderedMinor: sum });
  }
  const cashOut = tenders.filter((t) => t.tender === 'cash').reduce((a, t) => a + t.amountMinor, 0);

  const refundId = ctx.ids.next('possale');
  return guardedPos(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, key, 'pos_refund_post', (): Result<PosResult> => {
      const reg = ensureRegister(ctx, register.id === 'default' ? undefined : register.id);
      if (isRegisterRejection(reg)) throw new PosAbort(reg as Err);
      let entryId: string | null = null;
      let resolved = tenders.map((t) => ({ tender: t.tender, amountMinor: t.amountMinor, accountId: '', voucherNo: t.voucherNo }));
      if (!training) {
        const t = tenderLines(ctx, reg, tenders, 0, 'credit');
        resolved = t.resolved;
        const posted = postEvent(ctx, 'pos refund posted', {
          date,
          source: POS_SOURCE,
          description: sale !== undefined ? `Rückgabe am Tresen zu Verkauf Nr. ${sale.receipt_label}` : `Rückzahlung am Tresen: ${reason}`,
          idempotencyKey: ctx.ids.next('posentry'),
          lines: [...vat.lines, ...t.lines],
        });
        if (!posted.ok) throw new PosAbort(posted as Err);
        entryId = posted.entryId;
      }
      const stored = training
        ? lines
        : lines.map((l) => ({
            ...l,
            stockKey: sale !== undefined ? returnSaleStock(ctx, l, saleMovementKeys.get(l.position) ?? null, refundId, date) : moveStock(ctx, l, 'return', refundId, date),
          }));
      const row = storeSale(ctx, {
        id: refundId, register: reg, kind: 'refund', training, date, priceMode, consumption: sale?.consumption ?? null,
        contactId: sale?.contact_id ?? null, buyerName: null, buyerAddress: null, totalMinor: vat.totalMinor,
        tenderedCashMinor: cashOut, changeMinor: 0, cashKeptMinor: -cashOut, saleDiscountMinor: 0, vat: vat.groups,
        entryId, documentId: null, refundOfSaleId: sale?.id ?? null, voidOfSaleId: null, reason, gwg: null, warnings,
        lines: stored, tenders: resolved, refersTo: sale !== undefined ? `Verkauf Nr. ${sale.receipt_label} vom ${sale.date}` : null, documentRef: null,
      });
      return resultOf(ctx, row, false, warnings);
    }),
  );
}

// --- pos_sale_void ----------------------------------------------------------------------------------

export function posSaleVoid(outer: WorkspaceContext, input: Record<string, unknown>): Result<PosResult> {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const key = keyOf(input['idempotencyKey']);
  if (typeof key !== 'string') return key;
  const replayed = ctx.store.recallIdempotent<Result<PosResult>>(ctx.workspaceId, key, 'pos_sale_void');
  if (replayed !== undefined) return replayed;
  const reason = textOrNull(input['reason'], 'reason', 500);
  if (typeof reason !== 'string') return err('reason_required', { field: 'reason' });
  const sale = loadSale(ctx, input['saleId']);
  if (sale === undefined || sale.kind !== 'sale') return err('not_found', { field: 'saleId', saleId: input['saleId'] });
  const existing = voidOf(ctx, sale.id);
  if (existing !== undefined) return err('already_voided', { saleId: sale.id, voidSaleId: existing.id });
  if (sale.document_id !== null) return err('on_account_use_credit_note', { saleId: sale.id, documentId: sale.document_id });
  if (refundsOf(ctx, sale.id).length > 0) return err('sale_has_refunds', { saleId: sale.id });
  const day = today(ctx);
  if (sale.date !== day) return err('void_not_same_day', { saleId: sale.id, saleDate: sale.date, today: day, reason: 'a sale of another day is returned with a refund' });
  const reg = resolveRegister(ctx, sale.register_id);
  if (isRegisterRejection(reg)) return reg as Err;

  const voidId = ctx.ids.next('possale');
  return guardedPos(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, key, 'pos_sale_void', (): Result<PosResult> => {
      let entryId: string | null = null;
      if (sale.training === 0 && sale.entry_id !== null) {
        const rev = reverseOwnedEntry(ctx, { entryId: sale.entry_id, date: day, description: `Storno Verkauf Nr. ${sale.receipt_label}: ${reason}`, idempotencyKey: ctx.ids.next('posvoid') }, POS_VOID_OWNER);
        if (!rev.ok) throw new PosAbort(rev as Err);
        entryId = rev.reversalId;
      }
      const saleLines = linesOf(ctx, sale.id);
      const lines: (PricedLine & { stockKey?: string | null })[] = saleLines.map((l) => {
        const priced: PricedLine = {
          position: l.position, itemId: l.item_id, description: l.description, quantityMilli: l.quantity_milli, unitPriceMinor: l.unit_price_minor,
          lineDiscountMinor: l.line_discount_minor, saleDiscountMinor: l.sale_discount_minor, amountMinor: l.amount_minor, taxCode: l.tax_code,
          rateBp: l.rate_bp, revenueAccountId: l.revenue_account_id, trackStock: l.stock_movement_key !== null, refundOfLineId: l.id,
        };
        // The stock a sale issued comes back (only what it really issued: its movement key says so).
        return { ...priced, stockKey: l.stock_movement_key !== null && sale.training === 0 ? moveStockBack(ctx, priced, voidId, day) : null };
      });
      const tenders = tendersOf(ctx, sale.id).map((t) => ({ tender: t.tender, amountMinor: t.amount_minor, accountId: t.account_id, voucherNo: t.voucher_no }));
      const row = storeSale(ctx, {
        id: voidId, register: reg, kind: 'void', training: sale.training === 1, date: day, priceMode: sale.price_mode, consumption: sale.consumption,
        contactId: sale.contact_id, buyerName: sale.buyer_name, buyerAddress: sale.buyer_address, totalMinor: sale.total_minor,
        tenderedCashMinor: sale.tendered_cash_minor, changeMinor: sale.change_minor, cashKeptMinor: -sale.cash_kept_minor,
        saleDiscountMinor: sale.sale_discount_minor, vat: JSON.parse(sale.vat_json) as VatGroupView[], entryId, documentId: null,
        refundOfSaleId: null, voidOfSaleId: sale.id, reason, gwg: null, warnings: [], lines, tenders,
        refersTo: `Verkauf Nr. ${sale.receipt_label}`, documentRef: null,
      });
      return resultOf(ctx, row, false, []);
    }),
  );
}

/**
 * D00 US-D00.57 (repairs D4, R1 "unit cost of a refund"): a linked refund puts back only what its sale took out, at
 * the sale's own cost. The return names the sale's issue movement (`cancelsMovementId`), so J03 reads the two rows
 * as a cancelling pair and values the return at the issue's cost, never at the item's cost of today (sold at 8.00,
 * cost now 10.00, 5 back: stock value +40.00). The issue guard refuses more back than the issue moved. A sale line
 * that moved nothing returns nothing; one whose movement is not found (a sale before the link) returns at the
 * item's cost as before and is marked `cost_estimated`. One movement per refund line, under the refund's key.
 */
function returnSaleStock(ctx: WorkspaceContext, line: PricedLine, saleMovementKey: string | null, refId: string, date: string): string | null {
  if (saleMovementKey === null || line.itemId === null) return null;
  if (line.quantityMilli % 1000 !== 0) throw new PosAbort(err('stock_quantity_not_whole', { itemId: line.itemId, quantityMilli: line.quantityMilli }));
  const issue = ctx.store.db
    .prepare('SELECT id, location_id FROM stock_movement WHERE workspace_id = ? AND idempotency_key = ? AND qty < 0')
    .get(ctx.workspaceId, saleMovementKey) as { id: string; location_id: string } | undefined;
  const key = ctx.ids.next('posstock');
  const base = { itemId: line.itemId, qty: line.quantityMilli / 1000, reason: 'return' as const, movedAt: date, refKind: 'pos_sale', refId, idempotencyKey: key };
  const moved =
    issue !== undefined
      ? recordStockMove(ctx, { ...base, locationId: issue.location_id }, { cancelsMovementId: issue.id })
      : recordStockMove(ctx, base, { description: 'cost_estimated' });
  if (!moved.ok) throw new PosAbort(moved as Err);
  return key;
}

function moveStockBack(ctx: WorkspaceContext, line: PricedLine, refId: string, date: string): string {
  const key = ctx.ids.next('posstock');
  const moved = recordStockMove(ctx, { itemId: line.itemId as string, qty: line.quantityMilli / 1000, reason: 'return', movedAt: date, refKind: 'pos_sale', refId, idempotencyKey: key });
  if (!moved.ok) throw new PosAbort(moved as Err);
  return key;
}
