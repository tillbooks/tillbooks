/**
 * Verkauf S1a (D232, A10 US-A10.6, A11 US-A11.6 and US-A11.14): AN ISSUED INVOICE IS A SET OF WRITE-ONCE
 * ARTIFACTS, produced exactly once inside the issue transaction and never rebuilt.
 *
 * Root cause this module answers (four paper FAILs, one class): every earlier design let an issued invoice's
 * payment part, PDF, mail or reminder be BUILT AGAIN after issue and then policed what the rebuild read. Here
 * nothing is rebuilt:
 *
 *  - `writeIssuedArtifacts` (the A10 poster's `onIssued` hook, in the issue transaction): resolves the account
 *    once, builds the Swiss QR payload once, renders the PDF once (`documents.archive_pdf`), and INSERTs the one
 *    immutable `document_snapshot` row. It is the only INSERT into that table. A refusal (the preflight table of
 *    US-A11.6) or any failure rolls the whole issue back: no number, no entry, no snapshot, no stored file.
 *  - `issuedArtifacts` (THE CHOKEPOINT): every egress of an issued invoice reads the stored payload and the
 *    pinned PDF through it. A PDF is read by its `stored_file_id` with E00's integrity check (the sha256 pinned in
 *    the snapshot), never the E00 version head. Without a stored PDF, `renderIssuedPdf` draws it from the
 *    snapshot object alone.
 *  - An issued invoice without a snapshot (issued before S1a, or migrated) is `legacy_live`: today's path, the
 *    live contact and `workspace.creditor_iban`, shown as "Stand heute". Where that QR-IBAN cannot carry a
 *    non-CHF bill from the v2.4 cutover, D251 names the mapped account for the currency, else D250's one account
 *    in it, under `invoices.currency_account_fallback` (`legacyLive` below).
 *
 * The run-time guard sits in two places that read the database: `buildQrBillFromLiveRows` (./invoice.ts)
 * refuses once a snapshot exists (guard 1), and `buildQrBillPayload` (./qrbill.ts) refuses any account but the
 * frozen one for a frozen reference (guard 2). §H-TENANT: every query here is scoped by `workspace_id`.
 */

import type { WorkspaceContext } from '../context.js';
import { bookToday } from './documentNumbering.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { getFileContent, storeIssuedPdf } from '../files/files.js';
import { resolveRenderTemplate } from '../customization/documentTemplates.js';
import type { ResolvedRenderTemplate } from '../customization/documentTemplates.js';
import type { DocumentRow } from './document.js';
import { NEEDS_VAT_NUMBER, PREFLIGHT_CODES } from './paperGaps.js';
import { cutoverAccount, resolveCreditorAccount, type ResolvedAccount } from './accountMapping.js';
import { buildQrrReference, buildScorReference, isQrCurrency } from './qrbill.js';
import type { QrBill, QrStructuredAddress, QrReferenceType } from './qrbill.js';
import { isQrIban } from '../setup/iban.js';
import { buildSwissQrCodeGraphic, SwissQrPayloadTooLongError } from './swiss-qr-graphic.js';
import { buildMinimalPdf, buildQrBillFromLiveRows, draftPaymentPartInput, drawInvoicePdf, pdfEscape, qrGraphicFromPayload } from './invoice.js';
import { moduleRows, sheetOf, sheetPdf } from './sheet/index.js';
import type { Sheet } from './sheet/index.js';
import type { PaperDiscount } from './discountOnPaper.js';
import type { SheetContent, SheetLineFacts, SheetLogo, SheetSource } from './sheet/content.js';
import { documentVat, liveSheetSource, readSheetDocument, readSheetLogo, sheetContentOf, sheetLinesOf, sourceHeadsPrint } from './sheet/read.js';
import type { SheetDocumentRow } from './sheet/read.js';
import { groupAmount, maskedIban, paymentPartFromPayload, slipAddress, struckPaymentPart } from './sheet/paymentPart.js';
import { sheetWords } from './sheet/words.js';
import type { InvoicePdf } from './invoice.js';
import type { VatRow } from './vatRows.js';
import { creditsQuantity } from './creditLine.js';
import { copyParts } from './documentRows.js';
import { readDocumentParts } from './documentParts.js';
import { documentContactOf, erasedRecordRefusal, isContactErased } from './erasure.js';

/**
 * The shape version of `payload_json`. 2 (invoice build, 22.12.2026): `sheet` and, per line, its id, item number, unit and
 * VAT kind, so the whole sheet is drawn from the snapshot (`./sheet/`). A version 1 snapshot keeps the drawing it was
 * issued with (`drawInvoicePdf`): `renderIssuedPdf` decides by the version stored in the snapshot itself.
 */
export const SNAPSHOT_VERSION = 2;

export interface SnapshotLine {
  position: number;
  description: string | null;
  quantityMilli: number;
  unitPriceMinor: number;
  lineTotalMinor: number;
  taxCode: string | null;
  /** The rate the line was priced at, in basis points; null when its VAT did not resolve. */
  rateBp: number | null;
  taxMinor: number | null;
  supplyDate: string | null;
  /** D232 S3a (US-A10.14): the last day of the line's service period; null for a single date. */
  supplyPeriodEnd: string | null;
  /** Version 2, absent in a version 1 snapshot: what the sheet prints beside the figures, as stamped at issue. */
  id?: string;
  itemNumber?: string | null;
  unit?: string | null;
  vatKind?: SheetLineFacts['vatKind'];
  /** A quote alone: a position the customer may take. */
  optional?: boolean;
  /** D04.3a: only on a line that has a discount. */
  discount?: PaperDiscount;
}

export interface SnapshotBank {
  iban: string;
  isQrIban: boolean;
  referenceType: QrReferenceType;
  reference: string;
  currency: string;
  /** A pointer only, never the source (`updateBankAccount` can change an account's IBAN). */
  bankAccountId: string | null;
  source: ResolvedAccount['source'];
  /** The creditor block exactly as the payload encodes it (guard 2 compares against it). */
  qrCreditor: QrStructuredAddress;
}

export interface IssuedSnapshot {
  snapshotVersion: number;
  documentId: string;
  type: 'invoice' | 'credit_note' | 'quote';
  /** A Gutschrift: the number of the invoice it credits. */
  creditedNumber?: string | null;
  locale: string;
  template: { templateId: string | null; locale: string; footerLines: readonly string[]; lineItemColumns: readonly string[]; logoFileId?: string };
  head: {
    number: string;
    issueDate: string;
    dueDate: string | null;
    /** A quote alone: "Gültig bis". */
    validUntil?: string | null;
    supplyDate: string | null;
    currency: string;
    subtotalMinor: number;
    taxMinor: number;
    totalMinor: number;
  };
  lines: SnapshotLine[];
  /** Base and tax as the entry booked them (`./vatRows.ts`); `kind` and `reason` from version 2 on. */
  vatByRate: { rateBp: number; netMinor: number; taxMinor: number; kind?: VatRow['kind']; reason?: string | null }[];
  debtor: {
    contactId: string | null;
    name: string;
    street: string | null;
    buildingNo: string | null;
    postalCode: string;
    town: string;
    country: string;
    uid: string | null;
    ebillId: string | null;
    /** The debtor's language at issue (the mail's locale, `dispatch.ts`). */
    lang: string | null;
  } | null;
  /** US-A10.11 slots: frozen when their fields land (not built in S1a). */
  addressOverride: null;
  orderedBy: null;
  creditor: {
    name: string | null;
    address: { street: string | null; buildingNo: string | null; zip: string; town: string; country: string } | null;
    uid: string | null;
    mwstNo: string | null;
    contactEmail: string | null;
    contactPhone: string | null;
    website: string | null;
  };
  /** Null exactly when there is no payment part: an invoice without one promised the customer no account. */
  bank: SnapshotBank | null;
  qrUnavailable: { code: string; detail: string; fields?: Record<string, unknown> } | null;
  /** Version 2: the parts, texts, reference, title and language of the sheet. Absent in a version 1 snapshot. */
  sheet?: SheetContent;
}

