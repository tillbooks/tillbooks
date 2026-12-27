/**
 * D243, cluster R (Kasse), R03 the Tagesumsatz and R05 the vouchers: the slice's verbs, spread into `ACTIONS` as ONE
 * line. Writes gate `post` (R06 adds the `cash.*` capabilities), reads `read_books` (`actionCapabilities.ts`).
 */
import type { ActionDef, ActionInput } from './registry.js';
import type { CashActionHelpers } from './cash-actions.js';
import {
  cashCardCheck,
  cashTakingsDayReport,
  cashTakingsFromZReport,
  cashTakingsVatRecon,
  listCashTakings,
  listVoucherSales,
  postCashTakings,
  previewCashTakings,
  sellVoucher,
} from '../core/cash/index.js';
import type { SellVoucherInput, TakingsInput, ZReportInput } from '../core/cash/index.js';
import { TAKINGS_LINES, TAKINGS_TENDERS, Z_REPORT_RATES } from './nested-schemas.js';

const as = <T>(input: ActionInput): T => input as unknown as T;

export function cashTakingsActions(h: CashActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;
  const ARR = { type: 'array' } as const;
  const takingsProps = {
    registerId: STR,
    day: STR,
    dayTo: STR,
    lines: TAKINGS_LINES,
    tenders: TAKINGS_TENDERS,
    fxRate: STR,
    text: STR,
    fileIds: ARR,
    spanReason: STR,
    zReportFileId: STR,
  };
  return [
    ctxAction(
      'post_cash_takings',
      'write:correctable:books',
      "Book the Tagesumsatz (the day's takings) of a Kasse as ONE entry. lines: one per VAT rate, each { taxCode or rate (8.1, 2.6, 3.8, 0), grossMinor, revenueAccountId? (default cash.takings_revenue_account, 3200) }; TILL computes net and tax with the VAT engine (one gross split at the supply day's rate) and credits revenue and 2200. tenders: what paid it, each { tender: cash | card | twint | voucher, amountMinor, voucherNumber? }: cash debits the Kasse, card 1045, TWINT 1046, a value voucher 2030 (accounts created on first use); their sum must equal the gross (tenders_do_not_match). A euro cash tender { currency: EUR, foreignMinor } converts at fxRate, the shop's day rate (cash.foreign_tender=eur). dayTo books several days as one figure: warned, a month (28 days or more) refused takings_span_month unless spanReason (cash.takings_span). fileIds link Belege to the entry; zReportFileId marks a Z report the agent read (an agent never posts that itself: agent_never_posts_takings). A wrong day is corrected with reverse_entry on its entryId. sameDaySeen: the ids preview_cash_takings answered as sameDayTakings; stated, the write is refused takings_same_day_new, booking nothing, when other takings of the day were booked meanwhile.",
      ctxSchema({ ...takingsProps, sameDaySeen: ARR, idempotencyKey: STR }, ['day', 'lines', 'tenders', 'idempotencyKey']),
      (ctx, input) => postCashTakings(ctx, as<TakingsInput>(input)),
    ),
    ctxAction(
      'preview_cash_takings',
      'read',
      'Preview a Tagesumsatz exactly as post_cash_takings would book it, writing nothing: the net and tax per line, the account of every tender (willCreate when it does not exist yet), the journal lines, the takings already standing on this Kasse for the day (sameDayTakings, ids), the warnings, or the refusal post_cash_takings would answer.',
      ctxSchema(takingsProps, ['day', 'lines', 'tenders']),
      (ctx, input) => previewCashTakings(ctx, as<TakingsInput>(input)),
    ),
    ctxAction(
      'list_cash_takings',
      'read',
      'List the booked Tagesumsätze (newest day first), optionally from / to (YYYY-MM-DD) and for one registerId: each with its lines per VAT rate, its tenders, its entryId and entryStatus (posted, or reversed once a reversing entry stands against it). Reads only.',
      ctxSchema({ from: STR, to: STR, registerId: STR }),
      (ctx, input) => listCashTakings(ctx, as<{ from?: string; to?: string; registerId?: string }>(input)),
    ),
    ctxAction(
      'cash_takings_day_report',
      'read',
      'The takings of a day (or day to dayTo) by VAT rate (gross, net, tax) and by tender, from the booked Tagesumsätze whose entry still stands; reversed days are listed apart. Reads only.',
      ctxSchema({ day: STR, dayTo: STR, registerId: STR }, ['day']),
      (ctx, input) => cashTakingsDayReport(ctx, as<{ day: string; dayTo?: string; registerId?: string }>(input)),
    ),
    ctxAction(
      'cash_card_check',
      'read',
      "Compare, per day from to, the card and TWINT takings booked as Tagesumsatz with the provider's sales imported through the turnover import for a source whose clearing account is that tender's account. Answers a finding list (differs, provider_missing, takings_missing), never a match. Refused card_check_off unless cash.card_check is on. Reads only.",
      ctxSchema({ from: STR, to: STR }, ['from', 'to']),
      (ctx, input) => cashCardCheck(ctx, as<{ from: string; to: string }>(input)),
    ),
    ctxAction(
      'cash_takings_vat_recon',
      'read',
      'Before the VAT return: per revenue account, the net turnover booked in the period from to against the net of the Tagesumsätze, with each difference as a finding (an invoice on the same account explains one). Never changes the return. Refused vat_recon_off unless cash.vat_recon is on. Reads only.',
      ctxSchema({ from: STR, to: STR }, ['from', 'to']),
      (ctx, input) => cashTakingsVatRecon(ctx, as<{ from: string; to: string }>(input)),
    ),
    ctxAction(
      'cash_takings_from_z_report',
      'read',
      "Turn the figures an agent read off a photographed Z report (fileId: the stored photo; day; rates [{ rate, grossMinor }]; tenders) into a post_cash_takings payload and its preview, writing nothing. The agent then proposes post_cash_takings for a person to approve; it never posts the takings itself. Refused agent_drafts_takings_off unless cash.agent_drafts_takings is on.",
      ctxSchema({ fileId: STR, day: STR, registerId: STR, rates: Z_REPORT_RATES, tenders: TAKINGS_TENDERS, text: STR }, ['fileId', 'day', 'rates', 'tenders']),
      (ctx, input) => cashTakingsFromZReport(ctx, as<ZReportInput>(input)),
    ),
    // R05, the vouchers.
    ctxAction(
      'sell_voucher',
      'write:correctable:books',
      'Sell a Gutschein at the Kasse (vouchers.enabled must be on). kind value (default vouchers.default_kind): a means of payment, no VAT now, the amount stands as a liability on vouchers.liability_account (2030) until it is redeemed as the voucher tender of a Tagesumsatz. kind service: a voucher for a named service, taxed now (MWSTG Art. 40 Abs. 1 Bst. c) at taxCode (default UST81) on the revenue account. tender cash, card or twint says what paid it. number is the voucher number (the register with remaining value is not kept). A wrong sale is corrected with reverse_entry.',
      ctxSchema({ registerId: STR, day: STR, number: STR, amountMinor: INT, kind: STR, tender: STR, taxCode: STR, revenueAccountId: STR, text: STR, idempotencyKey: STR }, ['day', 'number', 'amountMinor', 'tender', 'idempotencyKey']),
      (ctx, input) => sellVoucher(ctx, as<SellVoucherInput>(input)),
    ),
    ctxAction(
      'list_voucher_sales',
      'read',
      'List the sold Gutscheine, newest first, optionally one number: kind, amount, tender, tax and the entry. Reads only.',
      ctxSchema({ number: STR }),
      (ctx, input) => listVoucherSales(ctx, as<{ number?: string }>(input)),
    ),
  ];
}
