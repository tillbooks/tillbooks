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
import { computeLineTax } from '../vat/applyVat.js';
import { getFileContent, storeIssuedPdf } from '../files/files.js';
import { resolveRenderTemplate } from '../customization/documentTemplates.js';
import type { DocumentRow } from './document.js';
import { lineSupplyDate } from './document.js';
import { cutoverAccount, resolveCreditorAccount, type ResolvedAccount } from './accountMapping.js';
import { buildQrrReference, buildScorReference, isQrCurrency } from './qrbill.js';
import type { QrBill, QrStructuredAddress, QrReferenceType } from './qrbill.js';
import { isQrIban } from '../setup/iban.js';
import { buildSwissQrCodeGraphic, SwissQrPayloadTooLongError } from './swiss-qr-graphic.js';
import { buildQrBillFromLiveRows, drawInvoicePdf } from './invoice.js';
import type { InvoicePdf } from './invoice.js';
import { documentContactOf, erasedRecordRefusal, isContactErased } from './erasure.js';

/** The shape version of `payload_json`; S2 reads only this shape (critic major 4). */
export const SNAPSHOT_VERSION = 1;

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
  type: 'invoice';
  locale: string;
  template: { templateId: string | null; locale: string; footerLines: readonly string[]; lineItemColumns: readonly string[] };
  head: {
    number: string;
    issueDate: string;
    dueDate: string | null;
    supplyDate: string | null;
    currency: string;
    subtotalMinor: number;
    taxMinor: number;
    totalMinor: number;
  };
  lines: SnapshotLine[];
  vatByRate: { rateBp: number; netMinor: number; taxMinor: number }[];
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

function readSnapshotRow(ctx: WorkspaceContext, documentId: string): SnapshotRow | undefined {
  return ctx.store.db
    .prepare('SELECT * FROM document_snapshot WHERE workspace_id = ? AND document_id = ?')
    .get(ctx.workspaceId, documentId) as SnapshotRow | undefined;
}

/** The frozen snapshot of an issued invoice, or undefined for a draft or a `legacy_live` invoice. */
export function documentSnapshotOf(ctx: WorkspaceContext, documentId: string): IssuedSnapshot | undefined {
  const row = readSnapshotRow(ctx, documentId);
  return row === undefined ? undefined : (JSON.parse(row.payload_json) as IssuedSnapshot);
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

/** Preflight codes that issue without a payment part under `allow` and refuse under `refuse` (US-A11.6). */
const PREFLIGHT_CODES = new Set([
  'needs_qr_iban',
  'needs_creditor_address',
  'needs_customer_address',
  'needs_customer',
  'qr_iban_chf_only',
  'invalid_qr_bill',
  'swiss_qr_payload_too_long',
]);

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

interface LineRow {
  position: number;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  supply_period_end: string | null;
}

function failureOf(result: Result): { code: string; detail: string } {
  const d = result as unknown as { error?: string; field?: string; reason?: string };
  const parts = [d.error ?? 'unknown'];
  if (typeof d.field === 'string') parts.push(d.field);
  if (typeof d.reason === 'string') parts.push(d.reason);
  return { code: d.error ?? 'unknown', detail: parts.join(': ') };
}

function snapshotLines(ctx: WorkspaceContext, doc: DocumentRow): { lines: SnapshotLine[]; vatByRate: IssuedSnapshot['vatByRate'] } {
  const rows = ctx.store.db
    .prepare('SELECT position, description, quantity_milli, unit_price_minor, line_total_minor, tax_code, supply_date, supply_period_end FROM document_line WHERE workspace_id = ? AND document_id = ? ORDER BY position')
    .all(ctx.workspaceId, doc.id) as LineRow[];
  const byRate = new Map<number, { netMinor: number; taxMinor: number }>();
  const lines = rows.map((l): SnapshotLine => {
    const computed = computeLineTax(ctx, {
      amountMinor: l.line_total_minor,
      amountIsGross: false,
      taxCode: l.tax_code,
      supplyDate: lineSupplyDate(l, doc),
    });
    let rateBp: number | null = null;
    let taxMinor: number | null = null;
    if (computed.ok) {
      rateBp = typeof computed.rateBp === 'number' ? computed.rateBp : null;
      taxMinor = typeof computed.taxMinor === 'number' ? computed.taxMinor : null;
      if (rateBp !== null && taxMinor !== null) {
        const pool = byRate.get(rateBp) ?? { netMinor: 0, taxMinor: 0 };
        pool.netMinor += typeof computed.netMinor === 'number' ? computed.netMinor : l.line_total_minor;
        pool.taxMinor += taxMinor;
        byRate.set(rateBp, pool);
      }
    }
    return {
      position: l.position,
      description: l.description,
      quantityMilli: l.quantity_milli,
      unitPriceMinor: l.unit_price_minor,
      lineTotalMinor: l.line_total_minor,
      taxCode: l.tax_code,
      rateBp,
      taxMinor,
      supplyDate: l.supply_date,
      supplyPeriodEnd: l.supply_period_end ?? null,
    };
  });
  const vatByRate = [...byRate.entries()].sort((a, b) => a[0] - b[0]).map(([rateBp, v]) => ({ rateBp, ...v }));
  return { lines, vatByRate };
}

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
 * whole issue rolls back) or `ok`.
 */