interface SnapshotRow {
  id: string;
  document_id: string;
  payload_json: string;
  qr_reference: string | null;
  qr_payload: string | null;
  stored_file_id: string | null;
  pdf_sha256: string | null;
  created_at: string;
}

/** What the issue of this document froze, or undefined for one issued before a document had a snapshot. */
export function issuedSnapshotOf(ctx: WorkspaceContext, documentId: string): IssuedSnapshot | undefined {
  const row = readSnapshotRow(ctx, documentId);
  return row === undefined ? undefined : (JSON.parse(row.payload_json) as IssuedSnapshot);
}

function readSnapshotRow(ctx: WorkspaceContext, documentId: string): SnapshotRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM document_snapshot WHERE workspace_id = ? AND document_id = ?')
    .get(ctx.workspaceId, documentId) as SnapshotRow | undefined;
}

/** What an issued invoice or Gutschrift, or a sent quote, froze; undefined for a draft and for one from before the freeze. */
export function documentSnapshotOf(ctx: WorkspaceContext, documentId: string): IssuedSnapshot | undefined {
  const row = readSnapshotRow(ctx, documentId);
  return row === undefined ? undefined : (JSON.parse(row.payload_json) as IssuedSnapshot);
}

/**
 * The heads, texts and subtotals a Gutschrift takes from its invoice (A10 §12 «What a copy carries»): those of the blocks
 * it credits a line of, as they stood on the invoice. `credited` names, per line of the Gutschrift, the position it
 * credits. Where the invoice printed no heads of its sources, they are left behind: a plain head would print.
 */
export function copyCreditedParts(ctx: WorkspaceContext, invoiceId: string, creditId: string, credited: readonly (number | null)[]): void {
  const linesOf = (id: string): { id: string; position: number }[] =>
    ctx.store.db.prepare('SELECT id, position FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position, rowid').all(ctx.workspaceId, id) as { id: string; position: number }[];
  const sources = new Map(linesOf(invoiceId).map((l) => [l.position, l.id]));
  const lineIds = new Map<string, string>();
  linesOf(creditId).forEach((l, i) => {
    const from = sources.get(credited[i] ?? -1);
    if (from !== undefined && !lineIds.has(from)) lineIds.set(from, l.id);
  });
  const heads = documentSnapshotOf(ctx, invoiceId)?.sheet?.sourceHeads ?? sourceHeadsPrint(ctx);
  const leave = new Set(heads ? [] : readDocumentParts(ctx, invoiceId).filter((p) => p.kind === 'group' && p.sourceKind !== null).map((p) => p.id));
  copyParts(ctx, { from: invoiceId, to: creditId, lineIds, purpose: 'credit', leave });
}

/** True when the document has a snapshot (guard 1 asks this). */
export function hasDocumentSnapshot(ctx: WorkspaceContext, documentId: string): boolean {
  return ctx.store.db.prepare('SELECT 1 FROM document_snapshot WHERE workspace_id = ? AND document_id = ?').get(ctx.workspaceId, documentId) !== undefined;
}

// --- The account part of a stored payload -----------------------------------------------------------------

export interface FrozenAccount {
  iban: string;
  creditor: QrStructuredAddress;
  referenceType: QrReferenceType;
  reference: string;
  currency: string;
}

/**
 * Parse the account part out of a stored Swiss QR payload, in the encoder's own element order (qrbill.ts):
 * element 4 the IBAN, 5 to 11 the creditor (AdrTp, Name, street, building, postcode, town, country), 20 the
 * currency, 28 and 29 the reference type and the reference. Pure.
 */
export function parseFrozenAccount(qrPayload: string): FrozenAccount {
  const e = qrPayload.split('\r\n');
  const at = (i: number): string => e[i - 1] ?? '';
  return {
    iban: at(4),
    creditor: { name: at(6), street: at(7) === '' ? null : at(7), buildingNo: at(8) === '' ? null : at(8), postalCode: at(9), town: at(10), country: at(11) },
    currency: at(20),
    referenceType: at(28) as QrReferenceType,
    reference: at(29),
  };
}

/**
 * The frozen account a reminder of `invoiceId` asks to be paid into (A11 US-A11.14): parsed from the stored
 * payload, one source. NOT gated by the debtor's erasure (critic major 7): it is the creditor's own data.
 * `frozen_null` for an invoice issued without a payment part; `legacy_live` for one without a snapshot.
 */
export function frozenAccountOf(
  ctx: WorkspaceContext,
  invoiceId: string,
): { kind: 'frozen'; account: FrozenAccount } | { kind: 'frozen_null'; bankAccountId: null } | { kind: 'legacy_live' } {
  const row = readSnapshotRow(ctx, invoiceId);
  if (row === undefined) return { kind: 'legacy_live' };
  if (row.qr_payload === null) return { kind: 'frozen_null', bankAccountId: null };
  return { kind: 'frozen', account: parseFrozenAccount(row.qr_payload) };
}

// --- The writer -------------------------------------------------------------------------------------------

interface WorkspaceCreditorRow {
  creditor_name: string | null;
  creditor_address: string | null;
  uid: string | null;
  mwst_no: string | null;
}

interface ContactSnapRow {
  id: string;
  name: string;
  address_street: string | null;
  address_house_no: string | null;
  address_zip: string | null;
  address_city: string | null;
  address_country: string | null;
  vat_number: string | null;
  email: string | null;
  lang: string | null;
}

function failureOf(result: Result): { code: string; detail: string } {
  const d = result as unknown as { error?: string; field?: string; reason?: string };
  const parts = [d.error ?? 'unknown'];
  if (typeof d.field === 'string') parts.push(d.field);
  if (typeof d.reason === 'string') parts.push(d.reason);
  return { code: d.error ?? 'unknown', detail: parts.join(': ') };
}

const snapshotLine = (l: SheetLineFacts): SnapshotLine => ({
  position: l.position,
  description: l.description,
  quantityMilli: l.quantityMilli,
  unitPriceMinor: l.unitPriceMinor,
  lineTotalMinor: l.lineTotalMinor,
  taxCode: l.taxCode,
  rateBp: l.rateBp,
  taxMinor: l.taxMinor,
  supplyDate: l.supplyDate,
  supplyPeriodEnd: l.supplyPeriodEnd,
  id: l.id,
  itemNumber: l.itemNumber,
  unit: l.unit,
  vatKind: l.vatKind,
  ...(l.discount !== undefined ? { discount: l.discount } : {}),
});

