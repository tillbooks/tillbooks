/**
 * A19 US-A19.9 (bk-pr-notice): THE OWNER HEARS WHEN THE COMPANY'S OWN BANK DATA CHANGES. A false IBAN sends the customers'
 * money elsewhere, so under `bank.own_iban_notice = owners` every owner gets a line in the inbox when
 *  - the IBAN of a Bankkonto changes, or an archived Bankkonto comes back,
 *  - a Bankkonto is added whose IBAN the book does not know yet, while it knows another one (`knowsAnotherIban`),
 *  - the company's own IBAN, the one on the QR-bill, is replaced, or is set for the first time to one no Bankkonto has while
 *    there are Bankkonten.
 * The very first IBAN of a book, wherever it is typed, redirects nothing and says nothing.
 *
 * The person who made the change by hand gets no line about it; the agent, a rule or an approved Vorschlag is no such
 * person, so then every owner hears. Nobody mutes this line one by one, because whoever holds `manage_members` could mute an
 * owner first: the setting, which only a person with the settings right changes, is the one switch. The line names the
 * account and never the number: old and new value stand in the configuration ledger (`bankAccountTrace.ts`,
 * `setup/companyTrace.ts`), which a masked copy masks.
 *
 * Which account an invoice names (`invoices.bank_account_by_currency`) picks among accounts the owners heard of; its changes
 * stand in the settings history and send no line.
 *
 * Runs inside the writer's transaction: a change that rolls back leaves no line. §H-TENANT: the owners and the rows are
 * this workspace's own.
 */

import type { WorkspaceContext } from '../context.js';
import { isGovernedSeat, isProvisioned, membershipLapsed } from '../access/capability.js';
import { OWNER_ROLE } from '../access/capabilities.js';
import { byHand } from '../customization/package/ledger.js';
import { deliverNotification } from '../notifications/notifications.js';
import { getSetting } from '../settings/settings.js';
import { normalizeIban } from '../setup/iban.js';

export const OWN_IBAN_NOTICE_SETTING = 'bank.own_iban_notice';
export const OWN_IBAN_EVENT = 'bank_account.iban_changed';

export type OwnIbanNotice =
  | { kind: 'changed' | 'added' | 'returned'; bankAccountId: string; account: string; traceId: string }
  | { kind: 'company'; traceId: string };

/**
 * Does this book know an IBAN already, and not this one as one in use? Asked before `iban` is written. A book that knows none
 * has no customer paying anywhere yet, and one that uses this very IBAN sends nobody to a new place. An archived Bankkonto
 * counts as known and not as in use: whoever put it away did not tell the owners of its number.
 */
export function knowsAnotherIban(ctx: WorkspaceContext, iban: string): boolean {
  const rows = ctx.store.db
    .prepare('SELECT iban, archived FROM bank_account WHERE workspace_id = ? UNION ALL SELECT creditor_iban, 0 FROM workspace WHERE id = ? AND creditor_iban IS NOT NULL')
    .all(ctx.workspaceId, ctx.workspaceId) as { iban: string; archived: number }[];
  return rows.length > 0 && !rows.some((r) => r.archived === 0 && normalizeIban(r.iban) === normalizeIban(iban));
}

/** The people who own this book, by the actor their inbox is kept under. Before the first invitation that is the Studio's seat. */
function ownerActors(ctx: WorkspaceContext): string[] {
  if (!isProvisioned(ctx.store, ctx.workspaceId)) return ['studio'];
  const rows = ctx.store.db
    .prepare(
      `SELECT u.actor_id, m.expires_on FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND m.role = ? AND m.accepted_at IS NOT NULL AND m.suspended_at IS NULL AND u.actor_id IS NOT NULL
        ORDER BY u.actor_id`,
    )
    .all(ctx.workspaceId, OWNER_ROLE) as { actor_id: string; expires_on: string | null }[];
  return rows.filter((r) => !membershipLapsed(r.expires_on) && !isGovernedSeat(ctx.store, r.actor_id)).map((r) => r.actor_id);
}

export function tellOwnersOfOwnIban(ctx: WorkspaceContext, notice: OwnIbanNotice): void {
  if (getSetting<string>(ctx, OWN_IBAN_NOTICE_SETTING) !== 'owners') return;
  const self = byHand(ctx) ? ctx.actor : null;
  for (const userId of ownerActors(ctx)) {
    if (userId === self) continue;
    const told = deliverNotification(
      ctx,
      {
        userId,
        event: OWN_IBAN_EVENT,
        ...(notice.kind === 'company' ? {} : { entityKind: 'bank_account', entityId: notice.bankAccountId }),
        summaryI18nKey: `notifications.summary.own_iban_${notice.kind}`,
        summaryParams: notice.kind === 'company' ? {} : { account: notice.account },
        idempotencyKey: `own-iban-${notice.traceId}-${userId}`,
      },
      { evenIfMuted: true },
    );
    // A refusal here is a fault of this module, never of the caller: it must not pass as "told".
    if (!told.ok) throw new Error(`own IBAN notice refused: ${told.error}`);
  }
}