export function writeIssuedArtifacts(ctx: WorkspaceContext, doc: DocumentRow): Result {
  if (doc.type !== 'invoice') return ok({});
  if (hasDocumentSnapshot(ctx, doc.id)) return ok({});
  if (doc.number === null || doc.issue_date === null) return err('invalid_state', { documentId: doc.id, reason: 'not_issued' });
  const number = doc.number;
  const issueDate = doc.issue_date;

  // 1. The account, once. An explicitly chosen account that fails refuses under both values (major 8).
  const account = resolveCreditorAccount(ctx, doc.currency, issueDate, getSetting(ctx, 'invoices.bank_account_by_currency'), getSetting(ctx, 'invoices.currency_account_fallback'));
  if ((account as { ok?: boolean }).ok === false) return account as Err;
  const resolved = account as ResolvedAccount;

  // 2. The payload, once. A currency the QR-bill cannot carry and a zero total issue without a payment part
  // under both values (US-A11.3, US-A11.7); every other failure is the preflight of US-A11.6.
  let bill: QrBill | null = null;
  let qrCreditor: QrStructuredAddress | null = null;
  let unavailable: { code: string; detail: string } | null = null;
  let failure: Record<string, unknown> = {};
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
  const { lines, vatByRate } = snapshotLines(ctx, doc);
  const iban = resolved.iban ?? '';
  const snapshot: IssuedSnapshot = {
    snapshotVersion: SNAPSHOT_VERSION,
    documentId: doc.id,
    type: 'invoice',
    locale: tpl.locale,
    template: { templateId: tpl.templateId, locale: tpl.locale, footerLines: [...tpl.footerLines], lineItemColumns: [...tpl.lineItemColumns] },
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
    lines,
    vatByRate,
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
  };
  const qrPayload = bill?.swissQrPayload ?? null;

  // 4. The PDF, once, from the snapshot object, linked to the invoice in this transaction.
  let stored: { fileId: string; sha256: string } | null = null;
  if (getSetting(ctx, 'documents.archive_pdf') !== false) {
    const pdf = drawInvoicePdf(snapshot, qrPayload, snapshot.template);
    stored = storeIssuedPdf(ctx, {
      documentId: doc.id,
      bytes: Buffer.from(pdf.base64, 'base64'),
      filename: `Rechnung-${number}.pdf`,
      title: `Rechnung ${number}`,
    });
  }

  // 5. The one INSERT.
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
        doc.id,
        SNAPSHOT_VERSION,
        JSON.stringify(snapshot),
        bill?.reference ?? null,
        buildQrrReference(number),
        buildScorReference(number),
        qrPayload,
        stored?.fileId ?? null,
        stored?.sha256 ?? null,
        ctx.clock.now(),
      );
  } catch (e) {
    if (e instanceof Error && /UNIQUE constraint failed: document_snapshot\.workspace_id, document_snapshot\.qr_reference/.test(e.message)) {
      return err('invalid_state', { documentId: doc.id, reason: 'qr_reference_in_use' });
    }
    throw e;
  }
  return ok({});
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
 */
