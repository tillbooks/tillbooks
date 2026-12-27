/**
 * `bank_account_uses` (A19 US-A19.10, rows bk-li-archcheck and bk-li-change): what still hangs on a bank account before
 * it is put away, and who went on paying into it since a day.
 *
 * A read, and it holds nothing back: archiving goes through as before. §H-TENANT on every query.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { optionalDate, requireString } from '../ledger/inputGuards.js';
import { bookToday } from '../sales/documentNumbering.js';
import { choicesOf, invoiceCurrenciesOf, profileNames } from '../sales/invoiceAccount.js';
import { resolveContactRef } from '../sales/contact.js';
import { normalizeIban } from '../setup/iban.js';
import { listOpenItems } from '../debtors/openItems.js';
import type { OpenItem } from '../debtors/openItems.js';
import { LETTER_STANDS } from '../dunning/heldLetter.js';
import { accountOfReminder } from '../liquidity/flows.js';
import { accountBalances } from './accountBalances.js';
import { bankInboxAttention } from './bankInbox.js';

/** How many of a kind are named; `count` always counts them all. */
const NAMED_MAX = 50;

const named = <T>(all: T[]): { count: number; list: T[] } => ({ count: all.length, list: all.slice(0, NAMED_MAX) });

export function bankAccountUses(ctx: WorkspaceContext, input: { bankAccountId?: string; paidInSince?: string }): Result {
  const guard = requireString(input.bankAccountId, 'bankAccountId') ?? optionalDate(input.paidInSince, 'paidInSince');
  if (guard) return guard;
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const account = db.prepare('SELECT id, name, iban, currency, archived, ledger_account_id AS ledger FROM bank_account WHERE workspace_id = ? AND id = ?').get(ws, input.bankAccountId) as
    | { id: string; name: string; iban: string; currency: string; archived: number; ledger: string }
    | undefined;
  if (account === undefined) return err('bank_account_not_found', { bankAccountId: input.bankAccountId });
  const today = bookToday(ctx, ctx.clock.now());

  /**
   * Which open invoices ask for this account, by what stands on record and never by how it came to be: the IBAN frozen on
   * the invoice, and the ones frozen on its reminders (a letter taken back never asked anybody). An invoice on whose account nothing is on record (issued by an
   * earlier version or taken over from another program, or issued without a payment part and reminded since) may have
   * asked for any, so it is named as such on every account.
   */
  type OnRecord = { iban: string; bankAccountId: string | null } | null;
  const recorded = new Map<string, OnRecord>(
    (
      db
        .prepare("SELECT document_id AS id, json_extract(payload_json, '$.bank.iban') AS iban, json_extract(payload_json, '$.bank.bankAccountId') AS bankAccountId FROM document_snapshot WHERE workspace_id = ?")
        .all(ws) as { id: string; iban: string | null; bankAccountId: string | null }[]
    ).map((s) => [s.id, s.iban === null ? null : { iban: s.iban, bankAccountId: s.bankAccountId }]),
  );
  const reminders = new Map<string, OnRecord[]>();
  for (const r of db
    .prepare(
      `SELECT i.document_id AS id, i.reminder_account AS held FROM dunning_item i JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND r.status IN ('issued', 'sent') AND ${LETTER_STANDS}`,
    )
    .all(ws) as { id: string; held: string | null }[]) {
    reminders.set(r.id, [...(reminders.get(r.id) ?? []), accountOfReminder(r.held)]);
  }
  const chosen = choicesOf(ctx, account.id);
  const willAsk = new Set(chosen.filter((c) => c.issued).map((c) => c.scopeId));
  // By the account it was, or the IBAN: an account whose IBAN was changed since is still the one that was asked for.
  const here = (r: OnRecord | undefined): boolean => r != null && (r.bankAccountId === account.id || normalizeIban(r.iban) === normalizeIban(account.iban));
  // One that leads to no account of the book today (its IBAN was changed since, or only the company profile holds it) is
  // as good as not on record: every open invoice is named on its account, or on all of them.
  const accounts = db.prepare('SELECT id, iban FROM bank_account WHERE workspace_id = ?').all(ws) as { id: string; iban: string }[];
  const ibans = new Set(accounts.map((a) => normalizeIban(a.iban)));
  const ids = new Set(accounts.map((a) => a.id));
  const lost = (r: OnRecord): boolean => r === null || !((r.bankAccountId !== null && ids.has(r.bankAccountId)) || ibans.has(normalizeIban(r.iban)));
  const askedBy = (id: string): 'invoice' | 'reminder' | 'next_reminder' | 'not_on_record' | null => {
    const printed = recorded.get(id);
    const asked = reminders.get(id) ?? [];
    if (here(printed)) return 'invoice';
    if (asked.some(here)) return 'reminder';
    if (willAsk.has(id)) return 'next_reminder';
    // A reminder that froze none names the invoice's own account, so it says nothing new where the invoice has one.
    if (printed === undefined || (printed !== null && lost(printed))) return 'not_on_record';
    return asked.some((r) => (r === null ? printed === null : lost(r))) ? 'not_on_record' : null;
  };
  const open = listOpenItems(ctx, {});
  if (!open.ok) return open;
  const asking = (open as unknown as { items: OpenItem[] }).items
    // A credit note asks for nothing.
    .filter((i) => i.kind === 'document' && i.documentId !== null && i.openMinor > 0)
    .map((i) => ({ documentId: i.documentId, number: i.number, customer: i.customerName, currency: i.currency, openMinor: i.openMinor, dueDate: i.dueDate, askedBy: askedBy(i.documentId as string) }))
    .filter((i) => i.askedBy !== null);

  const rows = <T>(sql: string): T[] => db.prepare(sql).all({ ws, id: account.id }) as T[];
  const balance = accountBalances(ctx, today, true).find((b) => b.bankAccountId === account.id);
  const waiting = bankInboxAttention(ctx).byAccount.get(account.id);

  const uses = {
    /** The currencies whose new invoices go here by default, and where that comes from. */
    invoices: invoiceCurrenciesOf(ctx, account),
    companyProfile: profileNames(ctx, account),
    customers: named(chosen.filter((c) => c.scope === 'contact').map((c) => ({ contactId: c.scopeId, customer: c.customer }))),
    draftInvoices: named(chosen.filter((c) => c.scope === 'document' && !c.issued).map((c) => ({ documentId: c.scopeId, customer: c.customer }))),
    openInvoices: named(asking.filter((i) => i.askedBy !== 'not_on_record')),
    /** Open invoices nobody can tell the account of: the same for every account of the company. */
    openInvoicesNotOnRecord: named(asking.filter((i) => i.askedBy === 'not_on_record')),
    paymentRuns: named(
      rows<{ batchId: string; status: string; executionDate: string }>(
        "SELECT id AS batchId, status, execution_date AS executionDate FROM payment_batch WHERE workspace_id = @ws AND bank_account_id = @id AND status IN ('draft', 'generated') ORDER BY execution_date, id",
      ),
    ),
    /** Wage payments prepared on it and neither released nor taken back: a count, their figures are the wage office's. */
    wageRunsWaiting: rows<{ n: number }>(
      'SELECT COUNT(*) AS n FROM payroll_net_pay_requests q WHERE q.workspace_id = @ws AND q.bank_account_id = @id AND NOT EXISTS (SELECT 1 FROM payroll_net_pay_releases r WHERE r.workspace_id = q.workspace_id AND r.request_id = q.id)',
    )[0]!.n,
    plannedFlows: named(
      rows<{ flowId: string; label: string }>("SELECT id AS flowId, label FROM planned_flow WHERE workspace_id = @ws AND bank_account_id = @id AND active = 1 ORDER BY label, id"),
    ),
    connections: rows<{ kind: string; connectionId: string }>(
      `SELECT 'ebics' AS kind, c.id AS connectionId FROM ebics_connection_account a JOIN ebics_connection c ON c.workspace_id = a.workspace_id AND c.id = a.connection_id
        WHERE a.workspace_id = @ws AND a.bank_account_id = @id AND c.state != 'retired'
       UNION ALL
       SELECT 'managed', c.id FROM managed_connection_account a JOIN managed_connection c ON c.workspace_id = a.workspace_id AND c.id = a.connection_id
        WHERE a.workspace_id = @ws AND a.bank_account_id = @id AND c.state != 'retired'`,
    ),
    /** Every setting that names the account by its id. */
    settings: rows<{ key: string }>('SELECT key FROM workspace_setting WHERE workspace_id = @ws AND instr(value_json, @id) > 0 ORDER BY key').map((s) => s.key),
    bankLinesWaiting: waiting?.open ?? 0,
    /** What the books hold on it today; null where they cannot say (`bank_account_balances` says why). */
    balanceMinor: balance?.booksMinor ?? null,
  };
  return ok({
    bankAccountId: account.id,
    name: account.name,
    iban: account.iban,
    currency: account.currency,
    archived: account.archived === 1,
    uses,
    ...(input.paidInSince === undefined ? {} : { paidInSince: input.paidInSince, paidIn: paidInto(ctx, account.ledger, input.paidInSince) }),
  });
}

