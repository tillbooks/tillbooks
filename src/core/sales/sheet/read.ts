/**
 * What a document's sheet says, read from the store: the block an issue freezes (`sheetContentOf`, `sheetLinesOf`, run by
 * `writeIssuedArtifacts` in the issue transaction) and the live sheet of a draft or of a document without a snapshot.
 * §H-TENANT: every query carries `workspace_id`. Reads only.
 */
import type { WorkspaceContext } from '../../context.js';
import { settingDef } from '../../settings/registry.js';
import { getSetting } from '../../settings/settings.js';
import { documentDueDate } from '../../setup/paymentTerms.js';
import { computeLineTax } from '../../vat/applyVat.js';
import { bookToday } from '../documentNumbering.js';
import { readDocumentParts } from '../documentParts.js';
import { customerLocale } from '../orderTexts.js';
import { lineSupplyDate } from '../supplyDate.js';
import { plannedVatTraces } from '../invoice.js';
import { creditNoteVatTraces, takenOverIssueRefusal } from '../creditNote.js';
import type { DocumentRow } from '../document.js';
import { postedVatTraces, vatRowsOf, vatStatementOf } from '../vatRows.js';
import type { VatRow } from '../vatRows.js';
import { paperDiscountOf } from '../discountOnPaper.js';
import { showDiscountOf, type DiscountColumns } from '../lineDiscount.js';
import type { SheetContent, SheetLineFacts, SheetLogo, SheetSource } from './content.js';
import { readImage } from './image.js';
import type { SheetKind, SheetLocale } from './model.js';

/** `document` as stored. */
export interface SheetDocumentRow {
  id: string;
  type: string;
  number: string | null;
  status: string;
  contact_id: string | null;
  currency: string;
  subtotal_minor: number;
  tax_minor: number;
  total_minor: number;
  issue_date: string | null;
  due_date: string | null;
  supply_date: string | null;
  valid_until?: string | null;
  payment_terms_days?: number | null;
  payment_terms_rule?: string | null;
  credited_document_id: string | null;
  intro?: string | null;
  outro?: string | null;
  title?: string | null;
  customer_reference?: string | null;
  posted_entry_id?: string | null;
}

interface SheetLineRecord extends DiscountColumns {
  id: string;
  position: number;
  item_id: string | null;
  description: string | null;
  quantity_milli: number;
  unit_price_minor: number;
  line_total_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  supply_period_end: string | null;
  optional?: number;
  price_open?: number;
  unit?: string | null;
  item_unit: string | null;
  item_sku: string | null;
}

