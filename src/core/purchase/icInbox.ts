/**
 * A46 K3 (US-A46.94, .97), the booking side of an invoice a partner company of the group handed over: what the sender
 * fixed, how its VAT becomes this company's input codes, and that one invoice stays one bill whichever way it arrived.
 * Taking and rejecting an item are `icTake.ts`; the hand-over itself is `src/core/intercompany/outbox.ts`.
 *
 * Everything here reads the seat's own rows and its own inbox. A company nobody sent an item to pays for one look-up.
 */
import type { WorkspaceContext } from '../context.js';
import { holdersForSeat, isReceiptBookingKind, receiptHolders } from '../files/receiptGuard.js';
import type { ReceiptHolder } from '../files/receiptGuard.js';
import { assertOpenForLines } from '../ledger/vatTouch.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { partnerContactsEver } from '../intercompany/groupFacts.js';
import { icItemOfCapture, icItemOfLinkedBill, icLinkOf } from '../intercompany/inboxLink.js';
import { icInvoicesFrom, icOutboxSend, icReceivedItem, icReceivedPaperHash } from '../intercompany/outbox.js';
import type { IcPayload, IcReceived } from '../intercompany/outbox.js';
import { icVatMapLookup } from '../intercompany/vatMap.js';
import { mergeIdentityRows, resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { normalizeText } from '../text/normalize.js';
import { effectiveRateBp } from '../vat/applyVat.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { payableAccountId } from './billCorrections.js';
import { readVendorBillRow } from './reads.js';
import { storedLines } from './vendorBillLines.js';

/** The item a draft of this seat stands for, with its document. */
export function icItemOfDraft(ctx: WorkspaceContext, captureId: string): IcReceived | undefined {
  const itemId = icItemOfCapture(ctx, captureId);
  return itemId === undefined ? undefined : icReceivedItem(ctx, itemId);
}

/** The item a bill stands for by its link, or undefined. */
function icItemOfBill(ctx: WorkspaceContext, billId: string): IcReceived | undefined {
  const itemId = icItemOfLinkedBill(ctx, billId);
  return itemId === undefined ? undefined : icReceivedItem(ctx, itemId);
}

/** The seat's own contact for a partner, the one linked last, or null when it never linked one. */
export function icContactOf(ctx: WorkspaceContext, partner: string): string | null {
  return partnerContactsEver(ctx).get(partner)?.[0] ?? null;
}

/** An own VAT code with the rate it prices at on a day, or undefined when the book has no such code. */
function ownCode(ctx: WorkspaceContext, code: string, day: string): { kind: string; rateBp: number } | undefined {
  const row = ctx.store.db.prepare('SELECT kind, rate_bp FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, code) as { kind: string; rate_bp: number } | undefined;
  return row === undefined ? undefined : { kind: row.kind, rateBp: effectiveRateBp(row.kind, row.rate_bp, day) };
}

/** The VAT a bill may claim at one rate: what the sender invoiced per code, each claimed in full or not at all. */
function claimable(p: IcPayload, rateBp: number | undefined): Set<number> {
  let sums = new Set([0]);
  for (const row of p.vat) if (row.taxMinor !== 0 && row.rateBp === rateBp) sums = new Set([...sums, ...[...sums].map((s) => s + row.taxMinor)]);
  return sums;
}

/** How a wrong invoice goes back: before it is told «booked» by sending it back, after it by the partner's credit note (US-A46.98). */
export function icWayBack(item: IcReceived): { wayOut?: string; hint?: string } {
  return item.state === 'booked' ? { hint: 'the partner reads this invoice as booked: ask it for a credit note' } : { wayOut: 'ic_document_reject' };
}

/** Another open invoice of the same partner that carries this bill's number, or undefined. */
export function icItemNumbered(ctx: WorkspaceContext, item: IcReceived, vendorReference: string | null): IcReceived | undefined {
  const number = normalNumber(vendorReference);
  if (number === '' || number === normalNumber(item.documentNumber)) return undefined;
  return icInvoicesFrom(ctx, item.from).find((i) => i.id !== item.id && i.state !== 'rejected' && i.state !== 'cancelled' && normalNumber(i.documentNumber) === number);
}

/**
 * Which own codes fit a partner's invoice: input codes and none; Bezugsteuer only where the partner charged no VAT. An
 * import code never: its whole amount is tax of the customs assessment, which is a bill of its own.
 */
function codeMisfit(p: IcPayload, kind: string | undefined): Err | null {
  if (kind === 'import') return err('invalid_input', { field: 'taxCode', reason: 'import_by_assessment', hint: 'import tax is booked from the customs assessment as its own bill; this invoice takes none or your Bezugsteuer code' });
  if (kind === 'reverse_charge' && p.taxMinor !== 0) return err('invalid_input', { field: 'taxCode', reason: 'partner_charged_vat', hint: 'this invoice shows VAT: name an input code' });
  return null;
}

/**
 * US-A46.94: supplier, amount, currency, dates and the VAT amount per rate are the sender's (MWSTG Art. 28: the input tax
 * is what was invoiced); account, cost centre, project and the input code are the receiver's. Judged on the bill as it is
 * stored, whatever way a figure came in. The way out is to send the item back. Lines that share one rate may differ from
 * the invoiced tax by the rounding of their number, half a Rappen each. On an invoice without VAT the receiver's own
 * Bezugsteuer is none of the sender's figures. What is owed is the gross, there the net: no posting changes either.
 */
export function icFixedRefusal(ctx: WorkspaceContext, item: IcReceived, billId: string): Err | null {
  const p = item.payload;
  const bill = readVendorBillRow(ctx, billId);
  if (bill === undefined) return err('not_found', { vendorBillId: billId });
  const differs = (field: string, expected: unknown, given: unknown): Err =>
    err('fixed_by_sender', { field, itemId: item.id, documentNumber: item.documentNumber, expected, given, ...icWayBack(item) });
  const contacts = partnerContactsEver(ctx).get(item.from) ?? [];
  if (contacts.length > 0 && !contacts.includes(resolveContactRef(ctx, bill.contact_id)?.id ?? bill.contact_id)) return differs('vendorId', contacts[0], bill.contact_id);
  if (bill.currency !== p.currency) return differs('currency', p.currency, bill.currency);
  const supplyDate = bill.supply_date ?? bill.bill_date;
  const lines = storedLines(ctx, bill.id);
  const taxes = lines.length > 0 ? lines.map((l) => ({ code: ownCode(ctx, l.tax_code, supplyDate), taxMinor: l.tax_minor })) : [{ code: bill.tax_code === null ? undefined : ownCode(ctx, bill.tax_code, supplyDate), taxMinor: bill.tax_amount_minor }];
  for (const t of taxes) {
    const misfit = codeMisfit(p, t.code?.kind);
    if (misfit !== null) return misfit;
  }
  const owed = p.taxMinor === 0 ? bill.net_minor : bill.gross_minor;
  if (owed !== p.totalMinor) {
    const inside = p.taxMinor === 0 && bill.gross_minor === p.totalMinor && taxes.some((t) => t.code?.kind === 'reverse_charge');
    const refused = differs('amount', p.totalMinor, owed);
    return inside ? ({ ...refused, hint: 'Bezugsteuer comes on top of the invoice: pass amountIsGross:false' } as Err) : refused;
  }
  // The bill date is also the day it is booked on: once the own books take this bill no more on the sender's day (locked,
  // or its VAT return is filed or ready), a later one stands. The accounts and codes are those of this bill, as posting asks.
  const booked = (account: string, code: string | null): { account: string; taxCode: string | null } => ({ account, taxCode: code === 'none' ? null : code });
  const legs = lines.length > 0 ? lines.map((l) => booked(l.account_id, l.tax_code)) : [booked(bill.expense_account_id, bill.tax_code)];
  const lateIn = bill.bill_date > p.issueDate && !assertOpenForLines(ctx, p.issueDate, [...legs, booked(payableAccountId(ctx) ?? '', null)]).ok;
  if (bill.bill_date !== p.issueDate && !lateIn) return differs('billDate', p.issueDate, bill.bill_date);
  if (supplyDate !== icSupplyDate(p)) return differs('supplyDate', icSupplyDate(p), supplyDate);
  const byRate = new Map<number | undefined, { taxMinor: number; lines: number }>();
  for (const t of taxes) {
    if (t.taxMinor === 0 || t.code?.kind === 'reverse_charge') continue;
    const sum = byRate.get(t.code?.rateBp) ?? { taxMinor: 0, lines: 0 };
    byRate.set(t.code?.rateBp, { taxMinor: sum.taxMinor + t.taxMinor, lines: sum.lines + 1 });
  }
  for (const [rateBp, { taxMinor, lines: count }] of byRate) {
    const rounding = count > 1 ? Math.ceil(count / 2) : 0;
    if (![...claimable(p, rateBp)].some((s) => s !== 0 && Math.abs(s - taxMinor) <= rounding)) return differs('vat', p.vat, taxMinor);
  }
  return null;
}

/** The same for a bill that was booked from an item, at its edit and its posting; an ordinary bill is not asked. */
export function icFixedRefusalOfBill(ctx: WorkspaceContext, billId: string): Err | null {
  const item = icItemOfBill(ctx, billId);
  return item === undefined ? null : icFixedRefusal(ctx, item, billId);
}

/**
 * The partner reads «booked» once the bill of its item stands with its figures, at whichever step that became true. A seat
 * that may not book leaves the word to the next one who may. Answers the refusal of the hand-over, else null.
 */
export function icTellBooked(ctx: WorkspaceContext, billId: string): Err | null {
  const item = icItemOfBill(ctx, billId);
  if (item === undefined || item.state !== 'taken' || !ctx.capabilities.assert('post').ok) return null;
  if (readVendorBillRow(ctx, billId)?.status === 'void' || icFixedRefusal(ctx, item, billId) !== null) return null;
  const told = icOutboxSend(ctx, { kind: 'receipt_booked', itemId: item.id });
  return told.ok ? null : (told as Err);
}

/** Is every VAT rate of the document a rate in force on this day? */
const ratesHoldOn = (p: IcPayload, day: string): boolean => p.vat.every((r) => r.taxMinor === 0 || r.rateBp === null || effectiveRateBp('output', r.rateBp, day) === r.rateBp);

/**
 * The supply day of the bill: the document's own, or, where the sender dated its lines and the rates belong to those days,
 * the first line day on which every rate was in force. None does (7.7 and 8.1 on one paper): the document's own.
 */
export function icSupplyDate(p: IcPayload): string {
  const own = p.supplyDate ?? p.issueDate;
  if (ratesHoldOn(p, own)) return own;
  return p.lines.flatMap((l) => (typeof l.supplyDate === 'string' ? [l.supplyDate] : [])).find((day) => ratesHoldOn(p, day)) ?? own;
}

/**
 * This company's input code for a code of the partner: its own map first (US-A46.91), else its code that prices at the
 * same rate on the supply day (a code kept at 2.6 takes 2.5 in 2023), one kept at that very rate first, material (form
 * line 400) before investments. A proposal on a draft, which a person changes. Undefined: a person names it.
 */
export function icInputCode(ctx: WorkspaceContext, partner: string, code: string | null, rateBp: number | null, day: string): string | undefined {
  if (code === null || rateBp === null) return undefined;
  const mapped = icVatMapLookup(ctx, partner, code, rateBp)?.receiverCode;
  if (typeof mapped === 'string') return mapped;
  const own = ctx.store.db
    .prepare("SELECT code, rate_bp FROM tax_code WHERE workspace_id = ? AND kind = 'input' AND active = 1 ORDER BY (rate_bp = ?) DESC, rate_bp DESC, esa_form_line, code")
    .all(ctx.workspaceId, rateBp) as { code: string; rate_bp: number }[];
  return own.find((c) => effectiveRateBp('input', c.rate_bp, day) === rateBp)?.code;
}

/** The tax inside a gross figure, half away from zero, as a bill line prices it. */
const taxInside = (grossMinor: number, rateBp: number): number => Math.sign(grossMinor) * Math.round((Math.abs(grossMinor) * rateBp) / (10000 + rateBp));

/**
 * A VAT row of the sender as gross figures whose inner tax is its tax to the Rappen: the row whole, or, where the sender
 * rounded line by line and the sum differs from the row's own rounding, its lines. Neither fits: the row whole, and the
 * commit refuses rather than book another tax than was invoiced.
 */
function grossOfRow(p: IcPayload, row: IcPayload['vat'][number]): { grossMinor: number; text?: string }[] {
  const whole = [{ grossMinor: row.netMinor + row.taxMinor }];
  const rateBp = row.rateBp ?? 0;
  if (taxInside(row.netMinor + row.taxMinor, rateBp) === row.taxMinor) return whole;
  const lines = p.lines
    .filter((l) => l.taxCode === row.code && l.rateBp === row.rateBp && l.lineTotalMinor !== 0)
    .map((l) => ({ netMinor: l.lineTotalMinor, taxMinor: Math.sign(l.lineTotalMinor) * Math.round((Math.abs(l.lineTotalMinor) * rateBp) / 10000), text: l.description }));
  const fits = lines.reduce((n, l) => n + l.netMinor, 0) === row.netMinor && lines.reduce((n, l) => n + l.taxMinor, 0) === row.taxMinor;
  return fits ? lines.map((l) => ({ grossMinor: l.netMinor + l.taxMinor, text: l.text })) : whole;
}

export interface IcBillPart {
  readonly text?: string;
  readonly grossMinor: number;
  readonly taxCode: string;
  /** The own Bezugsteuer comes on top of what the partner is owed: the figure is the net. */
  readonly net?: true;
}

/**
 * The bill's parts, by VAT row of the sender, each at its gross (`grossOfRow`; `icFixedRefusal` holds the result to it).
 * Not registered for VAT on the supply day: one part at the gross with no code, unless a person `named` one.
 */
export function icBillParts(ctx: WorkspaceContext, item: IcReceived, chosen: string | null | undefined, named: boolean): IcBillPart[] | Err {
  const p = item.payload;
  const misfit = typeof chosen === 'string' ? codeMisfit(p, ownCode(ctx, chosen, icSupplyDate(p))?.kind) : null;
  if (misfit !== null) return misfit;
  if (!vatRegisteredOn(ctx, icSupplyDate(p)) && (!named || (chosen ?? 'none') === 'none')) return [{ grossMinor: p.totalMinor, taxCode: 'none' }];
  const taxed = p.vat.filter((r) => r.taxMinor !== 0);
  if (typeof chosen === 'string' && taxed.length > 1) {
    return err('invalid_input', { field: 'target.taxCode', reason: 'several_rates', hint: 'this invoice carries several VAT rates: map each code of the partner (ic_vat_map_set) instead of naming one' });
  }
  // One bill has one supply day, so rows at the rates of two periods (7.7 and 8.1) cannot both be priced on it.
  if (!ratesHoldOn(p, icSupplyDate(p))) {
    return err('invalid_state', { itemId: item.id, reason: 'rates_of_two_periods', vat: p.vat, supplyDate: icSupplyDate(p), wayOut: 'create_vendor_bill', hint: 'one bill has one supply day: enter one bill per period by hand, each with its own supply date' });
  }
  const parts: IcBillPart[] = [];
  const free = p.vat.filter((r) => r.taxMinor === 0).reduce((n, r) => n + r.netMinor, 0);
  for (const row of taxed) {
    const taxCode = chosen ?? icInputCode(ctx, item.from, row.code, row.rateBp, icSupplyDate(p));
    if (taxCode === undefined || taxCode === 'none') {
      return err('needs_input_tax_code', { field: 'target.taxCode', itemId: item.id, senderCode: row.code, senderRateBp: row.rateBp, taxMinor: row.taxMinor, hint: 'name your input VAT code, or map the partner\'s code once with ic_vat_map_set' });
    }
    parts.push(...grossOfRow(p, row).map((g) => ({ ...g, taxCode })));
  }
  if (free !== 0) {
    const taxCode = taxed.length === 0 ? (chosen ?? 'none') : 'none';
    const kind = ownCode(ctx, taxCode, icSupplyDate(p))?.kind;
    parts.push({ grossMinor: free, taxCode, ...(kind === 'reverse_charge' ? { net: true as const } : {}) });
  }
  return parts;
}

// --- One intercompany invoice, one bill -------------------------------------------------------------------------------

/** «RE-0042» and «re 42» are one number here: spaces, dashes and leading zeros say nothing, nor does the case. */
const normalNumber = (v: string | null): string => normalizeText(v ?? '', 'NFKC').replace(/[\s\p{Pd}]/gu, '').replace(/^0+/, '').toUpperCase();

export interface IcBillProbe {
  readonly vendorId: string;
  readonly vendorReference: string | null | undefined;
  readonly currency: string;
  readonly grossMinor: number;
  readonly netMinor: number;
  /** The bill being edited, or the draft being booked: neither is a second one of itself. */
  readonly exceptBillId?: string;
  readonly ownCaptureId?: string;
}

/** The partners whose invoices this supplier's bills may be. */
function partnersOf(ctx: WorkspaceContext, vendorId: string): string[] {
  const contacts = partnerContactsEver(ctx);
  if (contacts.size === 0) return [];
  const living = resolveContactRef(ctx, vendorId)?.id ?? vendorId;
  return [...contacts].filter(([, ids]) => ids.includes(living)).map(([partner]) => partner);
}

/**
 * The live records of this book that hold the paper of an item, by the one read every receipt is judged with; without the
 * bill in question and the bank line that pays it. Neither the draft nor the link is asked: both forget (25.12.2026).
 */
export function icPaperOn(ctx: WorkspaceContext, item: IcReceived, billId?: string): ReceiptHolder[] {
  const sha256 = icReceivedPaperHash(ctx, item.id);
  if (sha256 === null) return [];
  return receiptHolders(ctx, sha256, { target: { kind: 'vendor_bill', id: billId ?? null } }).filter((h) => isReceiptBookingKind(h.entityKind));
}

/** The same as an answer shows it, or nothing. */
export function icFiledOn(ctx: WorkspaceContext, holders: readonly ReceiptHolder[]): { filedOn?: { entityKind: string; entityId: string | null }[] } {
  const seen = new Map(holdersForSeat(ctx, holders).map((h) => [`${h.entityKind}:${h.entityId}`, { entityKind: h.entityKind, entityId: h.entityId }]));
  return seen.size === 0 ? {} : { filedOn: [...seen.values()] };
}

/**
 * What may already be an item: what is linked to it, and every live bill under a contact of the partner with its number and
 * sum that is linked to no other item. A question to the person at every door, nothing more: what the partner reads and
 * whether an item can go back hang on the link alone.
 */
export function icClaimsOf(ctx: WorkspaceContext, item: IcReceived, probe: { exceptBillId?: string; ownCaptureId?: string }): { captureId?: string; vendorBillIds: string[]; filedOn: ReceiptHolder[] } {
  const bills = new Set<string>();
  const link = icLinkOf(ctx, item.id);
  const own = probe.ownCaptureId !== undefined && link?.captureId === probe.ownCaptureId && link.draft !== null;
  if (link !== undefined && !own && link.billId !== null) bills.add(link.billId);
  const holders = own ? [] : icPaperOn(ctx, item);
  const isProbe = (h: ReceiptHolder): boolean => h.entityKind === 'vendor_bill' && h.entityId === probe.exceptBillId;
  for (const h of holders) if (h.entityKind === 'vendor_bill' && h.entityId !== null) bills.add(h.entityId);
  // An open draft is another booking to come, except of the bill that carries its very paper.
  const captureId = !own && link?.draft === 'needs_review' && !holders.some(isProbe) ? (link.captureId ?? undefined) : undefined;
  const identity = [...new Set((partnerContactsEver(ctx).get(item.from) ?? []).flatMap((id) => mergeIdentityRows(ctx, id)))];
  const wanted = normalNumber(item.documentNumber);
  if (identity.length > 0 && wanted !== '') {
    const total = item.payload.totalMinor;
    const rows = ctx.store.db
      .prepare(`SELECT id, vendor_reference FROM vendor_bill WHERE workspace_id = ? AND contact_id IN (${identity.map(() => '?').join(', ')}) AND currency = ? AND (gross_minor = ? OR (? = 0 AND net_minor = ?))`)
      .all(ctx.workspaceId, ...identity, item.payload.currency, total, item.payload.taxMinor, total) as { id: string; vendor_reference: string | null }[];
    for (const r of rows) if (normalNumber(r.vendor_reference) === wanted && (icItemOfLinkedBill(ctx, r.id) ?? item.id) === item.id) bills.add(r.id);
  }
  if (probe.exceptBillId !== undefined) bills.delete(probe.exceptBillId);
  const live = [...bills].filter((id) => (ctx.store.db.prepare("SELECT 1 AS n FROM vendor_bill WHERE workspace_id = ? AND id = ? AND status <> 'void'").get(ctx.workspaceId, id) as { n: number } | undefined) !== undefined);
  return { ...(captureId === undefined ? {} : { captureId }), vendorBillIds: live, filedOn: own ? [] : icPaperOn(ctx, item, probe.exceptBillId) };
}

/** What a proposal to send an item back was made on: its draft or bill here, the bills that look like it, where its paper is. */
export function icStandingOf(ctx: WorkspaceContext, itemId: string): unknown {
  const item = icReceivedItem(ctx, itemId);
  return item === undefined ? null : { state: item.state, link: icLinkOf(ctx, itemId) ?? null, like: icClaimsOf(ctx, item, {}).vendorBillIds, ...icFiledOn(ctx, icPaperOn(ctx, item)) };
}

/** The ways on from «this invoice is already there», as far as each is open now. */
function duplicateHint(claims: ReturnType<typeof icClaimsOf>): string {
  const first =
    claims.filedOn.length > 0
      ? 'its paper is filed on another record (filedOn): look there first, or it is booked twice. '
      : claims.captureId !== undefined
        ? 'commit its draft (icDraft), or, where that is refused, name a bill for it with ic_document_take (vendorBillId). '
        : '';
  return `this invoice of a partner company is already there: ${first}Is it a different one, pass confirmDuplicate:true, or, where that is no field, leave the number out and add it with update_vendor_bill_reference`;
}

export interface IcDuplicateVerdict {
  /** The item this bill is for, told beside the result. */
  readonly answer: { icItem?: { itemId: string; documentNumber: string | null; state: string }; possibleDuplicateOf?: string[]; icDraft?: string; filedOn?: { entityKind: string; entityId: string | null }[] };
  readonly refused?: Err;
  /** The person said it is another invoice: written to the change log with the bill. */
  readonly overridden: readonly string[];
}

const NOTHING: IcDuplicateVerdict = { answer: {}, overridden: [] };

/** US-A46.97, read inside the write's transaction: a second bill for an item of the inbox is refused, named or let through. */
export function icDuplicateVerdict(ctx: WorkspaceContext, probe: IcBillProbe, confirmed: boolean): IcDuplicateVerdict {
  const partners = partnersOf(ctx, probe.vendorId);
  const own = probe.ownCaptureId === undefined ? undefined : icItemOfDraft(ctx, probe.ownCaptureId);
  if (own === undefined && partners.length === 0) return NOTHING;
  const mode = getSetting<string>(ctx, 'group.ic_duplicate_check');
  if (mode === 'off') return NOTHING;
  const number = normalNumber(probe.vendorReference ?? null);
  const items = own !== undefined ? [own] : number === '' ? [] : partners.flatMap((x) => icInvoicesFrom(ctx, x)).filter((i) => normalNumber(i.documentNumber) === number && i.payload.currency === probe.currency && (i.payload.totalMinor === probe.grossMinor || (i.payload.taxMinor === 0 && i.payload.totalMinor === probe.netMinor)));
  let told: IcDuplicateVerdict = NOTHING;
  const overridden: string[] = [];
  const asked: Err[] = [];
  for (const item of items) {
    const named = { itemId: item.id, documentNumber: item.documentNumber, state: item.state };
    const claims = icClaimsOf(ctx, item, probe);
    const claimed = claims.captureId !== undefined || claims.vendorBillIds.length > 0 || claims.filedOn.length > 0;
    const filed = icFiledOn(ctx, claims.filedOn);
    const open = item.state !== 'rejected' && item.state !== 'cancelled';
    const answer = {
      icItem: named,
      ...(claims.vendorBillIds.length > 0 ? { possibleDuplicateOf: claims.vendorBillIds } : {}),
      ...(claims.captureId === undefined ? {} : { icDraft: claims.captureId }),
      ...filed,
    };
    if (open && claimed && mode === 'refuse') {
      if (!confirmed) {
        asked.push(
          err('possible_duplicate', {
            vendorReference: probe.vendorReference ?? null,
            icItem: named,
            duplicateOf: claims.vendorBillIds,
            ...(claims.captureId === undefined ? {} : { icDraft: claims.captureId }),
            ...filed,
            hint: duplicateHint(claims),
          }),
        );
        continue;
      }
      overridden.push(item.id);
    }
    if (told === NOTHING || claimed) told = { answer, overridden };
  }
  // One confirmation answers one refusal, so further invoices it could be stand in the same one.
  const [refused, ...further] = asked as (Err & Record<string, unknown>)[];
  if (refused !== undefined) {
    const others = further.map((r) => ({ icItem: r.icItem, duplicateOf: r.duplicateOf, ...(r.icDraft === undefined ? {} : { icDraft: r.icDraft }), ...(r.filedOn === undefined ? {} : { filedOn: r.filedOn }) }));
    return { answer: {}, overridden: [], refused: others.length === 0 ? refused : ({ ...refused, alsoIcItems: others } as Err) };
  }
  return { ...told, overridden };
}

/** The confirmed second bill in the change log, beside the item it is not. */
export function recordIcOverride(ctx: WorkspaceContext, billId: string, verdict: IcDuplicateVerdict): void {
  if (verdict.overridden.length === 0) return;
  ctx.audit.record({ entityKind: 'vendor_bill', entityId: billId, action: 'ic_duplicate_override', actor: ctx.actor, at: ctx.clock.now() });
}
