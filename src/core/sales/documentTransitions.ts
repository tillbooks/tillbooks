/**
 * THE A10 DOCUMENT TRANSITION TABLE, in a leaf module (K6, G24 US-G24.18) so the one status door
 * (`src/core/customization/process/statusDoor.ts`) can check a document move against it without importing the whole
 * document engine. Moved here from `document.ts` unchanged: not one edge added or removed.
 */
import type { DocumentStatus, DocumentType } from './document.js';

/**
 * The per-type guard table (the P7 graph, spec §4). `assertTransition` rejects any `(from,to)` pair
 * not listed here with P9 `illegal_transition`. This IS Pattern P7: an automation rule may react to a
 * transition or invoke one, but nothing may add a status, a type, or fork the machine. New document
 * KINDS register here as a reviewed foundation extension, never a per-workspace customization.
 *
 * Payment states (`partially_paid`, `settled`) are reached through A14's payment allocation, not a
 * bare `transition_document` call, so they are NOT caller-invokable targets here (A14 extends the
 * table when it lands). `converted` is reached through `convertDocument`, not `transitionDocument`.
 * Since D78 an invoice also reaches `settled` when its payments PLUS issued credit notes cover it
 * exactly (and walks back out when a covering credit is cancelled): still A14's derivation, called
 * from the credit-note transition below, never a caller-invokable edge.
 */
export const DOCUMENT_TRANSITIONS: Record<DocumentType, Partial<Record<DocumentStatus, readonly DocumentStatus[]>>> = {
  quote: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['accepted', 'declined', 'expired', 'superseded', 'cancelled'],
    declined: ['superseded'],
    expired: ['superseded'],
  },
  order: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['confirmed', 'cancelled'],
  },
  invoice: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['cancelled'],
    partially_paid: ['cancelled'],
  },
  credit_note: {
    draft: ['issued', 'cancelled'],
    issued: ['sent', 'cancelled'],
    sent: ['cancelled'],
    partially_paid: ['cancelled'],
  },
};

/** The statuses a `transition_document` call may move a document of `type` to from `from` (the caller-invokable edges). */
export function allowedDocumentMoves(type: string, from: string): readonly string[] {
  return (DOCUMENT_TRANSITIONS as Record<string, Partial<Record<string, readonly string[]>>>)[type]?.[from] ?? [];
}
