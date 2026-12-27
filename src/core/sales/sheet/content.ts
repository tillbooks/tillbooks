/**
 * What a document's sheet says, as it is frozen in a version 2 snapshot, and the one step from it to the model the layout
 * draws. Pure. A draft goes through the same step with its live rows, so a draft's sheet and the issued one differ in
 * nothing but the number, the date, the watermark and the payment part.
 */
import type { DocumentPart } from '../documentParts.js';
import type { DrawnImage, ImageProblem } from './image.js';
import { lineOnPaper, type PaperDiscount, type ShowDiscount } from '../discountOnPaper.js';
import type { PaymentPartData, SheetKind, SheetLocale, SheetModel, SheetRow, SheetVat } from './model.js';
import { sheetWords } from './words.js';
import type { SheetWords } from './words.js';

export type SheetVatKind = SheetVat['kind'];

/**
 * A visible part of the document, as it stood at issue. `afterLineId` names a line of the same snapshot. `zone` is the
 * part's `place`: a masked copy (`landscape/maskShape.ts`) reads a JSON key `place` as a town and would rewrite it.
 */
export type SheetPart = Pick<DocumentPart, 'id' | 'kind' | 'afterLineId' | 'body' | 'label' | 'sourceKind' | 'sourceRef' | 'bound'> & { zone: DocumentPart['place'] };

/** The `sheet` block of a version 2 snapshot: everything the paper says beyond the head, the lines and the parties. */
export interface SheetContent {
  locale: SheetLocale;
  title: string | null;
  reference: string | null;
  intro: string | null;
  outro: string | null;
  /** The country lines of an address abroad, in the sheet's language; null for Switzerland. */
  recipientCountry: string | null;
  senderCountry: string | null;
  /** `billing.source_head`: whether the heads of the sources print. */
  sourceHeads: boolean;
  /**
   * The billing information (Swico S1) of the payment part: in the code alone, printed beside it as well
   * (`invoices.print_billing_info`), or left out because it does not fit the 140 characters it shares with the message.
   */
  billingInfo: 'code' | 'printed' | 'left_out';
  parts: SheetPart[];
  /** US-A10.34: the day the title or the reference was changed after the issue. Laid over a copy to draw it, never frozen. */
  amendedOn?: string | null;
  /** D04.3a: `documents.show_discount` as it stood at issue. Only on a document with a line that has a discount. */
  showDiscount?: ShowDiscount;
}

export interface SheetLineFacts {
  id: string;
  position: number;
  description: string | null;
  itemNumber: string | null;
  quantityMilli: number;
  unit: string | null;
  unitPriceMinor: number;
  priceOpen: boolean;
  lineTotalMinor: number;
  taxCode: string | null;
  rateBp: number | null;
  taxMinor: number | null;
  vatKind: SheetVatKind;
  supplyDate: string | null;
  supplyPeriodEnd: string | null;
  optional: boolean;
  /** D04.3a: only on a line that has one. */
  discount?: PaperDiscount;
}

/** The logo of a template as it was read: the image to draw, or why it cannot be. */
export interface SheetLogo {
  fileId: string;
  image: DrawnImage | { problem: ImageProblem };
}

export interface SheetSource {
  /** Why the issue of this draft would be refused (a credit note on an invoice taken over): its VAT is not shown then. */
  issueRefusal?: Record<string, unknown> | null;
  kind: SheetKind;
  draft: boolean;
  /** The status of the document now, never part of what was frozen. */
  cancelled: boolean;
  number: string | null;
  issueDate: string;
  dueDate: string | null;
  validUntil: string | null;
  supplyDate: string | null;
  currency: string;
  subtotalMinor: number;
  taxMinor: number;
  totalMinor: number;
  /** Base and tax per rate and reason, as booked or as the issue would book them (`../vatRows.ts`). */
  vat: readonly SheetVat[];
  /** A Gutschrift: the number of the invoice it credits. */
  creditedNumber: string | null;
  lines: readonly SheetLineFacts[];
  content: SheetContent;
  creditor: {
    name: string | null;
    address: { street: string | null; buildingNo: string | null; zip: string; town: string; country: string } | null;
    uid: string | null;
    mwstNo: string | null;
    contactEmail: string | null;
    contactPhone: string | null;
    website: string | null;
  };
  debtor: { name: string; street: string | null; buildingNo: string | null; postalCode: string; town: string; country: string } | null;
  footerLines: readonly string[];
  /** The columns of the G05 template; `sku` prints the item number below the name. */
  columns: readonly string[];
  logo?: SheetLogo | null;
}

