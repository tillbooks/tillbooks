/**
 * B1 (ERP-ERRORS-2312): THE TRACE OF A BANKKONTO'S IBAN, CURRENCY AND VERKNÜPFTES KONTO. A changed IBAN sends money elsewhere and is printed on the next
 * QR-bill, so the old and the new value go on record beside who and when, as the company's own IBAN does since S2
 * (`setup/companyTrace.ts`): one append-only `config_change` row in the area `settings` (the ledger's table admits no
 * other for it), under `bankAccounts.<id>.<field>`. `config_history` reads it with that object or the prefix.
 *
 * `config_revert` restores none of them: it names `update_bank_account`, for a person to set the old value with. A
 * masked copy masks both values (`landscape/sanitize.ts`). Called inside the writer's transaction: no row, no change.
 */

import type { WorkspaceContext } from '../context.js';
import { recordConfigChange } from '../customization/package/ledger.js';

export const BANK_ACCOUNT_OBJECT_PREFIX = 'bankAccounts.';

export type TracedField = 'iban' | 'currency' | 'ledgerAccountId';

/** One row for one changed field; answers its id. `reason` is a person's own, given to pass a booking nobody could place. */
export function recordKeyFieldChange(ctx: WorkspaceContext, bankAccountId: string, field: TracedField, before: string, after: string, reason?: string): string {
  return recordConfigChange(ctx, {
    area: 'settings',
    object: `${BANK_ACCOUNT_OBJECT_PREFIX}${bankAccountId}.${field}`,
    op: 'set',
    before: JSON.stringify(before),
    after: JSON.stringify(after),
    ...(reason !== undefined ? { reason } : {}),
  }).id;
}

/** When the verknüpftes Konto of this Bankkonto was last changed, or null while it is the one it was registered with. */
export function ledgerLinkSince(ctx: WorkspaceContext, bankAccountId: string): string | null {
  const row = ctx.store.db
    .prepare('SELECT MAX(at) AS at FROM config_change WHERE workspace_id = ? AND object = ?')
    .get(ctx.workspaceId, `${BANK_ACCOUNT_OBJECT_PREFIX}${bankAccountId}.ledgerAccountId`) as { at: string | null };
  return row.at;
}

/** The verb that sets what a ledger path of a Bankkonto names, or null when the path names none. */
export function bankAccountWayBack(object: string): readonly string[] | null {
  return object.startsWith(BANK_ACCOUNT_OBJECT_PREFIX) ? ['update_bank_account'] : null;
}
