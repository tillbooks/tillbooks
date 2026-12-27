/**
 * D342 (ERP error 17, A18 US-A18.27): the account a supplier is paid at is abroad.
 *
 * A payment file names a bank only for Switzerland and Liechtenstein (the clearing number is in the IBAN), so a payment
 * abroad leaves it to the bank to find out where the money goes, and it may cost a fee. TILL does not know what each bank
 * accepts: it says so on the bill, before the run, and refuses nothing.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

const HOME: ReadonlySet<string> = new Set(['CH', 'LI']);

/** The country of the supplier's account when it is outside CH and LI, under `creditor_payments.foreign_account_note`. */
export function accountAbroadOf(ctx: WorkspaceContext, vendorId: string): string | null {
  if (getSetting<string>(ctx, 'creditor_payments.foreign_account_note') !== 'show') return null;
  const row = ctx.store.db
    .prepare('SELECT iban FROM creditor_bank_profile WHERE workspace_id = ? AND contact_id = ?')
    .get(ctx.workspaceId, vendorId) as { iban: string } | undefined;
  const country = row?.iban.slice(0, 2).toUpperCase() ?? '';
  return /^[A-Z]{2}$/.test(country) && !HOME.has(country) ? country : null;
}
