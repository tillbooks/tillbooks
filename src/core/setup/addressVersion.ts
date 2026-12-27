/**
 * A00: WHICH ADDRESS A PERSON SAW. The reads of the address name its version, `set_creditor_profile` takes it back as `seen`,
 * and an address somebody else entered in between is refused by name instead of being replaced unread.
 *
 * The version is made of the five values and the newest history row of the address: A to B to A moves it, and so does a
 * write that left no history. The same address again moves nothing.
 */
import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { ADDRESS_FIELDS } from './profileHistory.js';

type Parts = Record<(typeof ADDRESS_FIELDS)[number], string | null>;
type Row = { rowid: number; id: string; field: keyof Parts; after: string | null; actor: string; at: string };

/** The five parts of an address as stored or as given; an empty one is null. */
export function addressParts(address: unknown): Parts {
  const a = (typeof address === 'object' && address !== null ? address : {}) as Record<string, unknown>;
  const text = (v: unknown): string | null => (v === null || v === undefined || v === '' ? null : String(v));
  return { street: text(a.street), buildingNo: text(a.buildingNo), zip: text(a.zip), town: text(a.town), country: text(a.country) };
}

export const sameAddress = (a: Parts, b: Parts): boolean => ADDRESS_FIELDS.every((f) => a[f] === b[f]);

/** The newest history row of each part, newest first. */
function newest(ctx: WorkspaceContext): Row[] {
  return ctx.store.db
    .prepare(
      `SELECT c.rowid AS rowid, c.id, c.field, c.after_description AS after, c.actor, c.at FROM company_profile_change c
        WHERE c.rowid IN (SELECT MAX(rowid) FROM company_profile_change WHERE workspace_id = ? AND field IN (${ADDRESS_FIELDS.map(() => '?').join(', ')}) GROUP BY field)
        ORDER BY c.rowid DESC`,
    )
    .all(ctx.workspaceId, ...ADDRESS_FIELDS) as Row[];
}

/** `stored` is the column as the caller read it, so values and version belong to one reading. */
export function addressVersion(ctx: WorkspaceContext, stored: string | null): string {
  const parts = addressParts(stored === null || stored === '' ? null : JSON.parse(stored));
  return createHash('sha256')
    .update(JSON.stringify([ctx.workspaceId, ADDRESS_FIELDS.map((f) => parts[f]), newest(ctx)[0]?.id ?? null]))
    .digest('hex')
    .slice(0, 24);
}

/** The stored address with its version, and who entered it when, where the history holds what stands there now. */
export function currentAddress(ctx: WorkspaceContext, stored: string | null): { address: unknown; version: string; at: string | null; by: string | null } {
  const address: unknown = stored === null || stored === '' ? null : JSON.parse(stored);
  const parts = addressParts(address);
  const rows = newest(ctx);
  const told = rows.length > 0 && rows.every((r) => r.after === parts[r.field]) ? rows[0]! : null;
  return { address, version: addressVersion(ctx, stored), at: told?.at ?? null, by: told?.actor ?? null };
}
