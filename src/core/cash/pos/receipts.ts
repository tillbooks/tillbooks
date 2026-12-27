/**
 * D243 R04: the reads of the counter (the day's sales, the till roll, the day's voids for R02's Z report) and the
 * receipt verbs (ka-rcpt-copy, ka-rcpt-email, ka-law-fiscal, ka-rcpt-payment).
 *
 * Training records (ka-sale-training) never appear in a day read, the roll or the void read; they are listed only
 * when a caller asks for `training: true`. §H-TENANT on every query.
 */
import { renderPdf } from '../../reportbuilder/render.js';
import type { WorkspaceContext } from '../../context.js';
import { withCashRight } from '../admin/cashRight.js';
import { err, ok } from '../../result.js';
import type { Err, Result } from '../../result.js';
import { cashLedgerAccountIds, isRegisterRejection, resolveRegister } from '../registers.js';
import { cashSetting } from '../settings.js';
import { resolveContactRef } from '../../sales/contact.js';
import { paperMailBody } from '../../customization/paperMail.js';
import { landMail, mailPaper, readSendAttempt } from '../../sales/sendAttempt.js';
import type { MailedPaper } from '../../sales/sendAttempt.js';
import { businessOf, chf, guardedPos, isIsoDay, loadSale, posGate, PosAbort, receiptTextOf, saleView, storeReceipt, today } from './shared.js';
import type { SaleRow } from './shared.js';
import { liveAllocation } from '../../payments/allocationLive.js';

const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const keyOf = (v: unknown): string | Err => (isStr(v) ? v : err('invalid_input', { field: 'idempotencyKey' }));

function dayFilter(ctx: WorkspaceContext, input: Record<string, unknown>): { registerId: string; date: string } | Err {
  const reg = resolveRegister(ctx, input['registerId']);
  if (isRegisterRejection(reg)) return reg as Err;
  const date = input['date'] === undefined || input['date'] === null ? today(ctx) : input['date'];
  if (!isIsoDay(date)) return err('invalid_input', { field: 'date' });
  return { registerId: reg.id, date };
}

function dayRows(ctx: WorkspaceContext, registerId: string, date: string, training: boolean, kind?: string): SaleRow[] {
  return ctx.store.db
    .prepare(
      `SELECT * FROM pos_sale WHERE workspace_id = ? AND register_id = ? AND date = ? AND training = ? ${kind !== undefined ? 'AND kind = ?' : ''}
        ORDER BY receipt_no`,
    )
    .all(ctx.workspaceId, registerId, date, training ? 1 : 0, ...(kind !== undefined ? [kind] : [])) as SaleRow[];
}

/** `pos_sales_list`: the day's sales, refunds and voids of one Kasse, real ones by default. */
export function posSalesList(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const f = dayFilter(ctx, input);
  if ('ok' in f) return f;
  const training = input['training'] === true;
  const rows = dayRows(ctx, f.registerId, f.date, training);
  const sales = rows.map((r) => saleView(ctx, r));
  const totalOf = (k: string): number => rows.filter((r) => r.kind === k).reduce((a, r) => a + r.total_minor, 0);
  return ok({
    registerId: f.registerId,
    date: f.date,
    training,
    sales,
    totals: { salesMinor: totalOf('sale'), refundsMinor: totalOf('refund'), voidsMinor: totalOf('void'), netMinor: totalOf('sale') - totalOf('refund') - totalOf('void') },
  });
}

/** `pos_sale_get`: one sale, refund or void with lines, tenders, receipt and the fiscal fields. */
export function posSaleGet(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const row = loadSale(ctx, input['saleId']);
  if (row === undefined) return err('not_found', { saleId: input['saleId'] ?? null });
  const refunds = ctx.store.db
    .prepare("SELECT id FROM pos_sale WHERE workspace_id = ? AND kind = 'refund' AND refund_of_sale_id = ? ORDER BY receipt_no")
    .all(ctx.workspaceId, row.id) as { id: string }[];
  return ok({ sale: saleView(ctx, row), receipt: { text: receiptTextOf(ctx, row.id) }, refundIds: refunds.map((r) => r.id) });
}

