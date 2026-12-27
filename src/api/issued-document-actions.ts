/**
 * A10 US-A10.34: `issued_document_edit`, the one verb that changes a word of an issued document, defined here and spread
 * into `ACTIONS` as one line (the `documentEditActions` precedent). What it may change is `ISSUED_CHANGE_FIELDS`.
 */
import type { ActionDef } from './registry.js';
import type { DocumentEditActionHelpers } from './document-edit-actions.js';
import { editIssuedDocument } from '../core/sales/issuedDocumentEdit.js';

export function issuedDocumentActions(h: Pick<DocumentEditActionHelpers, 'ctxAction' | 'ctxSchema' | 'STR'>): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR } = h;
  const TEXT = { type: ['string', 'null'], description: 'null or an empty text: none' } as const;
  return [
    ctxAction(
      'issued_document_edit',
      'write:reversible:internal',
      "Berichtige Kundenreferenz, Titel oder interne Notiz einer ausgestellten Rechnung oder Gutschrift (US-A10.34): the customer's reference, the title and the internal note of an ISSUED invoice or credit note, and nothing else; everything the books and the VAT read is corrected with create_credit_note or a cancellation. Works only while documents.edit_after_issue is on (off by default). What was issued never changes: the entry, the snapshot, the stored PDF, the QR code. Each changed word is one row with old and new value, who, when and reason. get_document answers the current words and, under afterIssue, the issued ones with every change; the paper stays as issued, document_sheet with version current and get_document include pdf_current draw it with the change and the day of it. Answers the document with changed (empty: it already said so, nothing written). Refused: setting_off, field_fixed_at_issue (names the field), not_issued (a draft: use document_edit), document_cancelled, not_available (a quote or an order, or a customer who was erased). Posts nothing.",
      ctxSchema(
        {
          documentId: STR,
          fields: { type: 'object', properties: { reference: { ...TEXT, description: "the customer's reference («Ihre Referenz»); null or an empty text: none" }, title: TEXT, notes: { ...TEXT, description: 'the internal note; prints nowhere' } } },
          reason: { type: ['string', 'null'], description: 'why, kept with the change' },
          idempotencyKey: STR,
        },
        ['documentId', 'fields'],
      ),
      (ctx, input) => editIssuedDocument(ctx, input),
    ),
  ];
}
