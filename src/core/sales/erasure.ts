/**
 * Verkauf S1a (D232, A10 US-A10.6): IS THE DEBTOR OF A RETAINED RECORD ERASED, and may this caller still read
 * it. A leaf module (raw SQL and the seat rule only), so the issued-artifacts chokepoint and E00's
 * `fileContentRefusal` ask the same question without an import cycle.
 *
 * "Erased" is read from the CURRENT contact of the document, followed along its merge chain to the survivor
 * (critic minor 13): `contacts_anonymise` erases the survivor and its tombstones together. The erasure leaves a
 * chain row (`contact_anonymise` in the audit log) and the C00 sentinel row (the name `Anonymisiert` with every
 * address and the email cleared); either one is the fact.
 *
 * The retained record (OR 958f) is served after an erasure only to a PERSON holding `export` (the A24
 * compliance capability): the bytes carry the erased name and address, and the one legitimate later reader is
 * the auditor. Every agent seat, the portal and every other caller get `permission_denied`.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { isGovernedSeat } from '../access/capability.js';

/** C00's anonymised name (`contactMerge.ts`); read here as data, never written. */
export const ANONYMISED_NAME = 'Anonymisiert';

interface ContactTrail {
  id: string;
  name: string;
  email: string | null;
  address_street: string | null;
  address_city: string | null;
  address_zip: string | null;
  merged_into_id: string | null;
}

/** The survivor at the end of a merge chain (bounded, so a malformed cycle cannot loop). */
export function survivorOf(ctx: WorkspaceContext, contactId: string): ContactTrail | undefined {
  let id: string | null = contactId;
  let row: ContactTrail | undefined;
  for (let hop = 0; id !== null && hop < 16; hop += 1) {
    row = ctx.store.db
      .prepare('SELECT id, name, email, address_street, address_city, address_zip, merged_into_id FROM contact WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, id) as ContactTrail | undefined;
    if (row === undefined) return undefined;
    id = row.merged_into_id;
  }
  return row;
}

/** True when the contact (or the survivor it was merged into) was erased, by the act or by the shape of the row. */
export function isContactErased(ctx: WorkspaceContext, contactId: string | null): boolean {
  if (contactId === null) return false;
  const survivor = survivorOf(ctx, contactId);
  if (survivor === undefined) return false;
  const sentinel =
    survivor.name === ANONYMISED_NAME &&
    survivor.email === null &&
    survivor.address_street === null &&
    survivor.address_city === null &&
    survivor.address_zip === null;
  return sentinel || erasedByAct(ctx, contactId, survivor.id);
}

/** True when the act of an erasure stands in the audit log: a contact somebody only named «Anonymisiert» stays editable. */
export function wasContactErased(ctx: WorkspaceContext, contactId: string): boolean {
  const survivor = survivorOf(ctx, contactId);
  return survivor !== undefined && erasedByAct(ctx, contactId, survivor.id);
}

function erasedByAct(ctx: WorkspaceContext, contactId: string, survivorId: string): boolean {
  const chain = ctx.store.db
    .prepare(
      "SELECT 1 FROM audit_log WHERE workspace_id = ? AND entity_kind = 'contact' AND action = 'contact_anonymise' AND entity_id IN (?, ?) LIMIT 1",
    )
    .get(ctx.workspaceId, contactId, survivorId);
  return chain !== undefined;
}

/** The refusal for a caller who may not read an erased debtor's retained record, or null when it may. */
export function erasedRecordRefusal(ctx: WorkspaceContext, documentId: string): Err | null {
  if (isGovernedSeat(ctx.store, ctx.actor)) return err('permission_denied', { documentId, reason: 'contact_erased', capability: 'export' });
  const may = ctx.capabilities.assert('export');
  if (!may.ok) return err('permission_denied', { documentId, reason: 'contact_erased', capability: 'export' });
  return null;
}

/** The current contact of a document (the debtor), read raw. */
export function documentContactOf(ctx: WorkspaceContext, documentId: string): string | null {
  const row = ctx.store.db.prepare('SELECT contact_id FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, documentId) as
    | { contact_id: string | null }
    | undefined;
  return row?.contact_id ?? null;
}
