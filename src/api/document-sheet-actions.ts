/**
 * `document_sheet` (invoice build contract 22.12.2026, section 3): the pages of a document as drawing ops, defined here
 * and spread into `ACTIONS` as one line (the `numberRangesActions` precedent). A read: the Studio draws its answer as
 * SVG, the PDF draws the same ops, and no other code lays out a sheet.
 *
 * The helpers arrive as a parameter rather than an import, so the module graph stays acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { SHEET_VERSIONS, documentSheetVersion } from '../core/sales/issuedDocumentEdit.js';
import type { ActionKind } from './actionKind.js';

export interface DocumentSheetActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
}

export function documentSheetActions(h: DocumentSheetActionHelpers): readonly ActionDef[] {
  const { ctxAction } = h;
  /** US-A10.34: which paper of an issued invoice or credit note. */
  const version = { type: 'string', enum: [...SHEET_VERSIONS], description: 'issued (default) or current: with the title and the reference as changed after the issue, marked with that day' };
  const ctxSchema = (props: Record<string, unknown>, required: string[]): JsonSchema => h.ctxSchema({ ...props, version }, required);
  return [
    ctxAction(
      'document_sheet',
      'read',
      'Read how an invoice, quote, order or credit note looks on paper, page by page, without a PDF: pages[] with drawing ops in points from the top left (text, rule, image for the template logo by its fileId, payment_part, watermark), the same ones the PDF draws, so a caller sees where every line, text, page break, Übertrag and total stands (each text carries ref: the line or part it belongs to). A draft shows the sheet its issue would print, marked Entwurf, with a payment part that has no code, no reference and a masked IBAN: it can not be scanned or paid. A cancelled document answers cancelled true and is marked Storniert, a cancelled invoice with its payment part struck through as on a draft. An issued invoice is drawn from what it froze at issue; one issued before the sheet existed answers source stored_drawing and no pages (read its PDF with get_document include pdf). A quote is drawn from what it froze as it was sent; one sent before quotes froze their paper answers source live, today\'s data, with the warning not_frozen_at_send. warnings names what the paper lacks: vat_number_missing, supplier_address_missing, recipient_missing, recipient_address_missing, price_open, characters_not_printable, logo_not_drawable (with reason), not_frozen_at_send. qrUnavailable names why an invoice has no payment part. include pdf adds the file of a draft (marked Entwurf on every page), a quote (a sent one from what it froze) or an order as base64; an issued invoice or credit note answers not_available there: its one file is get_document include pdf.',
      ctxSchema({ documentId: { type: 'string', description: 'The document to lay out.' }, include: { type: 'array', items: { type: 'string', enum: ['pdf'] }, description: "['pdf'] adds the file." } }, ['documentId']),
      (ctx, input) => documentSheetVersion(ctx, input),
    ),
  ];
}