/**
 * Who paid into the account since a day, by the payments booked on its ledger account: who still has to be told (a
 * supplier who pays back stands here too). A payment that names nobody is the customer's whose invoice it settled; a merged customer is one.
 */
function paidInto(ctx: WorkspaceContext, ledger: string, since: string): PaidIn[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT COALESCE(p.counterparty_id,
                (SELECT d.contact_id FROM payment_allocation a JOIN document d ON d.workspace_id = a.workspace_id AND d.id = a.target_id
                  WHERE a.workspace_id = p.workspace_id AND a.payment_id = p.id AND a.target_kind = 'document' ORDER BY a.rowid LIMIT 1)) AS contactId,
              p.currency, p.amount_minor AS amountMinor, p.date AS day
         FROM payment p
        WHERE p.workspace_id = ? AND p.bank_account_id = ? AND p.direction = 'incoming' AND p.status = 'posted' AND p.date >= ?
        ORDER BY p.date DESC, p.rowid DESC`,
    )
    .all(ctx.workspaceId, ledger, since) as { contactId: string | null; currency: string; amountMinor: number; day: string }[];
  const byParty = new Map<string, PaidIn>();
  for (const r of rows) {
    const party = resolveContactRef(ctx, r.contactId);
    const key = `${party?.id ?? ''}|${r.currency}`;
    const row = byParty.get(key) ?? { contactId: party?.id ?? null, payer: party?.name ?? null, currency: r.currency, payments: 0, amountMinor: 0, lastDay: r.day };
    byParty.set(key, { ...row, payments: row.payments + 1, amountMinor: row.amountMinor + r.amountMinor });
  }
  return [...byParty.values()];
}

interface PaidIn {
  contactId: string | null;
  payer: string | null;
  currency: string;
  payments: number;
  amountMinor: number;
  lastDay: string;
}