/** `pos_day_voids` (ka-ret-void): the day's voids with the sale each cancels, for R02's Z report. */
export function posDayVoids(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const f = dayFilter(ctx, input);
  if ('ok' in f) return f;
  const voids = dayRows(ctx, f.registerId, f.date, false, 'void').map((v) => {
    const sale = loadSale(ctx, v.void_of_sale_id);
    return {
      voidSaleId: v.id,
      voidReceiptLabel: v.receipt_label,
      saleId: v.void_of_sale_id,
      saleReceiptLabel: sale?.receipt_label ?? null,
      totalMinor: v.total_minor,
      cashMinor: -v.cash_kept_minor,
      reason: v.reason,
      at: v.created_at,
      by: v.created_by,
    };
  });
  return ok({ registerId: f.registerId, date: f.date, voids, totalMinor: voids.reduce((a, v) => a + v.totalMinor, 0) });
}

/** `pos_day_receipts` (ka-rcpt-roll): every real receipt of the day, frozen, with the sale record it belongs to. */
export function posDayReceipts(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const f = dayFilter(ctx, input);
  if ('ok' in f) return f;
  const rows = dayRows(ctx, f.registerId, f.date, false);
  return ok({
    registerId: f.registerId,
    date: f.date,
    receipts: rows.map((r) => ({ saleId: r.id, kind: r.kind, receiptLabel: r.receipt_label, entryId: r.entry_id, totalMinor: r.total_minor, text: receiptTextOf(ctx, r.id) })),
  });
}

/** `pos_receipt_reprint` (ka-rcpt-copy): the frozen receipt again, marked KOPIE; the reprint is recorded. */
export function posReceiptReprint(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const key = keyOf(input['idempotencyKey']);
  if (typeof key !== 'string') return key;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'pos_receipt_reprint');
  if (replayed !== undefined) return replayed;
  const row = loadSale(ctx, input['saleId']);
  if (row === undefined) return err('not_found', { saleId: input['saleId'] ?? null });
  const original = ctx.store.db
    .prepare("SELECT id, text FROM pos_receipt WHERE workspace_id = ? AND sale_id = ? AND kind = 'sale' LIMIT 1")
    .get(ctx.workspaceId, row.id) as { id: string; text: string };
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'pos_receipt_reprint', () => {
    const copies = (ctx.store.db.prepare("SELECT COUNT(*) AS n FROM pos_receipt WHERE workspace_id = ? AND copy_of_id = ? AND kind = 'copy'").get(ctx.workspaceId, original.id) as { n: number }).n;
    const text = `*** KOPIE ${copies + 1} ***\n${original.text}\n*** KOPIE ${copies + 1} ***`;
    const receiptId = storeReceipt(ctx, 'copy', { saleId: row.id, copyOfId: original.id }, text);
    return ok({ saleId: row.id, receiptId, copyNo: copies + 1, receipt: { text, print: String(cashSetting<string>(ctx, 'pos.receipt_print')) } });
  });
}

/**
 * `pos_receipt_email` (ka-rcpt-email): the seam to the E04/G06 mail relay (`ctx.emailRelay`). Off by default
 * (`pos.receipt_email`); without a relay it answers `needs_email_transport`. Every attempt is recorded.
 */
