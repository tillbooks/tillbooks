/**
 * Where the receipts of a booking hang: on the booking itself, or on the record it was made from (the bill, the bank
 * line, the claim). The engine counts all of them (`src/core/files/entryReceipts.ts`), so a panel that shows a count
 * opens the same places: `get_entry` names them (`receiptRecords`), as far as this seat may read them.
 */
import type { TillClient } from './client';
import { isErr } from './client';

export interface ReceiptPlace {
  readonly kind: string;
  readonly id: string;
}

/** No other place: one array, so an effect that depends on it does not run again on every render. */
export const NO_PLACES: readonly ReceiptPlace[] = [];

/** The places a `get_entry` answer names. */
export function receiptPlacesIn(body: unknown): readonly ReceiptPlace[] {
  const named: unknown = (body as { receiptRecords?: unknown }).receiptRecords;
  return Array.isArray(named) && named.length > 0 ? (named as readonly ReceiptPlace[]) : NO_PLACES;
}

/** The files on these places, each once. A place this seat may not read keeps its files to itself; the others still show. */
export async function receiptFilesAt(client: TillClient, workspaceId: string, places: readonly ReceiptPlace[]): Promise<{ fileId: string; filename: string }[]> {
  const distinct = [...new Map(places.map((p) => [`${p.kind}:${p.id}`, p])).values()];
  const answers = await Promise.all(distinct.map((p) => client.call('files_list_linked', { workspaceId, entityKind: p.kind, entityId: p.id })));
  const found = new Map<string, { fileId: string; filename: string }>();
  for (const { body } of answers) {
    const raw: unknown = isErr(body) ? [] : (body as unknown as { files?: unknown }).files;
    for (const f of Array.isArray(raw) ? (raw as unknown[]) : []) {
      const r = typeof f === 'object' && f !== null ? (f as Record<string, unknown>) : null;
      if (r !== null && typeof r.id === 'string') found.set(r.id, { fileId: r.id, filename: typeof r.filename === 'string' ? r.filename : '' });
    }
  }
  return [...found.values()];
}