function creditorBlock(ctx: WorkspaceContext): IssuedSnapshot['creditor'] {
  const ws = ctx.store.db.prepare('SELECT creditor_name, creditor_address, uid, mwst_no FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | WorkspaceCreditorRow
    | undefined;
  let address: IssuedSnapshot['creditor']['address'] = null;
  if (ws?.creditor_address !== null && ws?.creditor_address !== undefined) {
    const a = JSON.parse(ws.creditor_address) as { street?: string; buildingNo?: string; zip?: string; town?: string; country?: string };
    address = { street: a.street ?? null, buildingNo: a.buildingNo ?? null, zip: a.zip ?? '', town: a.town ?? '', country: a.country ?? '' };
  }
  // hdr-sellercontact: the company-profile fields contactEmail, contactPhone and website are A01's to add; the
  // slots are frozen as null until they exist.
  return { name: ws?.creditor_name ?? null, address, uid: ws?.uid ?? null, mwstNo: ws?.mwst_no ?? null, contactEmail: null, contactPhone: null, website: null };
}

function debtorBlock(ctx: WorkspaceContext, contactId: string | null): IssuedSnapshot['debtor'] {
  if (contactId === null) return null;
  const c = ctx.store.db
    .prepare('SELECT id, name, address_street, address_house_no, address_zip, address_city, address_country, vat_number, email, lang FROM contact WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, contactId) as ContactSnapRow | undefined;
  if (c === undefined) return null;
  return {
    contactId: c.id,
    name: c.name,
    street: c.address_street,
    buildingNo: c.address_house_no,
    postalCode: c.address_zip ?? '',
    town: c.address_city ?? '',
    country: c.address_country ?? '',
    uid: c.vat_number,
    ebillId: c.email,
    lang: c.lang,
  };
}

/**
 * THE WRITER, run by the invoice poster's `onIssued` inside the issue transaction, after the number, the
 * posting, the status UPDATE and the G05 template freeze. Returns the refusal (the caller throws it, so the
 * whole issue rolls back) or `ok` with what the paper lacks (`warnings`, the list `document_sheet` answers).
 */
export function writeIssuedArtifacts(ctx: WorkspaceContext, doc: DocumentRow): Result {
  if (doc.type === 'credit_note') return writeCreditNoteArtifacts(ctx, doc);
  if (doc.type !== 'invoice') return ok({});
  if (hasDocumentSnapshot(ctx, doc.id)) return ok({});
  if (doc.number === null || doc.issue_date === null) return err('invalid_state', { documentId: doc.id, reason: 'not_issued' });
  const number = doc.number;
  const issueDate = doc.issue_date;

  // 1. The account, once. An explicitly chosen account that fails refuses under both values (major 8).
  const account = resolveCreditorAccount(ctx, doc.currency, issueDate, getSetting(ctx, 'invoices.bank_account_by_currency'), getSetting(ctx, 'invoices.currency_account_fallback'), { documentId: doc.id });
  if ((account as { ok?: boolean }).ok === false) return account as Err;
  const resolved = account as ResolvedAccount;

  // 2. The payload, once. A currency the QR-bill cannot carry and a zero total issue without a payment part
  // under both values (US-A11.3, US-A11.7); every other failure is the preflight of US-A11.6.
  let bill: QrBill | null = null;
  let qrCreditor: QrStructuredAddress | null = null;
  let unavailable: { code: string; detail: string } | null = null;
  let failure: Record<string, unknown> = {};
  let billingLeftOut = false;
  if (!isQrCurrency(doc.currency)) {
    unavailable = { code: 'unsupported_currency', detail: `unsupported_currency: ${doc.currency}` };
  } else if (doc.total_minor <= 0) {
    unavailable = { code: 'zero_total', detail: 'zero_total: qr_bill_would_be_open_amount' };
  } else if (resolved.iban === null) {
    unavailable = { code: 'needs_qr_iban', detail: 'needs_qr_iban' };
  } else {
    const built = buildQrBillFromLiveRows(ctx, doc.id, { iban: resolved.iban });
    if (!built.ok) {
      const code = (built as unknown as { error?: string; reason?: string }).error ?? 'unknown';
      if (code === 'invalid_state') return built; // guard 2 (frozen_payment_part) refuses under both values
      unavailable = failureOf(built);
      const { ok: _ok, error: _error, ...rest } = built as unknown as Record<string, unknown>;
      failure = rest;
    } else {
      bill = (built as unknown as { qr: QrBill }).qr;
      qrCreditor = (built as unknown as { qrInput: { creditor: QrStructuredAddress } }).qrInput.creditor;
      billingLeftOut = (built as unknown as { billingLeftOut: boolean }).billingLeftOut;
      // The symbol is built even with archive_pdf off, so a payload the code cannot carry fires HERE (minor 12).
      try {
        buildSwissQrCodeGraphic(bill.swissQrPayload);
      } catch (e) {
        if (!(e instanceof SwissQrPayloadTooLongError)) throw e;
        bill = null;
        qrCreditor = null;
        unavailable = { code: 'swiss_qr_payload_too_long', detail: `swiss_qr_payload_too_long: ${e.message}` };
      }
    }
  }
  if (bill !== null && resolved.iban !== null) {
    // The IBAN the payload names must be the resolved one (the assertion of A10 US-A10.6 step 2).
    const named = parseFrozenAccount(bill.swissQrPayload).iban;
    if (named !== resolved.iban.replace(/\s+/g, '').toUpperCase()) {
      return err('invalid_state', { documentId: doc.id, reason: 'payload_iban_mismatch' });
    }
  }
  if (unavailable !== null && PREFLIGHT_CODES.has(unavailable.code) && getSetting(ctx, 'invoices.issue_without_payment_part') !== 'allow') {
    return err(unavailable.code, { ...failure, documentId: doc.id, detail: unavailable.detail, setting: 'invoices.issue_without_payment_part', value: 'refuse' });
  }

  // 3. The snapshot object (the template and locale as resolved now, before the row exists).
  const tpl = resolveRenderTemplate(ctx, { documentKind: 'invoice', table: 'document', rowId: doc.id, contactId: doc.contact_id });
  const row = readSheetDocument(ctx, doc.id)!;
  const lines = sheetLinesOf(ctx, row);
  const content = sheetContentOf(ctx, row, lines);
  const iban = resolved.iban ?? '';
  const snapshot: IssuedSnapshot & { sheet: SheetContent } = {
    snapshotVersion: SNAPSHOT_VERSION,
    documentId: doc.id,
    type: 'invoice',
    locale: tpl.locale,
    template: frozenTemplate(tpl),
    head: {
      number,
      issueDate,
      dueDate: doc.due_date,
      supplyDate: doc.supply_date,
      currency: doc.currency,
      subtotalMinor: doc.subtotal_minor,
      taxMinor: doc.tax_minor,
      totalMinor: doc.total_minor,
    },
    lines: lines.map(snapshotLine),
    vatByRate: documentVat(ctx, row, lines, content.locale),
    debtor: debtorBlock(ctx, doc.contact_id),
    addressOverride: null,
    orderedBy: null,
    creditor: creditorBlock(ctx),
    bank:
      bill === null || qrCreditor === null
        ? null
        : {
            iban: iban.replace(/\s+/g, '').toUpperCase(),
            isQrIban: isQrIban(iban),
            referenceType: bill.referenceType,
            reference: bill.reference,
            currency: doc.currency,
            bankAccountId: resolved.bankAccountId,
            source: resolved.source,
            qrCreditor,
          },
    qrUnavailable: unavailable === null ? null : { ...unavailable, ...(Object.keys(failure).length > 0 ? { fields: failure } : {}) },
    sheet: billingLeftOut && bill !== null ? { ...content, billingInfo: 'left_out' } : content,
  };
  return freeze(ctx, snapshot, 'Rechnung', bill);
}

/**
 * The write-once artifacts of a Gutschrift, in its issue transaction like an invoice's. What it says of the invoice (the
 * parties, the language, units, item numbers) is what the invoice froze; where that froze less (a version 1 snapshot) or
 * nothing, what holds now, and from here on never again.
 */
function writeCreditNoteArtifacts(ctx: WorkspaceContext, doc: DocumentRow): Result {
  if (hasDocumentSnapshot(ctx, doc.id)) return ok({});
  if (doc.number === null || doc.issue_date === null) return err('invalid_state', { documentId: doc.id, reason: 'not_issued' });
  const tpl = resolveRenderTemplate(ctx, { documentKind: 'credit_note', table: 'document', rowId: doc.id, contactId: doc.contact_id });
  const source = liveSource(ctx, readSheetDocument(ctx, doc.id)!);
  return freeze(
    ctx,
    {
      snapshotVersion: SNAPSHOT_VERSION,
      documentId: doc.id,
      type: 'credit_note',
      creditedNumber: source.creditedNumber,
      locale: tpl.locale,
      template: frozenTemplate(tpl),
      head: {
        number: doc.number,
        issueDate: doc.issue_date,
        dueDate: source.dueDate,
        supplyDate: doc.supply_date,
        currency: doc.currency,
        subtotalMinor: doc.subtotal_minor,
        taxMinor: doc.tax_minor,
        totalMinor: doc.total_minor,
      },
      lines: source.lines.map(snapshotLine),
      vatByRate: source.vat.map((v) => ({ ...v })),
      debtor: source.debtor as IssuedSnapshot['debtor'],
      addressOverride: null,
      orderedBy: null,
      creditor: source.creditor,
      bank: null,
      qrUnavailable: { ...NO_PAYMENT_PART_ON_CREDIT },
      sheet: source.content,
    },
    'Gutschrift',
    null,
  );
}

/**
 * The paper of a quote as it is sent (C02 US-C02.7), in the transaction of its move to `sent`, whichever verb makes it:
 * what the sheet read a moment before, and from here on never again. No payment part and no stored file; its PDF belongs
 * to the offer page.
 */
export function writeSentQuoteArtifacts(ctx: WorkspaceContext, doc: DocumentRow): Result {
  if (hasDocumentSnapshot(ctx, doc.id)) return ok({});
  if (doc.number === null) return err('invalid_state', { documentId: doc.id, reason: 'not_issued' });
  const tpl = resolveRenderTemplate(ctx, { documentKind: 'quote', table: 'document', rowId: doc.id, contactId: doc.contact_id });
  const source = liveSource(ctx, readSheetDocument(ctx, doc.id)!);
  return freeze(
    ctx,
    {
      snapshotVersion: SNAPSHOT_VERSION,
      documentId: doc.id,
      type: 'quote',
      locale: tpl.locale,
      template: frozenTemplate(tpl),
      head: {
        number: doc.number,
        issueDate: source.issueDate,
        dueDate: source.dueDate,
        validUntil: source.validUntil,
        supplyDate: source.supplyDate,
        currency: source.currency,
        subtotalMinor: source.subtotalMinor,
        // A quote stores its net alone: these are the figures its paper shows, the VAT of the invoice it would become.
        taxMinor: source.taxMinor,
        totalMinor: source.totalMinor,
      },
      lines: source.lines.map((l) => ({ ...snapshotLine(l), optional: l.optional })),
      vatByRate: source.vat.map((v) => ({ ...v })),
      debtor: source.debtor as IssuedSnapshot['debtor'],
      addressOverride: null,
      orderedBy: null,
      creditor: source.creditor,
      bank: null,
      qrUnavailable: null,
      sheet: source.content,
    },
    null,
    null,
  );
}

/** The language of the paper that went out, for the log of its mail; null where nothing was frozen. */
export function issuedLocaleOf(ctx: WorkspaceContext, documentId: string): string | null {
  const snap = documentSnapshotOf(ctx, documentId);
  return snap === undefined ? null : (snap.sheet?.locale ?? snap.locale);
}

/** A quote that left the house: its status says so, or, once it is cancelled, its history. */
export function quoteWasSent(ctx: WorkspaceContext, doc: { id: string; type: string; status: string }): boolean {
  if (doc.type !== 'quote' || doc.status === 'draft' || doc.status === 'issued') return false;
  if (doc.status !== 'cancelled') return true;
  return ctx.store.db.prepare("SELECT 1 FROM document_status_history WHERE workspace_id = ? AND document_id = ? AND to_status = 'sent'").get(ctx.workspaceId, doc.id) !== undefined;
}

/** A Gutschrift collects nothing. */
const NO_PAYMENT_PART_ON_CREDIT = { code: 'credit_note_has_no_payment_part', detail: 'a Gutschrift collects nothing' } as const;

/** Why a cancelled invoice has no payment part, whatever it was issued with (US-A11.23). */
const NOT_PAYABLE_ANY_MORE = { code: 'document_cancelled', detail: 'document_cancelled: nothing is to be paid' } as const;

/** The word on a cancelled document's paper, for the two drawings from before the sheet. */
const cancelledWord = (locale: string): string => sheetWords((['de-CH', 'fr-CH', 'it-CH', 'en'].includes(locale) ? locale : 'de-CH') as SheetContent['locale']).cancelled;

/** D172: whether an invoice that shows VAT may leave without the company's VAT number. */
export const WITHOUT_VAT_NUMBER_KEY = 'invoices.issue_without_vat_number';

/** The PDF, once, from the snapshot object (a quote stores none: `title` null), and the one INSERT into `document_snapshot`. */
function freeze(ctx: WorkspaceContext, snapshot: IssuedSnapshot & { sheet: SheetContent }, title: 'Rechnung' | 'Gutschrift' | null, bill: QrBill | null): Result {
  const { documentId } = snapshot;
  const { number } = snapshot.head;
  const qrPayload = bill?.swissQrPayload ?? null;
  const drawn = issuedSheet(snapshot, qrPayload, withLogo(ctx, snapshot.template), false);
  // US-A11.7: named always, held back only where the company asks for it; the issue then writes nothing. A Gutschrift is
  // never held back: it says what its invoice froze, so a number filled in now would not reach it.
  if (snapshot.type === 'invoice' && getSetting(ctx, WITHOUT_VAT_NUMBER_KEY) === 'refuse' && drawn.sheet.warnings.some((w) => w.code === 'vat_number_missing')) {
    return err(NEEDS_VAT_NUMBER, { documentId, setting: WITHOUT_VAT_NUMBER_KEY, value: 'refuse' });
  }

  let stored: { fileId: string; sha256: string } | null = null;
  if (title !== null && getSetting(ctx, 'documents.archive_pdf') !== false) {
    stored = storeIssuedPdf(ctx, { documentId, bytes: Buffer.from(sheetPdfOf(drawn), 'latin1'), filename: `${title}-${number}.pdf`, title: `${title} ${number}` });
  }

  try {
    ctx.store.db
      .prepare(
        `INSERT INTO document_snapshot
           (id, workspace_id, document_id, origin, snapshot_version, payload_json, qr_reference, qrr_reference,
            scor_reference, qr_payload, stored_file_id, pdf_sha256, created_at)
         VALUES (?, ?, ?, 'issued', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ctx.ids.next('dsnap'),
        ctx.workspaceId,
        documentId,
        SNAPSHOT_VERSION,
        JSON.stringify(snapshot),
        bill?.reference ?? null,
        // The references an invoice's number yields; a Gutschrift and a quote are never paid by one.
        snapshot.type === 'invoice' ? buildQrrReference(number) : null,
        snapshot.type === 'invoice' ? buildScorReference(number) : null,
        qrPayload,
        stored?.fileId ?? null,
        stored?.sha256 ?? null,
        ctx.clock.now(),
      );
  } catch (e) {
    if (e instanceof Error && /UNIQUE constraint failed: document_snapshot\.workspace_id, document_snapshot\.qr_reference/.test(e.message)) {
      return err('invalid_state', { documentId, reason: 'qr_reference_in_use' });
    }
    throw e;
  }
  return ok({ ...(drawn.sheet.warnings.length > 0 ? { warnings: drawn.sheet.warnings } : {}) });
}

// --- The chokepoint ---------------------------------------------------------------------------------------

export type IssuedArtifacts = {
  source: 'snapshot' | 'legacy_live';
  legacyLive: boolean;
  snapshot: IssuedSnapshot | null;
  qr: QrBill | null;
  qrUnavailable: { code: string; detail: string } | null;
  /** The pinned or drawn PDF, when it was asked for. */
  pdf?: InvoicePdf;
};

/**
 * THE CHOKEPOINT. Every egress of an issued invoice calls it and never rebuilds. `withPdf` adds the PDF: the
 * stored bytes (by `stored_file_id`, E00's integrity check, the pinned sha256), else `renderIssuedPdf` from the
 * snapshot. `templateId` is the template PREVIEW: a re-draw from the snapshot with another layout, the stored
 * payload unchanged, marked `rerendered`. After the debtor's erasure only a person holding `export` is served.
 *
 * A CANCELLED invoice (US-A11.23) is served without its payment part, and its PDF is a drawing that says so. The stored
 * bytes stay, and `asIssued` reads them (`get_document include:['pdf_as_issued']`).
 */
export function issuedArtifacts(
  ctx: WorkspaceContext,
  documentId: string,
  opts: PdfOptions & { withPdf?: boolean } = {},
): Result {
  const doc = ctx.store.db
    .prepare('SELECT id, type, status, number, contact_id FROM document WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, documentId) as { id: string; type: string; status: string; number: string | null; contact_id: string | null } | undefined;
  if (doc === undefined) return err('not_found', { documentId }) as Result<IssuedArtifacts>;
  if (doc.type !== 'invoice') return err('not_an_invoice', { documentId }) as Result<IssuedArtifacts>;
  if (doc.status === 'draft' || doc.number === null) {
    return err('not_available', { documentId, status: doc.status, reason: 'draft_has_no_qr_bill' }) as Result<IssuedArtifacts>;
  }
  const row = readSnapshotRow(ctx, documentId);
  const cancelled = doc.status === 'cancelled';
  if (row === undefined) return legacyLive(ctx, documentId, opts, cancelled);

  const refused = erasedRefusal(ctx, documentId);
  if (refused !== null) return refused as Result<IssuedArtifacts>;
  const snapshot = JSON.parse(row.payload_json) as IssuedSnapshot;
  const qr: QrBill | null =
    cancelled || row.qr_payload === null || snapshot.bank === null
      ? null
      : { swissQrPayload: row.qr_payload, referenceType: snapshot.bank.referenceType, reference: snapshot.bank.reference, igVersion: '2.3' };
  const out: IssuedArtifacts = { source: 'snapshot', legacyLive: false, snapshot, qr, qrUnavailable: cancelled ? { ...NOT_PAYABLE_ANY_MORE } : snapshot.qrUnavailable };
  if (opts.withPdf === true) {
    const served = pdfOfSnapshot(ctx, row, snapshot, opts, cancelled);
    if (!served.ok) return served.result as Result<IssuedArtifacts>;
    out.pdf = served.pdf;
  }
  return ok(out);
}

/** After the debtor's erasure a frozen record is served to a person holding `export` alone (OR 958f). */
function erasedRefusal(ctx: WorkspaceContext, documentId: string): Err | null {
  return isContactErased(ctx, documentContactOf(ctx, documentId)) ? erasedRecordRefusal(ctx, documentId) : null;
}

/** `asIssued`: the paper as it went out, whatever happened to the document since. */
export interface PdfOptions {
  templateId?: string;
  asIssued?: boolean;
}

/**
 * The PDF of a frozen document: a preview with another template, the stored file under its pinned sha256, or a drawing. A
 * cancelled one is always a drawing, marked; the stored file is what went out, and `asIssued` reads it.
 */
function pdfOfSnapshot(ctx: WorkspaceContext, row: SnapshotRow, snapshot: IssuedSnapshot, opts: PdfOptions, isCancelled: boolean): { ok: true; pdf: InvoicePdf } | { ok: false; result: Result } {
  const documentId = row.document_id;
  const { templateId } = opts;
  const cancelled = isCancelled && opts.asIssued !== true;
  if (templateId !== undefined) {
    const tpl = resolveRenderTemplate(ctx, { documentKind: snapshot.type, templateId, contactId: null, locale: snapshot.locale });
    return { ok: true, pdf: { ...renderIssuedPdf(snapshot, row.qr_payload, { templateId: tpl.templateId, locale: snapshot.locale, footerLines: tpl.footerLines, lineItemColumns: tpl.lineItemColumns, logo: readSheetLogo(ctx, tpl.logoFileId) }, cancelled), rerendered: true } };
  }
  const drawn = renderIssuedPdf(snapshot, row.qr_payload, withLogo(ctx, snapshot.template), cancelled);
  if (cancelled || row.stored_file_id === null) return { ok: true, pdf: drawn };
  const content = getFileContent(ctx, { fileId: row.stored_file_id });
  if (!content.ok) return { ok: false, result: content };
  const c = content as unknown as { contentBase64: string; sha256: string };
  if (c.sha256 !== row.pdf_sha256) return { ok: false, result: err('integrity_mismatch', { documentId, fileId: row.stored_file_id, expected: row.pdf_sha256, actual: c.sha256 }) };
  return { ok: true, pdf: { ...drawn, base64: c.contentBase64, byteLength: Buffer.from(c.contentBase64, 'base64').byteLength, stored: true, storedFileId: row.stored_file_id } };
}

/**
 * The PDF of an issued Gutschrift, served like an invoice's: what its issue froze. One issued before a Gutschrift had a
 * snapshot keeps the drawing it had then, byte for byte (`oldCreditNotePdf`).
 */
export function issuedCreditNotePdf(ctx: WorkspaceContext, documentId: string, opts: PdfOptions): Result {
  const row = readSnapshotRow(ctx, documentId);
  const cancelled = readSheetDocument(ctx, documentId)?.status === 'cancelled';
  if (row === undefined) return ok({ pdf: oldCreditNotePdf(ctx, documentId, opts.templateId, cancelled && opts.asIssued !== true) });
  const refused = erasedRefusal(ctx, documentId);
  if (refused !== null) return refused;
  const served = pdfOfSnapshot(ctx, row, JSON.parse(row.payload_json) as IssuedSnapshot, opts, cancelled);
  return served.ok ? ok({ pdf: served.pdf }) : served.result;
}

/** The three lines and the footer a Gutschrift printed before the sheet: number, invoice and amount, nothing that moves. */
function oldCreditNotePdf(ctx: WorkspaceContext, documentId: string, templateId: string | undefined, cancelled: boolean): InvoicePdf {
  const doc = readSheetDocument(ctx, documentId)!;
  const credited = doc.credited_document_id === null ? undefined : readSheetDocument(ctx, doc.credited_document_id);
  const tpl = resolveRenderTemplate(ctx, { documentKind: 'credit_note', table: 'document', rowId: documentId, ...(templateId !== undefined ? { templateId } : {}), contactId: doc.contact_id });
  const body = [`Gutschrift ${doc.number}`, ...(cancelled ? [cancelledWord(tpl.locale)] : []), ...(credited?.number != null ? [`Zu Rechnung ${credited.number}`] : []), `Betrag: ${doc.currency} ${(doc.total_minor / 100).toFixed(2)}`];
  const text = [
    ...body.map((line, i) => `BT /F1 12 Tf 60 ${760 - i * 20} Td (${pdfEscape(line)}) Tj ET`),
    ...tpl.footerLines.map((line, i) => `BT /F1 9 Tf 60 ${240 - i * 14} Td (${pdfEscape(line)}) Tj ET`),
  ].join('\n');
  const pdf = buildMinimalPdf(text, null);
  return {
    base64: Buffer.from(pdf, 'latin1').toString('base64'),
    byteLength: Buffer.byteLength(pdf, 'latin1'),
    hasQrBill: false,
    qrUnavailable: { ...NO_PAYMENT_PART_ON_CREDIT },
    qrGraphic: null,
    pdfaProfile: null,
    templateApplied: tpl.templateId,
    templateLocale: tpl.locale,
  };
}

/**
 * `legacy_live`: an issued invoice without a snapshot keeps today's path, the live rows and the profile IBAN
 * (`workspace.creditor_iban`), A10 US-A10.6. D251 decision 1 sits on top of it under D250's key
 * (`invoices.currency_account_fallback`): where the profile IBAN is a QR-IBAN that cannot carry the bill (a
 * non-CHF bill dated from the v2.4 cutover), the bill names the account `invoices.bank_account_by_currency` maps
 * for its currency, else the ONE active account of this workspace in that currency that can carry it
 * (`cutoverAccount`). A mapped account that fails `chosenAccountProblem` means no payment part, under the
 * preflight's own code, never a fall through. The bill is dated by the invoice's own issue date, the date
 * `buildQrBillFromLiveRows` judges the cutover by, so a bill issued before the cutover keeps its account.
 *
 * The PDF is drawn from the SAME build as the QR (one account, one payload), with the layout and template seam
 * every invoice PDF uses (`drawInvoicePdf`). Where D251 names no other account, the bytes are the ones the live
 * renderer this replaced drew (pinned by hash in `test/dunning/d251-reminder-account.test.mjs`).
 */
function legacyLive(ctx: WorkspaceContext, documentId: string, opts: PdfOptions & { withPdf?: boolean }, isCancelled: boolean): Result {
  const doc = ctx.store.db
    .prepare(
      'SELECT number, currency, issue_date, due_date, supply_date, subtotal_minor, tax_minor, total_minor, contact_id FROM document WHERE workspace_id = ? AND id = ?',
    )
    .get(ctx.workspaceId, documentId) as LegacyDocRow | undefined;
  if (doc === undefined) return err('not_found', { documentId }) as Result<IssuedArtifacts>;
  const ws = ctx.store.db.prepare('SELECT creditor_iban FROM workspace WHERE id = ?').get(ctx.workspaceId) as { creditor_iban: string | null } | undefined;
  // A draft render has no issue date yet: it is dated on the book's day (sales-book-day), never the UTC day.
  const billDate = doc.issue_date ?? bookToday(ctx);
  const account = cutoverAccount(
    ctx,
    ws?.creditor_iban ?? null,
    doc.currency,
    billDate,
    getSetting(ctx, 'invoices.bank_account_by_currency'),
    getSetting(ctx, 'invoices.currency_account_fallback'),
    { documentId },
  );
  const built: Result =
    (account as { ok?: boolean }).ok === false ? (account as Err) : buildQrBillFromLiveRows(ctx, documentId, { iban: (account as ResolvedAccount).iban });
  const live = built.ok ? (built as unknown as { qr: QrBill }).qr : null;
  const out: IssuedArtifacts = { source: 'legacy_live', legacyLive: true, snapshot: null, qr: isCancelled ? null : live, qrUnavailable: isCancelled ? { ...NOT_PAYABLE_ANY_MORE } : built.ok ? null : failureOf(built) };
  if (!built.ok && !isCancelled) (out as IssuedArtifacts & { qrError?: Result }).qrError = built;
  if (opts.withPdf === true) {
    const tpl = resolveRenderTemplate(ctx, {
      documentKind: 'invoice',
      table: 'document',
      rowId: documentId,
      ...(opts.templateId !== undefined ? { templateId: opts.templateId } : {}),
      contactId: doc.contact_id,
    });
    const head: IssuedSnapshot['head'] = {
      number: doc.number ?? '',
      issueDate: billDate,
      dueDate: doc.due_date,
      supplyDate: doc.supply_date,
      currency: doc.currency,
      subtotalMinor: doc.subtotal_minor,
      taxMinor: doc.tax_minor,
      totalMinor: doc.total_minor,
    };
    const marked = isCancelled && opts.asIssued !== true;
    const pdf = drawInvoicePdf(
      { head, qrUnavailable: marked ? out.qrUnavailable : built.ok ? null : failureOf(built) },
      marked ? null : (live?.swissQrPayload ?? null),
      { templateId: tpl.templateId, locale: tpl.locale, footerLines: tpl.footerLines },
      marked ? cancelledWord(tpl.locale) : null,
    );
    out.pdf = { ...pdf, legacyLive: true };
  }
  return ok(out);
}

interface LegacyDocRow {
  number: string | null;
  currency: string;
  issue_date: string | null;
  due_date: string | null;
  supply_date: string | null;
  subtotal_minor: number;
  tax_minor: number;
  total_minor: number;
  contact_id: string | null;
}

/** The template of a drawing; the columns are absent on a version 1 caller. */
type DrawTemplate = { templateId: string | null; locale: string; footerLines: readonly string[]; lineItemColumns?: readonly string[]; logo?: SheetLogo | null };

/** What a snapshot keeps of its template; the logo by its file, whose bytes never change and which `files_delete` keeps. */
const frozenTemplate = (t: ResolvedRenderTemplate): IssuedSnapshot['template'] => ({
  templateId: t.templateId,
  locale: t.locale,
  footerLines: [...t.footerLines],
  lineItemColumns: [...t.lineItemColumns],
  ...(t.logoFileId !== undefined ? { logoFileId: t.logoFileId } : {}),
});

/** A template with its logo read, ready to draw. */
export const withLogo = <T extends { logoFileId?: string }>(ctx: WorkspaceContext, t: T): T & { logo: SheetLogo | null } => ({ ...t, logo: readSheetLogo(ctx, t.logoFileId) });

/** A version 2 snapshot as the sheet's source. Pure. */
function snapshotSheetSource(snapshot: IssuedSnapshot & { sheet: SheetContent }, template: DrawTemplate, cancelled: boolean): SheetSource {
  const { head } = snapshot;
  return {
    kind: snapshot.type,
    draft: false,
    cancelled,
    number: head.number,
    issueDate: head.issueDate,
    dueDate: head.dueDate,
    validUntil: head.validUntil ?? null,
    supplyDate: head.supplyDate,
    currency: head.currency,
    subtotalMinor: head.subtotalMinor,
    taxMinor: head.taxMinor,
    totalMinor: head.totalMinor,
    vat: snapshot.vatByRate.map((v) => ({ ...v, kind: v.kind ?? 'none' })),
    creditedNumber: snapshot.creditedNumber ?? null,
    lines: snapshot.lines.map((l) => ({
      ...l,
      id: l.id ?? String(l.position),
      itemNumber: l.itemNumber ?? null,
      unit: l.unit ?? null,
      vatKind: l.vatKind ?? 'none',
      priceOpen: false,
      optional: l.optional ?? false,
    })),
    content: snapshot.sheet,
    creditor: snapshot.creditor,
    debtor: snapshot.debtor,
    footerLines: template.footerLines,
    columns: template.lineItemColumns ?? [],
    logo: template.logo ?? null,
  };
}

const hasSheet = (s: IssuedSnapshot): s is IssuedSnapshot & { sheet: SheetContent } => s.snapshotVersion >= 2 && s.sheet !== undefined;

/** The sheet of a version 2 snapshot with the one symbol of its stored payload, struck through once it is cancelled. Pure. */
function issuedSheet(snapshot: IssuedSnapshot & { sheet: SheetContent }, qrPayload: string | null, template: DrawTemplate, cancelled: boolean): { sheet: Sheet; qr: ReturnType<typeof qrGraphicFromPayload> } {
  if (cancelled) {
    const struck = qrPayload === null ? null : struckPaymentPart(qrPayload);
    const none = { payload: null, ops: null, unavailable: snapshot.type === 'invoice' ? { ...NOT_PAYABLE_ANY_MORE } : { ...NO_PAYMENT_PART_ON_CREDIT }, graphic: null, symbol: null };
    return { sheet: sheetOf(snapshotSheetSource(snapshot, template, true), struck, struck === null && snapshot.type === 'invoice' ? snapshot.qrUnavailable : null), qr: none };
  }
  const unavailable = snapshot.qrUnavailable ?? { code: 'unknown', detail: 'unknown' };
  const qr = qrPayload === null ? { payload: null, ops: null, unavailable, graphic: null, symbol: null } : qrGraphicFromPayload(qrPayload);
  const payment = qr.payload === null || qr.symbol === null ? null : paymentPartFromPayload(qr.payload, moduleRows(qr.symbol), snapshot.sheet.billingInfo === 'printed');
  // An invoice without a payment part says why; a Gutschrift never has one, and says nothing.
  return { sheet: sheetOf(snapshotSheetSource(snapshot, template, false), payment, payment === null && snapshot.type === 'invoice' ? (qr.unavailable ?? unavailable) : null), qr };
}

/** The file of a drawn sheet, with the one symbol and payload of its payment part. */
function sheetPdfOf({ sheet, qr }: ReturnType<typeof issuedSheet>): string {
  return sheetPdf(sheet, qr.payload !== null && qr.symbol !== null ? { graphic: qr.symbol, payload: qr.payload } : null, sheet.model.kind === 'invoice' ? qr.unavailable : null);
}

/**
 * Draw an issued document's PDF from its snapshot and stored payload alone. PURE: it takes no `ctx`, so it cannot reach
 * the store. A version 2 snapshot is drawn on the sheet (`./sheet/`); a version 1 snapshot keeps the drawing it was
 * issued with (`drawInvoicePdf`), byte for byte. `cancelled` marks it and leaves the payment part out (US-A11.23).
 */
export function renderIssuedPdf(snapshot: IssuedSnapshot, qrPayload: string | null, template: DrawTemplate, cancelled = false): InvoicePdf {
  if (!hasSheet(snapshot)) return cancelled ? drawInvoicePdf({ ...snapshot, qrUnavailable: { ...NOT_PAYABLE_ANY_MORE } }, null, template, cancelledWord(template.locale)) : drawInvoicePdf(snapshot, qrPayload, template);
  const drawn = issuedSheet(snapshot, qrPayload, template, cancelled);
  const { qr } = drawn;
  const pdf = sheetPdfOf(drawn);
  return {
    base64: Buffer.from(pdf, 'latin1').toString('base64'),
    byteLength: pdf.length,
    hasQrBill: qr.payload !== null,
    qrUnavailable: qr.unavailable,
    qrGraphic: qr.graphic,
    pdfaProfile: null,
    templateApplied: template.templateId,
    templateLocale: template.locale,
  };
}

/**
 * `document_sheet` (invoice build contract, section 3): the pages of a document's sheet as drawing ops, the same ones its
 * PDF draws. An issued invoice, an issued Gutschrift and a sent quote from their snapshot; a draft, a quote that was not
 * sent and an order from the live rows; a quote sent before its paper was frozen from them too, and it says so
 * (`not_frozen_at_send`); an invoice issued before the sheet existed answers no pages (`stored_drawing`): its paper is its PDF, unchanged. A read.
 *
 * `include: ['pdf']` adds the file of a sheet. A draft's is marked Entwurf on every page and can not be paid. A sent quote's is
 * drawn from what it froze. An issued invoice or Gutschrift has one file, the one it was issued with (`get_document`), never a second.
 */
export function documentSheet(ctx: WorkspaceContext, input: { documentId: string; include?: unknown }, amend: (s: IssuedSnapshot) => IssuedSnapshot = (s) => s): Result {
  if (typeof input.documentId !== 'string' || input.documentId === '') return err('invalid_input', { field: 'documentId' });
  const include = input.include ?? [];
  if (!Array.isArray(include) || include.some((x) => x !== 'pdf')) return err('invalid_input', { field: 'include', allowed: ['pdf'] });
  const doc = readSheetDocument(ctx, input.documentId);
  if (doc === undefined) return err('not_found', { documentId: input.documentId });
  const issuedFile = err('not_available', { documentId: doc.id, reason: 'read_the_issued_pdf', with: 'get_document' });
  const answer = (sheet: Sheet, source: 'draft' | 'live' | 'snapshot', qrUnavailable: { code: string; detail: string } | null): Result =>
    ok({
      documentId: doc.id,
      type: doc.type,
      number: doc.number,
      source,
      draft: sheet.model.draft,
      cancelled: sheet.model.cancelled,
      locale: sheet.model.locale,
      paymentPart: sheet.model.payment !== null,
      qrUnavailable: qrUnavailable === null ? null : { code: qrUnavailable.code, detail: qrUnavailable.detail },
      warnings: sheet.warnings,
      pageCount: sheet.pages.length,
      pages: sheet.pages,
      ...(include.length > 0 ? { pdf: source === 'snapshot' && doc.type !== 'quote' ? issuedFile : sheetFile(sheet, qrUnavailable) } : {}),
    });
  const draft = doc.status === 'draft' || doc.number === null;
  const cancelled = doc.status === 'cancelled';
  const storedDrawing = (paymentPart: boolean): Result =>
    ok({ documentId: doc.id, type: doc.type, number: doc.number, source: 'stored_drawing', draft: false, cancelled, locale: null, paymentPart, qrUnavailable: null, warnings: [], pageCount: 0, pages: [], ...(include.length > 0 ? { pdf: issuedFile } : {}) });

  if (doc.type === 'invoice' && !draft) {
    const served = issuedArtifacts(ctx, doc.id);
    if (!served.ok) return served;
    const { snapshot, qr } = amended(served as unknown as IssuedArtifacts, amend);
    if (snapshot === null || !hasSheet(snapshot)) return storedDrawing(qr !== null);
    const drawn = issuedSheet(snapshot, readSnapshotRow(ctx, doc.id)!.qr_payload, withLogo(ctx, snapshot.template), cancelled);
    return answer(drawn.sheet, 'snapshot', drawn.qr.unavailable);
  }
  if (doc.type === 'credit_note' && !draft) {
    const { snapshot } = amended({ snapshot: documentSnapshotOf(ctx, doc.id) }, amend);
    if (snapshot === undefined || !hasSheet(snapshot)) return storedDrawing(false);
    return erasedRefusal(ctx, doc.id) ?? answer(issuedSheet(snapshot, null, withLogo(ctx, snapshot.template), cancelled).sheet, 'snapshot', null);
  }

  const sentQuote = quoteWasSent(ctx, doc);
  if (sentQuote) {
    const snapshot = documentSnapshotOf(ctx, doc.id);
    if (snapshot !== undefined && hasSheet(snapshot)) return erasedRefusal(ctx, doc.id) ?? answer(issuedSheet(snapshot, null, withLogo(ctx, snapshot.template), cancelled).sheet, 'snapshot', null);
  }

  const source = liveSource(ctx, doc);
  if (doc.type !== 'invoice') {
    const sheet = sheetOf(source, null, null);
    return answer(sentQuote ? { ...sheet, warnings: [...sheet.warnings, { code: 'not_frozen_at_send' }] } : sheet, draft ? 'draft' : 'live', null);
  }

  // A draft invoice: the account and every check of its issue, shown struck through and never as something payable.
  const day = bookToday(ctx);
  const gap = (code: string, detail: string): Result => answer(sheetOf(source, null, { code, detail }), 'draft', { code, detail });
  if (!isQrCurrency(doc.currency)) return gap('unsupported_currency', `unsupported_currency: ${doc.currency}`);
  if (source.totalMinor <= 0) return gap('zero_total', 'zero_total: qr_bill_would_be_open_amount');
  const account = resolveCreditorAccount(ctx, doc.currency, day, getSetting(ctx, 'invoices.bank_account_by_currency'), getSetting(ctx, 'invoices.currency_account_fallback'), { documentId: doc.id });
  if ((account as { ok?: boolean }).ok === false) return gap(failureOf(account as Err).code, failureOf(account as Err).detail);
  const read = draftPaymentPartInput(ctx, doc.id, (account as ResolvedAccount).iban, { totalMinor: source.totalMinor, taxMinor: source.taxMinor, issueDate: day, dueDate: source.dueDate });
  if (!read.ok) return gap(failureOf(read).code, failureOf(read).detail);
  const p = read as unknown as { iban: string; creditor: QrStructuredAddress; debtor: QrStructuredAddress | null; currency: string; billingLeftOut: boolean };
  return answer(
    sheetOf(
      p.billingLeftOut ? { ...source, content: { ...source.content, billingInfo: 'left_out' } } : source,
      {
        modules: null,
        iban: maskedIban(p.iban),
        creditor: slipAddress(p.creditor),
        debtor: p.debtor === null ? null : slipAddress(p.debtor),
        reference: '',
        additional: [],
        procedures: [],
        currency: p.currency,
        amount: groupAmount((source.totalMinor / 100).toFixed(2)),
      },
      null,
    ),
    'draft',
    null,
  );
}

/** US-A10.34: a frozen document with the words `issuedDocumentEdit.ts` lays over it; what is stored is never touched. */
const amended = <T extends { snapshot: IssuedSnapshot | null | undefined }>(a: T, amend: (s: IssuedSnapshot) => IssuedSnapshot): T => (a.snapshot == null ? a : { ...a, snapshot: amend(a.snapshot) });
/** The file of a sheet drawn from live rows. It never holds a code: only an issue makes a payload. */
function sheetFile(sheet: Sheet, qrUnavailable: { code: string; detail: string } | null): { base64: string; byteLength: number; draft: boolean } {
  const bytes = Buffer.from(sheetPdf(sheet, null, sheet.model.kind === 'invoice' ? qrUnavailable : null), 'latin1');
  return { base64: bytes.toString('base64'), byteLength: bytes.length, draft: sheet.model.draft };
}

/** The live rows of a document that has no snapshot, with today's parties and its template (the default one on a draft). */
function liveSource(ctx: WorkspaceContext, doc: SheetDocumentRow): SheetSource {
  const kind = doc.type;
  const chosen = doc.status !== 'draft' ? undefined : defaultTemplateId(ctx, kind);
  const tpl = resolveRenderTemplate(ctx, { documentKind: kind, table: 'document', rowId: doc.id, ...(chosen !== undefined ? { templateId: chosen } : {}), contactId: doc.contact_id });
  const invoiceId = kind === 'credit_note' ? doc.credited_document_id : null;
  const frozen = invoiceId === null ? undefined : creditedSnapshotOf(ctx, invoiceId);
  const live = liveSheetSource(ctx, doc, { creditor: creditorBlock(ctx), debtor: debtorBlock(ctx, doc.contact_id) }, tpl, frozen !== undefined && hasSheet(frozen) ? frozen.sheet.locale : undefined);
  return frozen === undefined ? live : withCreditedInvoice(ctx, live, doc.id, frozen);
}

/** What the credited invoice froze, unless its debtor is erased: then the anonymised contact stands (C00), never the frozen name. */
function creditedSnapshotOf(ctx: WorkspaceContext, invoiceId: string): IssuedSnapshot | undefined {
  const frozen = documentSnapshotOf(ctx, invoiceId);
  return frozen === undefined || isContactErased(ctx, documentContactOf(ctx, invoiceId)) ? undefined : frozen;
}

/**
 * A Gutschrift corrects ONE invoice, so its draft and its own snapshot take what the invoice froze: the parties, the
 * language, whether source heads print, the units and item numbers. A later change of an address, an article or a setting
 * then makes no difference between the two papers.
 */
function withCreditedInvoice(ctx: WorkspaceContext, live: SheetSource, creditId: string, frozen: IssuedSnapshot): SheetSource {
  const parties = { creditor: frozen.creditor, debtor: frozen.debtor };
  if (!hasSheet(frozen)) return { ...live, ...parties };
  const credited = new Map(
    (ctx.store.db.prepare('SELECT id, credited_line_position, price_origin FROM document_line WHERE workspace_id = ? AND document_id = ?').all(ctx.workspaceId, creditId) as { id: string; credited_line_position: number | null; price_origin: string | null }[]).map(
      (l) => [l.id, { of: frozen.lines.find((f) => f.position === l.credited_line_position), origin: l.price_origin }] as const,
    ),
  );
  const { locale, sourceHeads, recipientCountry, senderCountry } = frozen.sheet;
  return {
    ...live,
    ...parties,
    // D04.3a: the discount stands on the credit as it stood on the invoice.
    content: { ...live.content, locale, sourceHeads, recipientCountry, senderCountry, ...(live.content.showDiscount !== undefined && frozen.sheet.showDiscount !== undefined ? { showDiscount: frozen.sheet.showDiscount } : {}) },
    lines: live.lines.map((l) => {
      const { of, origin } = credited.get(l.id) ?? {};
      if (of === undefined) return l;
      // An amount credit restates a share of the line as one piece (A13): the invoice's unit would be a false extent.
      const ofQuantity = creditsQuantity({ quantityMilli: l.quantityMilli, unitPriceMinor: l.unitPriceMinor, priceOrigin: origin }, of);
      return { ...l, itemNumber: of.itemNumber ?? null, unit: ofQuantity ? (of.unit ?? null) : null };
    }),
  };
}

/** A draft shows the template its issue would freeze: the kind's active default. */
function defaultTemplateId(ctx: WorkspaceContext, kind: string): string | undefined {
  return (ctx.store.db.prepare('SELECT id FROM document_template WHERE workspace_id = ? AND document_kind = ? AND is_default = 1 AND archived = 0').get(ctx.workspaceId, kind) as { id: string } | undefined)?.id;
}

/** The sheet's own words (title, reference, introduction, closing text, heads and texts) after the debtor's erasure: the places stay. */
const maskedContent = (sheet: SheetContent): SheetContent => ({
  ...sheet,
  title: null,
  reference: null,
  intro: null,
  outro: null,
  recipientCountry: null,
  parts: sheet.parts.map((p) => ({ ...p, body: null, label: null, sourceRef: null })),
});

/**
 * The `snapshot` field of `get_document` (A10 US-A10.6, C02 US-C02.7): what an issued invoice was issued with, or a sent
 * quote sent with, beside today's data. Null with `legacyLive: true` for one from before the freeze ("Stand heute"). After the debtor's erasure the
 * debtor block and the words written to the debtor are masked for every caller, the way C00 masks the contact; the creditor and the bank block are
 * the creditor's own data and stay.
 */
export function issuedSnapshotView(ctx: WorkspaceContext, documentId: string): { snapshot: IssuedSnapshot | null; legacyLive: boolean } {
  const snap = documentSnapshotOf(ctx, documentId);
  if (snap === undefined) return { snapshot: null, legacyLive: true };
  if (snap.debtor !== null && isContactErased(ctx, documentContactOf(ctx, documentId))) {
    return {
      snapshot: { ...snap, ...(snap.sheet !== undefined ? { sheet: maskedContent(snap.sheet) } : {}), debtor: { contactId: snap.debtor.contactId, name: 'Anonymisiert', street: null, buildingNo: null, postalCode: '', town: '', country: '', uid: null, ebillId: null, lang: null } },
      legacyLive: false,
    };
  }
  return { snapshot: snap, legacyLive: false };
}

export { isContactErased };