export function posReceiptEmail(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  if (cashSetting<string>(ctx, 'pos.receipt_email') !== 'on') return err('setting_off', { setting: 'pos.receipt_email' });
  const key = keyOf(input['idempotencyKey']);
  if (typeof key !== 'string') return key;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'pos_receipt_email');
  if (replayed !== undefined) return replayed;
  // A mail that may have left is never sent a second time by the same key (`sendAttempt.ts`, as an order or an invoice).
  const attemptKey = JSON.stringify([input['saleId'] ?? null, key]);
  const attempt = readSendAttempt(ctx, 'pos_receipt_email', attemptKey);
  if (attempt?.phase === 'settled') return attempt.answer;
  if (attempt?.phase === 'dispatching') return err('send_outcome_unknown', { saleId: input['saleId'] ?? null, email: attempt.to, transmitted: null, reason: 'a prior attempt reached the transport and its outcome is unknown; resolve it by hand' });
  const row = loadSale(ctx, input['saleId']);
  if (row === undefined) return err('not_found', { saleId: input['saleId'] ?? null });
  const log = (recipient: string, outcome: string, reason: string | null): void => {
    ctx.store.db
      .prepare('INSERT INTO pos_receipt_email (id, workspace_id, sale_id, recipient, outcome, reason, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('posmail'), ctx.workspaceId, row.id, recipient, outcome, reason, ctx.clock.now(), ctx.actor);
  };
  const paper: MailedPaper = {
    verb: 'pos_receipt_email',
    paperId: row.id,
    scopedKey: attemptKey,
    memoKey: key,
    record: ({ to }) => {
      log(to, 'sent', null);
      return ok({ saleId: row.id, email: to, transmitted: true });
    },
  };
  // It left under this key and only its records are missing: they land, nothing is mailed.
  if (attempt?.phase === 'transmitted') return landMail(ctx, paper);
  if (row.training === 1) return err('training_not_sent', { saleId: row.id });
  let to: string | null = isStr(input['email']) ? input['email'].trim() : null;
  if (to === null && row.contact_id !== null) {
    // pos_sale is append-only, so a contact merge leaves contact_id on the duplicate (CONTACT_REF_CLASSES,
    // resolve_on_read): the receipt goes to the merge survivor, never to the retired duplicate's address.
    const party = resolveContactRef(ctx, row.contact_id)?.id ?? row.contact_id;
    const c = ctx.store.db.prepare('SELECT email FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, party) as { email: string | null } | undefined;
    to = isStr(c?.email) ? (c?.email as string) : null;
  }
  if (to === null || !/^[^\s@]+@[^\s@][^\s@.]*\.[^\s@]+$/.test(to)) return err('needs_customer_email', { saleId: row.id });
  const recipient = to;
  const text = receiptTextOf(ctx, row.id) ?? '';
  const relay = ctx.emailRelay;
  if (relay === undefined) {
    log(recipient, 'degraded', 'needs_email_transport');
    return err('needs_email_transport', { saleId: row.id, email: recipient, transmitted: false });
  }
  // The paper is made before the attempt is written, and the mail goes outside every transaction: a break afterwards
  // finds the attempt and not a till that forgot what it sent.
  const biz = businessOf(ctx);
  const pdf = renderPdf({
    columns: [{ key: 'l', label: '', type: 'text' }],
    rows: text.split('\n').map((l) => ({ l })),
    meta: { workspaceName: biz.name, reportName: `Quittung ${row.receipt_label}`, filterSummary: '', ranAt: row.date },
    emptyLabel: '',
  });
  const mail = { to: recipient, subject: `Quittung ${row.receipt_label}, ${biz.name}`, body: paperMailBody(ctx, 'de-CH', `Quittung ${row.receipt_label}`), pdfBase64: pdf.toString('base64') };
  const mailed = mailPaper(ctx, paper, { to: recipient }, () => relay.send(mail));
  if (mailed.state === 'open') return err(mailed.error, { saleId: row.id, email: recipient, transmitted: false });
  if (mailed.state === 'mailed') return mailed.answer;
  // Nothing left: recorded, and the same key may try again.
  log(recipient, 'failed', mailed.reason);
  return ok({ saleId: row.id, email: recipient, transmitted: false, reason: mailed.reason });
}

/** `pos_fiscal_sign` (ka-law-fiscal, plugin seam): a foreign signing unit's receipt id and signature, once per sale. */
export function posFiscalSign(outer: WorkspaceContext, input: Record<string, unknown>): Result {
  // D243 R06 ka-multi-right: the in-engine `post` assert is answered by the cash right the boundary checked.
  const ctx = withCashRight(outer, 'cash.enter');
  const gate = posGate(ctx);
  if (gate !== null) return gate;
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  const key = keyOf(input['idempotencyKey']);
  if (typeof key !== 'string') return key;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'pos_fiscal_sign');
  if (replayed !== undefined) return replayed;
  const row = loadSale(ctx, input['saleId']);
  if (row === undefined) return err('not_found', { saleId: input['saleId'] ?? null });
  if (!isStr(input['fiscalReceiptId']) || input['fiscalReceiptId'].length > 200) return err('invalid_input', { field: 'fiscalReceiptId' });
  if (!isStr(input['signature']) || input['signature'].length > 4000) return err('invalid_input', { field: 'signature' });
  const existing = ctx.store.db.prepare('SELECT id FROM pos_fiscal_signature WHERE workspace_id = ? AND sale_id = ?').get(ctx.workspaceId, row.id);
  if (existing !== undefined) return err('already_signed', { saleId: row.id });
  const receiptId = input['fiscalReceiptId'];
  const signature = input['signature'];
  return ctx.store.rememberIdempotent(ctx.workspaceId, key, 'pos_fiscal_sign', () => {
    ctx.store.db
      .prepare('INSERT INTO pos_fiscal_signature (id, workspace_id, sale_id, fiscal_receipt_id, signature, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ctx.ids.next('posfisc'), ctx.workspaceId, row.id, receiptId, signature, ctx.clock.now(), ctx.actor);
    return ok({ saleId: row.id, fiscalReceiptId: receiptId, fiscalSignature: signature });
  });
}

interface PaymentRow {
  id: string;
  direction: string;
  date: string;
  amount_minor: number;
  currency: string;
  bank_account_id: string;
  counterparty_id: string | null;
  reference_value: string | null;
  status: string;
}

/**
 * `pos_payment_receipt` (ka-rcpt-payment, A14 US-A14.24, minimal): a Quittung for an incoming payment received on a
 * Kasse account, frozen at first issue (one per payment; a second call answers the first). Not gated by
 * `pos.enabled`: a cash payment of an invoice happens without the counter sale. Sending it on `payment.recorded`
 * (`payments.receipt_auto_send`) is A14's wiring.
 */
export function posPaymentReceipt(ctx: WorkspaceContext, input: Record<string, unknown>): Result {
  const key = keyOf(input['idempotencyKey']);
  if (typeof key !== 'string') return key;
  const replayed = ctx.store.recallIdempotent<Result>(ctx.workspaceId, key, 'pos_payment_receipt');
  if (replayed !== undefined) return replayed;
  if (!isStr(input['paymentId'])) return err('invalid_input', { field: 'paymentId' });
  const pay = ctx.store.db
    .prepare('SELECT id, direction, date, amount_minor, currency, bank_account_id, counterparty_id, reference_value, status FROM payment WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, input['paymentId']) as PaymentRow | undefined;
  if (pay === undefined) return err('not_found', { paymentId: input['paymentId'] });
  if (pay.direction !== 'incoming') return err('not_an_incoming_payment', { paymentId: pay.id, direction: pay.direction });
  if (!cashLedgerAccountIds(ctx).has(pay.bank_account_id)) return err('not_a_cash_payment', { paymentId: pay.id });
  const existing = ctx.store.db
    .prepare("SELECT id, text FROM pos_receipt WHERE workspace_id = ? AND payment_id = ? AND kind = 'payment'")
    .get(ctx.workspaceId, pay.id) as { id: string; text: string } | undefined;
  if (existing !== undefined) return ok({ paymentId: pay.id, receiptId: existing.id, receipt: { text: existing.text }, issued: false });
  return guardedPos(() =>
    ctx.store.rememberIdempotent(ctx.workspaceId, key, 'pos_payment_receipt', () => {
      const biz = businessOf(ctx);
      // The payment row keeps naming a merged-away payer; the Quittung is written now, so it names the survivor.
      const payer = resolveContactRef(ctx, pay.counterparty_id);
      const docs = (ctx.store.db
        .prepare(
          `SELECT d.number FROM payment_allocation a JOIN document d ON d.workspace_id = a.workspace_id AND d.id = a.target_id
            WHERE a.workspace_id = ? AND a.payment_id = ? AND a.target_kind = 'document' AND ${liveAllocation('a')} ORDER BY d.number`,
        )
        .all(ctx.workspaceId, pay.id) as { number: string | null }[])
        .map((r) => r.number ?? '')
        .filter((n) => n.length > 0);
      const lines = [
        biz.name,
        ...(biz.vatNo !== null && biz.vatNo.length > 0 ? [`MWST-Nr. ${biz.vatNo}`] : []),
        'Quittung',
        `Datum ${pay.date.slice(8, 10)}.${pay.date.slice(5, 7)}.${pay.date.slice(0, 4)}`,
        `Bar erhalten ${pay.currency} ${chf(pay.amount_minor)}`,
        ...(payer !== null && payer.name !== null ? [`Von ${payer.name}`] : []),
        ...(docs.length > 0 ? [`Für ${docs.join(', ')}`] : pay.reference_value !== null ? [`Referenz ${pay.reference_value}`] : []),
        ...(pay.status === 'reversed' ? ['storniert'] : []),
      ];
      const text = lines.join('\n');
      const receiptId = storeReceipt(ctx, 'payment', { paymentId: pay.id }, text);
      if (receiptId.length === 0) throw new PosAbort(err('receipt_not_stored', { paymentId: pay.id }));
      return ok({ paymentId: pay.id, receiptId, receipt: { text }, issued: true });
    }),
  );
}