export function issuedArtifacts(
  ctx: WorkspaceContext,
  documentId: string,
  opts: { withPdf?: boolean; templateId?: string } = {},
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
  if (row === undefined) return legacyLive(ctx, documentId, opts);

  if (isContactErased(ctx, documentContactOf(ctx, documentId))) {
    const refused = erasedRecordRefusal(ctx, documentId);
    if (refused !== null) return refused as Result<IssuedArtifacts>;
  }
  const snapshot = JSON.parse(row.payload_json) as IssuedSnapshot;
  const qr: QrBill | null =
    row.qr_payload === null || snapshot.bank === null
      ? null
      : { swissQrPayload: row.qr_payload, referenceType: snapshot.bank.referenceType, reference: snapshot.bank.reference, igVersion: '2.3' };
  const out: IssuedArtifacts = { source: 'snapshot', legacyLive: false, snapshot, qr, qrUnavailable: snapshot.qrUnavailable };
  if (opts.withPdf === true) {
    if (opts.templateId !== undefined) {
      const tpl = resolveRenderTemplate(ctx, { documentKind: 'invoice', templateId: opts.templateId, contactId: null, locale: snapshot.locale });      out.pdf = { ...renderIssuedPdf(snapshot, row.qr_payload, { templateId: tpl.templateId, locale: snapshot.locale, footerLines: tpl.footerLines }), rerendered: true };
    } else if (row.stored_file_id !== null) {
      const content = getFileContent(ctx, { fileId: row.stored_file_id });
      if (!content.ok) return content as Result<IssuedArtifacts>;
      const c = content as unknown as { contentBase64: string; sha256: string };
      if (c.sha256 !== row.pdf_sha256) return err('integrity_mismatch', { documentId, fileId: row.stored_file_id, expected: row.pdf_sha256, actual: c.sha256 }) as Result<IssuedArtifacts>;
      const drawn = renderIssuedPdf(snapshot, row.qr_payload, snapshot.template);
      out.pdf = { ...drawn, base64: c.contentBase64, byteLength: Buffer.from(c.contentBase64, 'base64').byteLength, stored: true, storedFileId: row.stored_file_id };
    } else {
      out.pdf = renderIssuedPdf(snapshot, row.qr_payload, snapshot.template);
    }
  }
  return ok(out);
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
function legacyLive(ctx: WorkspaceContext, documentId: string, opts: { withPdf?: boolean; templateId?: string }): Result {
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
  );
  const built: Result =
    (account as { ok?: boolean }).ok === false ? (account as Err) : buildQrBillFromLiveRows(ctx, documentId, { iban: (account as ResolvedAccount).iban });
  const qr = built.ok ? (built as unknown as { qr: QrBill }).qr : null;
  const out: IssuedArtifacts = { source: 'legacy_live', legacyLive: true, snapshot: null, qr, qrUnavailable: built.ok ? null : failureOf(built) };
  if (!built.ok) (out as IssuedArtifacts & { qrError?: Result }).qrError = built;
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
    const pdf = drawInvoicePdf({ head, qrUnavailable: out.qrUnavailable }, qr?.swissQrPayload ?? null, {
      templateId: tpl.templateId,
      locale: tpl.locale,
      footerLines: tpl.footerLines,
    });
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

/**
 * Draw an issued invoice's PDF from its snapshot and stored payload alone. PURE: it takes no `ctx`, so it
 * cannot reach the store. The one layout every invoice PDF is drawn with (the shared `drawInvoicePdf`).
 */
export function renderIssuedPdf(
  snapshot: IssuedSnapshot,
  qrPayload: string | null,
  template: { templateId: string | null; locale: string; footerLines: readonly string[] },
): InvoicePdf {
  return drawInvoicePdf(snapshot, qrPayload, template);
}

/**
 * The `snapshot` field of `get_document` (A10 US-A10.6): what an issued invoice was issued with, beside today's
 * data. Null with `legacyLive: true` for one issued before S1a ("Stand heute"). After the debtor's erasure the
 * debtor block is masked for every caller, the way C00 masks the contact; the creditor and the bank block are
 * the creditor's own data and stay.
 */
export function issuedSnapshotView(ctx: WorkspaceContext, documentId: string): { snapshot: IssuedSnapshot | null; legacyLive: boolean } {
  const snap = documentSnapshotOf(ctx, documentId);
  if (snap === undefined) return { snapshot: null, legacyLive: true };
  if (snap.debtor !== null && isContactErased(ctx, documentContactOf(ctx, documentId))) {
    return {
      snapshot: { ...snap, debtor: { contactId: snap.debtor.contactId, name: 'Anonymisiert', street: null, buildingNo: null, postalCode: '', town: '', country: '', uid: null, ebillId: null, lang: null } },
      legacyLive: false,
    };
  }
  return { snapshot: snap, legacyLive: false };
}

export { isContactErased };
