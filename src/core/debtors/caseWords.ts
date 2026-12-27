/**
 * D344 part 2: the words somebody typed beside an invoice (why more time, what was held back, why a reminder was
 * changed) can name the customer, and their tables are append-only. After the customer is erased they are served like
 * the retained letter itself: to a person holding `export`, to nobody else (`erasedRecordRefusal`).
 */

import type { WorkspaceContext } from '../context.js';
import { documentContactOf, erasedRecordRefusal, isContactErased } from '../sales/erasure.js';

/** A reader of such words: gives them back, or null for an erased customer's. One look per invoice. */
export function caseWords(ctx: WorkspaceContext): (documentId: string, words: string | null) => string | null {
  const withheld = new Map<string, boolean>();
  return (documentId, words) => {
    if (words === null) return null;
    let out = withheld.get(documentId);
    if (out === undefined) {
      out = isContactErased(ctx, documentContactOf(ctx, documentId)) && erasedRecordRefusal(ctx, documentId) !== null;
      withheld.set(documentId, out);
    }
    return out ? null : words;
  };
}