export const sheetDate = (iso: string): string => {
  const [y, m, d] = iso.slice(0, 10).split('-');
  return `${d}.${m}.${y}`;
};

const joined = (...parts: (string | null)[]): string => parts.filter((p): p is string => p !== null && p.trim() !== '').join(' ');

/** The table and the texts above and below it, in document order (`documentParts.ts`): a part whose line is gone stands first. */
function rowsOf(s: SheetSource): { rows: SheetRow[]; head: { id: string; body: string }[]; foot: { id: string; body: string }[] } {
  const known = new Set(s.lines.map((l) => l.id));
  const visible = s.content.parts.filter((p) => !(p.kind === 'group' && p.sourceKind !== null && !s.content.sourceHeads));
  const row = (p: SheetPart): SheetRow[] => {
    if (p.kind === 'page_break') return [{ kind: 'page_break', id: p.id }];
    if (p.kind === 'subtotal') return [{ kind: 'subtotal', id: p.id, label: p.label }];
    if (p.kind === 'group') return [{ kind: 'group', id: p.id, label: p.label ?? '', reference: p.sourceRef }];
    return (p.body ?? '').trim() === '' ? [] : [{ kind: 'text', id: p.id, body: p.body! }];
  };
  const below = (at: string | null): SheetRow[] =>
    visible.filter((p) => p.zone === 'lines' && (p.afterLineId !== null && known.has(p.afterLineId) ? p.afterLineId : null) === at).flatMap(row);
  const rows: SheetRow[] = below(null);
  const base = s.supplyDate ?? s.issueDate;
  for (const l of s.lines) {
    const from = l.supplyDate ?? base;
    const to = l.supplyPeriodEnd !== null && l.supplyPeriodEnd !== from ? l.supplyPeriodEnd : null;
    const p = lineOnPaper(s.content.showDiscount ?? 'column', { quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, netMinor: l.lineTotalMinor }, l.priceOpen ? undefined : l.discount);
    rows.push({
      kind: 'line',
      id: l.id,
      position: l.position,
      description: l.description ?? '',
      itemNumber: s.columns.includes('sku') ? l.itemNumber : null,
      quantityMilli: l.quantityMilli,
      unit: l.unit,
      unitPriceMinor: p.unitPriceMinor,
      ...(p.about ? { priceAbout: true as const } : {}),
      priceOpen: l.priceOpen,
      amountMinor: l.lineTotalMinor,
      ...(p.column !== null ? { discount: { as: 'column' as const, ...p.column } } : p.row !== null ? { discount: { as: 'row' as const, ...p.row } } : {}),
      rateBp: l.vatKind === 'none' ? null : l.vatKind === 'output' ? l.rateBp : 0,
      supply: from !== base || to !== null ? (to === null ? sheetDate(from) : `${sheetDate(from)} – ${sheetDate(to)}`) : null,
      optional: l.optional,
    });
    rows.push(...below(l.id));
  }
  const texts = (place: 'head' | 'foot'): { id: string; body: string }[] =>
    visible.filter((p) => p.zone === place && p.kind === 'text' && (p.body ?? '').trim() !== '').map((p) => ({ id: p.id, body: p.body! }));
  return { rows, head: texts('head'), foot: texts('foot') };
}

/** Why an invoice has no payment part: the refusal's code, and its `detail` (`code: field: reason`). */
export interface NoPayment {
  code: string;
  detail?: string;
}

/**
 * The refusal in words. A field that is there but cannot stand in the code (a letter outside the permitted set, too many
 * letters) says so: the address is «incomplete» only where something is missing.
 */
function noPaymentWords(n: NoPayment, w: SheetWords): string {
  const reason = (n.detail ?? '').split(': ').at(-1)!;
  return w.noPaymentReason[reason] ?? w.noPaymentReason[n.code] ?? w.noPaymentReason.other!;
}