export function readSheetDocument(ctx: WorkspaceContext, documentId: string): SheetDocumentRow | undefined {
  return ctx.store.db.prepare('SELECT * FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as SheetDocumentRow | undefined;
}

/**
 * `billing.source_head` (unit 2 of the invoice build registers it, default `on`): do the heads of the sources print?
 * Read in this one place; a build without the key prints them.
 */
export function sourceHeadsPrint(ctx: WorkspaceContext): boolean {
  return settingDef('billing.source_head') === undefined || getSetting(ctx, 'billing.source_head') !== 'off';
}

/** A country in the sheet's language, for an address outside Switzerland. An unknown code stands as it is. */
function countryLine(code: string | null | undefined, locale: SheetLocale): string | null {
  const c = (code ?? '').trim().toUpperCase();
  if (c === '' || c === 'CH') return null;
  if (!/^[A-Z]{2}$/.test(c)) return c;
  return new Intl.DisplayNames([locale === 'en' ? 'en-GB' : locale], { type: 'region' }).of(c) ?? c;
}

/**
 * The last logos decoded, by the hash of their bytes: a large PNG takes about a second, and every paper of a book draws the
 * same one. Asked only after the workspace's own file row was read, so no workspace reaches a file through it.
 */
const DECODED = new Map<string, ReturnType<typeof readImage>>();
const DECODED_KEPT = 4;
function decodedLogo(sha256: string, content: Uint8Array): ReturnType<typeof readImage> {
  const image = DECODED.get(sha256) ?? readImage(Buffer.from(content));
  DECODED.delete(sha256);
  DECODED.set(sha256, image);
  if (DECODED.size > DECODED_KEPT) DECODED.delete(DECODED.keys().next().value!);
  return image;
}

/** The logo of a template, read from its stored file; null without one. A file that is gone is a named problem, never a refusal. */
export function readSheetLogo(ctx: WorkspaceContext, fileId: string | undefined): SheetLogo | null {
  if (fileId === undefined) return null;
  const row = ctx.store.db
    .prepare('SELECT f.storage_ref, b.content FROM stored_file f JOIN stored_file_blob b ON b.workspace_id = f.workspace_id AND b.sha256 = f.storage_ref WHERE f.workspace_id = ? AND f.id = ?')
    .get(ctx.workspaceId, fileId) as { storage_ref: string; content: Uint8Array } | undefined;
  return { fileId, image: row === undefined ? { problem: 'file_missing' } : decodedLogo(row.storage_ref, row.content) };
}

/** Everything the paper says beyond the head, the lines and the parties. Hidden parts are not part of it. */
export function sheetContentOf(ctx: WorkspaceContext, doc: SheetDocumentRow, lines: readonly SheetLineFacts[]): SheetContent {
  const locale = customerLocale(ctx, doc.contact_id, 'invoice');
  const contact =
    doc.contact_id === null
      ? undefined
      : (ctx.store.db.prepare('SELECT address_country FROM contact WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, doc.contact_id) as { address_country: string | null } | undefined);
  const ws = ctx.store.db.prepare('SELECT creditor_address FROM workspace WHERE id = ?').get(ctx.workspaceId) as { creditor_address: string | null } | undefined;
  const sender = ws?.creditor_address === null || ws === undefined ? null : ((JSON.parse(ws.creditor_address) as { country?: string }).country ?? null);
  return {
    locale,
    title: doc.title ?? null,
    reference: doc.customer_reference ?? null,
    intro: doc.intro ?? null,
    outro: doc.outro ?? null,
    recipientCountry: countryLine(contact?.address_country, locale),
    senderCountry: countryLine(sender, locale),
    sourceHeads: sourceHeadsPrint(ctx),
    billingInfo: getSetting(ctx, 'invoices.print_billing_info') === 'on' ? 'printed' : 'code',
    parts: readDocumentParts(ctx, doc.id)
      .filter((p) => !p.hidden)
      .map((p) => ({ id: p.id, kind: p.kind, zone: p.place, afterLineId: p.afterLineId, body: p.body, label: p.label, sourceKind: p.sourceKind, sourceRef: p.sourceRef, bound: p.bound })),
    ...(lines.some((l) => l.discount !== undefined) ? { showDiscount: showDiscountOf(ctx) } : {}),
  };
}

/** The lines with the VAT each was priced at, their unit and item number as of now. */
export function sheetLinesOf(ctx: WorkspaceContext, doc: Pick<SheetDocumentRow, 'id' | 'supply_date'>): (SheetLineFacts & { itemId: string | null })[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT l.*, i.unit AS item_unit, i.item_sku AS item_sku FROM document_line l
         LEFT JOIN item i ON i.workspace_id = l.workspace_id AND i.id = l.item_id
        WHERE l.workspace_id = ? AND l.document_id = ? ORDER BY l.position, l.rowid`,
    )
    .all(ctx.workspaceId, doc.id) as SheetLineRecord[];
  return rows.map((l) => {
    const supplyDate = lineSupplyDate(l, doc);
    const discount = paperDiscountOf(l, l.quantity_milli, l.unit_price_minor, l.line_total_minor);
    const tax = computeLineTax(ctx, { amountMinor: l.line_total_minor, amountIsGross: false, taxCode: l.tax_code, supplyDate });
    return {
      id: l.id,
      itemId: l.item_id,
      position: l.position,
      description: l.description,
      itemNumber: l.item_sku,
      quantityMilli: l.quantity_milli,
      unit: l.unit ?? l.item_unit,
      unitPriceMinor: l.unit_price_minor,
      priceOpen: l.price_open === 1,
      lineTotalMinor: l.line_total_minor,
      taxCode: l.tax_code,
      rateBp: tax.ok && typeof tax.rateBp === 'number' ? tax.rateBp : null,
      taxMinor: tax.ok && typeof tax.taxMinor === 'number' ? tax.taxMinor : null,
      vatKind: vatStatementOf(ctx, l.tax_code, supplyDate).kind,
      supplyDate: l.supply_date,
      supplyPeriodEnd: l.supply_period_end ?? null,
      optional: l.optional === 1,
      ...(discount !== undefined ? { discount } : {}),
    };
  });
}

/** The date a draft would fall due on, by the rule its issue applies (`issueDueDate` in ../document.ts, D163). */
function draftDueDate(ctx: WorkspaceContext, doc: SheetDocumentRow, day: string): string | null {
  if (doc.type !== 'invoice' || (doc.due_date !== null && doc.due_date !== '')) return doc.due_date;
  return documentDueDate(ctx, doc, day);
}

/**
 * Base and tax per rate: what the document's own entry stamped, or, before there is one, what the calculation of its issue
 * gives (a quote and an order: the one of the invoice they become). Never worked out here. `ownWords`: see `vatStatementOf`.
 */
export function documentVat(ctx: WorkspaceContext, doc: SheetDocumentRow, lines: readonly (SheetLineFacts & { itemId: string | null })[], ownWords: string): VatRow[] {
  const counted = lines.filter((l) => !l.optional);
  const netMinor = counted.reduce((n, l) => n + l.lineTotalMinor, 0);
  const credit = doc.type === 'credit_note';
  if (doc.posted_entry_id != null) return vatRowsOf(ctx, postedVatTraces(ctx, doc.posted_entry_id, credit ? -1 : 1), netMinor, ownWords);
  const planned = credit ? creditNoteVatTraces(ctx, doc as unknown as DocumentRow) : null;
  return vatRowsOf(ctx, planned ?? plannedVatTraces(ctx, counted.map((l) => ({ itemId: l.itemId, netMinor: l.lineTotalMinor, taxCode: l.taxCode, supplyDate: l.supplyDate ?? doc.supply_date }))), netMinor, ownWords);
}

/**
 * The live rows of a document as the sheet's source: a draft dated today, a quote, an order, or a Gutschrift in its issue.
 * `paperLocale`: the language of the paper where it is not the contact's own of today (a Gutschrift speaks its invoice's).
 */
export function liveSheetSource(
  ctx: WorkspaceContext,
  doc: SheetDocumentRow,
  parties: Pick<SheetSource, 'creditor' | 'debtor'>,
  template: { footerLines: readonly string[]; lineItemColumns: readonly string[]; logoFileId?: string },
  paperLocale?: SheetLocale,
): SheetSource {
  const draft = doc.status === 'draft' || doc.number === null;
  const day = doc.issue_date ?? bookToday(ctx);
  const credited =
    doc.credited_document_id === null
      ? undefined
      : (ctx.store.db.prepare('SELECT number FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, doc.credited_document_id) as { number: string | null } | undefined);
  const lines = sheetLinesOf(ctx, doc);
  // Tax is stored when it is booked (A11, A13). A draft, and a quote or an order at every status, stores its net alone:
  // the sheet adds what an issue would book.
  const unbooked = draft || (doc.type !== 'invoice' && doc.type !== 'credit_note');
  const content = sheetContentOf(ctx, doc, lines);
  const vat = documentVat(ctx, doc, lines, paperLocale ?? content.locale);
  const taxMinor = unbooked ? vat.reduce((n, v) => n + v.taxMinor, 0) : doc.tax_minor;
  const issueRefusal = draft && doc.type === 'credit_note' ? takenOverIssueRefusal(ctx, doc as unknown as DocumentRow) : null;
  return {
    ...(issueRefusal === null ? {} : { issueRefusal: { ...issueRefusal } }),
    kind: doc.type as SheetKind,
    draft,
    cancelled: doc.status === 'cancelled',
    number: doc.number,
    issueDate: day,
    dueDate: draft ? draftDueDate(ctx, doc, day) : doc.due_date,
    validUntil: doc.type === 'quote' ? (doc.valid_until ?? null) : null,
    supplyDate: doc.supply_date,
    currency: doc.currency,
    subtotalMinor: doc.subtotal_minor,
    taxMinor,
    totalMinor: unbooked ? doc.subtotal_minor + taxMinor : doc.total_minor,
    vat,
    creditedNumber: credited?.number ?? null,
    lines,
    content,
    ...parties,
    footerLines: template.footerLines,
    columns: template.lineItemColumns,
    logo: readSheetLogo(ctx, template.logoFileId),
  };
}