/** The model the layout draws. `payment` and `noPayment` belong to an invoice; every other document has neither. */
export function sheetModel(s: SheetSource, payment: PaymentPartData | null, noPayment: NoPayment | null): SheetModel {
  const w = sheetWords(s.content.locale);
  const a = s.creditor.address;
  const mwst = s.creditor.mwstNo;
  const number = mwst === null ? s.creditor.uid : s.content.locale === 'fr-CH' || s.content.locale === 'it-CH' ? mwst.replace(/MWST$/, w.vat) : mwst;
  const { rows, head, foot } = rowsOf(s);
  const facts: SheetModel['facts'] = [
    { label: `${w.kind[s.kind]}`, value: s.number ?? w.draft },
    ...(s.creditedNumber !== null ? [{ label: w.toInvoice, value: s.creditedNumber }] : []),
    { label: w.date, value: sheetDate(s.issueDate) },
    ...(s.content.amendedOn != null ? [{ label: w.amended, value: sheetDate(s.content.amendedOn) }] : []),
    ...(s.supplyDate !== null && s.supplyDate !== s.issueDate ? [{ label: w.supply, value: sheetDate(s.supplyDate) }] : []),
    ...(s.dueDate !== null && s.dueDate !== '' ? [{ label: w.due, value: sheetDate(s.dueDate) }] : []),
    ...(s.validUntil !== null && s.validUntil !== '' ? [{ label: w.validUntil, value: sheetDate(s.validUntil) }] : []),
    ...(s.content.reference !== null && s.content.reference.trim() !== '' ? [{ label: w.reference, value: s.content.reference }] : []),
  ];
  return {
    kind: s.kind,
    locale: s.content.locale,
    draft: s.draft,
    cancelled: s.cancelled,
    number: s.number,
    currency: s.currency,
    title: s.content.title,
    logo: s.logo == null || 'problem' in s.logo.image ? null : { fileId: s.logo.fileId, width: s.logo.image.width, height: s.logo.image.height },
    sender: {
      name: s.creditor.name ?? '',
      address: a === null ? [] : [joined(a.street, a.buildingNo), joined(a.zip, a.town), s.content.senderCountry ?? ''],
      right: [number, s.creditor.contactEmail, s.creditor.contactPhone, s.creditor.website].filter((t): t is string => t !== null && t !== ''),
    },
    recipient:
      s.debtor === null
        ? []
        : [s.debtor.name, joined(s.debtor.street, s.debtor.buildingNo), joined(s.debtor.postalCode, s.debtor.town), s.content.recipientCountry ?? ''].filter((t) => t.trim() !== ''),
    facts,
    intro: s.content.intro,
    headTexts: head,
    rows,
    vat: s.vat.map((v) => ({ ...v })),
    netMinor: s.subtotalMinor,
    taxMinor: s.taxMinor,
    totalMinor: s.totalMinor,
    footTexts: foot,
    outro: s.content.outro,
    footerLines: s.footerLines,
    payment,
    paymentNote: noPayment === null ? null : `${w.noPaymentPart}: ${noPaymentWords(noPayment, w)}`,
  };
}

/**
 * What the paper lacks under MWSTG Art. 26 Abs. 2, named and never refused (A11 US-A11.7: the article says "in der
 * Regel", and an invoice may go to somebody whose address nobody knows).
 */
export function sheetWarnings(s: SheetSource): ({ code: string } & Record<string, unknown>)[] {
  const out: ({ code: string } & Record<string, unknown>)[] = [];
  if (s.issueRefusal != null) out.push({ code: 'issue_refused', refusal: s.issueRefusal });
  const chargesVat = s.vat.some((v) => v.kind === 'output' && v.taxMinor !== 0);
  if (chargesVat && (s.creditor.mwstNo ?? '') === '') out.push({ code: 'vat_number_missing' });
  if ((s.creditor.name ?? '') === '' || (s.creditor.address?.town ?? '') === '') out.push({ code: 'supplier_address_missing' });
  if (s.debtor === null) out.push({ code: 'recipient_missing' });
  else if (s.debtor.town === '') out.push({ code: 'recipient_address_missing' });
  if (s.lines.some((l) => l.priceOpen)) out.push({ code: 'price_open' });
  if (s.content.billingInfo === 'left_out') out.push({ code: 'billing_info_left_out' });
  if (s.logo != null && 'problem' in s.logo.image) out.push({ code: 'logo_not_drawable', fileId: s.logo.fileId, reason: s.logo.image.problem });
  return out;
}
