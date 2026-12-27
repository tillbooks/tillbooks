/**
 * Verkauf S1a (D232, A11 US-A11.14): WHICH ACCOUNT AN INVOICE IS PAID INTO, resolved once at issue.
 *
 * A leaf module (it imports only the result type, the IBAN predicates and the QR cutover date's value), so the
 * settings rule (`settings.ts`) and the issue writer (`./issuedArtifacts.ts`) share one parser and one check
 * without an import cycle.
 *
 * `invoices.bank_account_by_currency` is stored as `CHF=<bankAccountId>,EUR=<bankAccountId>` (empty: the one
 * creditor IBAN of the company profile). An EXPLICITLY chosen account that fails refuses: the resolution never
 * falls through to the next source (critic major 8). The `workspace.creditor_iban` fallback is judged by the
 * issue preflight table of US-A11.6 like today.
 */

import type { WorkspaceContext } from '../context.js';
import { bookToday } from './documentNumbering.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { isValidIban, isQrIban, normalizeIban } from '../setup/iban.js';
import {
  currencyAccountFallbackOf,
  currencyAccountFor,
  ibanCarryProblem,
  PAYMENT_PART_CURRENCIES,
  QR_IBAN_CHF_ONLY_FROM,
} from './currencyAccount.js';

/** The currencies a Swiss payment part can carry (IG: CHF and EUR only). */
const QR_CURRENCIES = new Set(PAYMENT_PART_CURRENCIES);

export const ACCOUNT_MAPPING_KEY = 'invoices.bank_account_by_currency';

/** Parse the stored mapping, or the structural problem with it. */
export function parseAccountMapping(value: unknown): Map<string, string> | { problem: string } {
  const out = new Map<string, string>();
  if (typeof value !== 'string' || value.trim() === '') return out;
  for (const part of value.split(',')) {
    const t = part.trim();
    if (t === '') continue;
    const eq = t.indexOf('=');
    if (eq <= 0) return { problem: 'expected CURRENCY=bankAccountId pairs separated by commas' };
    const currency = t.slice(0, eq).trim().toUpperCase();
    const id = t.slice(eq + 1).trim();
    if (!QR_CURRENCIES.has(currency)) return { problem: `a payment part carries CHF or EUR only, not ${currency}` };
    if (id === '') return { problem: `no bank account named for ${currency}` };
    if (out.has(currency)) return { problem: `${currency} is named twice` };
    out.set(currency, id);
  }
  return out;
}

interface BankAccountRow {
  id: string;
  iban: string;
  is_qr_iban: number;
  currency: string;
  archived: number;
}

function readBankAccount(ctx: WorkspaceContext, id: string): BankAccountRow | undefined {
  return ctx.store.db
    .prepare('SELECT id, iban, is_qr_iban, currency, archived FROM bank_account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as BankAccountRow | undefined;
}

/** CH or LI: the only creditor IBANs a Swiss payment part may name (`validateQrBill`'s rule). */
function isChLiIban(iban: string): boolean {
  const n = normalizeIban(iban);
  return n.startsWith('CH') || n.startsWith('LI');
}

/**
 * Judge one explicitly chosen account for a currency, or null when it may be used. `onDate` decides the
 * QR-IBAN cutover (the issue date at issue, today at `settings_set`).
 */
export function chosenAccountProblem(
  ctx: WorkspaceContext,
  bankAccountId: string,
  currency: string,
  onDate: string,
  source: { setting?: string; chosenFor?: 'document' | 'contact' },
): Err | null {
  const row = readBankAccount(ctx, bankAccountId);
  const at = source;
  if (row === undefined) return err('bank_account_not_found', { bankAccountId, ...at });
  if (row.archived === 1) return err('bank_account_not_found', { bankAccountId, reason: 'archived', ...at });
  if (row.currency !== currency) {
    return err('currency_mismatch', { bankAccountId, reason: 'bank_account_currency', accountCurrency: row.currency, currency, ...at });
  }
  if (!isValidIban(row.iban) || !isChLiIban(row.iban)) {
    return err('needs_qr_iban', { bankAccountId, reason: 'not_ch_li_iban', ...at });
  }
  if ((row.is_qr_iban === 1 || isQrIban(row.iban)) && currency !== 'CHF' && onDate >= QR_IBAN_CHF_ONLY_FROM) {
    return err('qr_iban_chf_only', { bankAccountId, currency, effectiveFrom: QR_IBAN_CHF_ONLY_FROM, ...at });
  }
  return null;
}

/** The `settings_set` rule of the mapping: its shape, then every account it names. */
export function accountMappingProblem(ctx: WorkspaceContext, value: unknown, now: string): Err | null {
  const parsed = parseAccountMapping(value);
  if (!(parsed instanceof Map)) return err('invalid_setting_value', { key: ACCOUNT_MAPPING_KEY, value, reason: parsed.problem });
  // The QR-IBAN cutover is judged on the book's day (sales-book-day), never the UTC day of the clock, of the
  // settings act's own instant (critic r2 R2-2: one clock read per act).
  const today = bookToday(ctx, now);
  for (const [currency, id] of parsed) {
    const problem = chosenAccountProblem(ctx, id, currency, today, { setting: ACCOUNT_MAPPING_KEY });
    if (problem !== null) return problem;
  }
  return null;
}

/** Where the account of an invoice came from (`currency_account`: D250, `./currencyAccount.ts`). */
export type AccountSource = 'document' | 'contact' | 'mapping' | 'currency_account' | 'workspace';

/** Whom a bill is for: the draft or issued document (its customer is read from it), or the customer of one not made yet. */
export interface InvoiceOf {
  documentId?: string;
  contactId?: string | null;
}

/**
 * US-A11.36: the account somebody chose, the narrowest choice first: for this one invoice, for this customer in this
 * currency, for the currency (the mapping). A choice that fails is a refusal, never a fall through to the next one.
 * null: nobody chose. A customer's choice is kept per currency, so it says nothing about a bill in another one.
 */
function chosenAccount(ctx: WorkspaceContext, currency: string, onDate: string, mappingValue: unknown, of: InvoiceOf): ResolvedAccount | Err | null {
  const db = ctx.store.db;
  const own =
    of.documentId === undefined
      ? undefined
      : (db
          .prepare("SELECT bank_account_id AS id FROM invoice_account_choice WHERE workspace_id = ? AND scope_kind = 'document' AND scope_id = ?")
          .get(ctx.workspaceId, of.documentId) as { id: string } | undefined);
  const contactId =
    of.contactId ??
    (of.documentId === undefined
      ? undefined
      : (db.prepare('SELECT contact_id AS id FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, of.documentId) as { id: string | null } | undefined)?.id);
  const customers =
    own !== undefined || contactId === undefined || contactId === null
      ? undefined
      : (db
          .prepare("SELECT bank_account_id AS id FROM invoice_account_choice WHERE workspace_id = ? AND scope_kind = 'contact' AND scope_id = ? AND currency = ?")
          .get(ctx.workspaceId, contactId, currency) as { id: string } | undefined);
  let chosen = own?.id ?? customers?.id;
  const source: AccountSource = own !== undefined ? 'document' : customers !== undefined ? 'contact' : 'mapping';
  if (chosen === undefined) {
    const parsed = parseAccountMapping(mappingValue);
    if (!(parsed instanceof Map)) return err('invalid_setting_value', { key: ACCOUNT_MAPPING_KEY, reason: parsed.problem });
    chosen = parsed.get(currency);
    if (chosen === undefined) return null;
  }
  const problem = chosenAccountProblem(ctx, chosen, currency, onDate, source === 'mapping' ? { setting: ACCOUNT_MAPPING_KEY } : { chosenFor: source as 'document' | 'contact' });
  if (problem !== null) return problem;
  const row = readBankAccount(ctx, chosen) as BankAccountRow;
  return { iban: normalizeIban(row.iban), bankAccountId: row.id, source };
}

export interface ResolvedAccount {
  /** The IBAN the payment part will name, or null when the workspace has none (the preflight decides). */
  iban: string | null;
  bankAccountId: string | null;
  source: AccountSource;
}

/**
 * Resolve the account of an invoice in `currency` issued on `issueDate`: the chosen account (`chosenAccount`: this
 * invoice, its customer, the currency; a failure refuses), else `workspace.creditor_iban` when it can carry the bill, else (D250,
 * `invoices.currency_account_fallback` = `use`) the one active account of this workspace held in the currency
 * that can, else `workspace.creditor_iban` again (the fallback: judged by the preflight, whose remedy names the
 * way out).
 */
export function resolveCreditorAccount(
  ctx: WorkspaceContext,
  currency: string,
  issueDate: string,
  mappingValue: unknown,
  fallbackValue: unknown,
  of: InvoiceOf = {},
): ResolvedAccount | Err {
  const chosen = chosenAccount(ctx, currency, issueDate, mappingValue, of);
  if (chosen !== null) return chosen;
  const ws = ctx.store.db.prepare('SELECT creditor_iban FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { creditor_iban: string | null }
    | undefined;
  return profileOrCurrencyAccount(ctx, ws?.creditor_iban ?? null, currency, issueDate, fallbackValue);
}

/**
 * D251 decision 1: the account a bill names when `profileIban` (the company profile's IBAN, the copy a reminder's
 * party snapshot froze, or a frozen invoice's own account) is a QR-IBAN that cannot carry it: a non-CHF bill dated
 * `onDate` from the SIX IG v2.4 cutover (`ibanCarryProblem` gives `qr_iban_chf_only`). Then, under
 * `invoices.currency_account_fallback` = `use`: the chosen account first (`chosenAccount`, so one that fails `chosenAccountProblem` answers that refusal, never a fall
 * through), else D250's one carrier account (`profileOrCurrencyAccount`), else `profileIban` again (the caller's own
 * checks name the refusal).
 *
 * Nothing that works today moves: a CHF bill, a bill dated before the cutover, a profile IBAN that carries the bill
 * (or one that is missing or broken, the preflight's `needs_qr_iban`) and `off` all answer `profileIban` unchanged.
 * The readers: the `legacy_live` invoice (`./issuedArtifacts.ts`, dated by its issue date) and the reminder of a
 * `legacy_live` or a frozen invoice, resolved ONCE at `issue_dunning_run` (`../dunning/pdf.ts`, dated by the run).
 */
export function cutoverAccount(
  ctx: WorkspaceContext,
  profileIban: string | null,
  currency: string,
  onDate: string,
  mappingValue: unknown,
  fallbackValue: unknown,
  of: InvoiceOf = {},
): ResolvedAccount | Err {
  const profile = profileIban === null || profileIban.length === 0 ? null : profileIban;
  const unchanged: ResolvedAccount = { iban: profile, bankAccountId: null, source: 'workspace' };
  if (currencyAccountFallbackOf(fallbackValue) === 'off') return unchanged;
  if (ibanCarryProblem(profile, currency, onDate) !== 'qr_iban_chf_only') return unchanged;
  const chosen = chosenAccount(ctx, currency, onDate, mappingValue, of);
  if (chosen !== null) return chosen;
  return profileOrCurrencyAccount(ctx, profile, currency, onDate, fallbackValue);
}

/**
 * The account a bill names when no explicit choice (the mapping) is in play: `profileIban`, else (D250,
 * `invoices.currency_account_fallback` = `use`) the ONE active account of THIS workspace held in `currency` that can
 * carry a bill dated `onDate`, when the profile IBAN is a QR-IBAN that cannot. Never refuses: the caller's own checks
 * judge what comes back. Read by `resolveCreditorAccount` (no mapping for the currency) and by `cutoverAccount`.
 */
export function profileOrCurrencyAccount(
  ctx: WorkspaceContext,
  profileIban: string | null,
  currency: string,
  onDate: string,
  fallbackValue: unknown,
  /** Judge as if this account were not there (the change of bank: the new one, opened beside the old). */
  without?: string,
): ResolvedAccount {
  const profile = profileIban === null || profileIban.length === 0 ? null : profileIban;
  // D250: §H-TENANT, this workspace's own accounts only.
  const accounts = (
    ctx.store.db
      .prepare('SELECT id, iban, is_qr_iban, currency, archived FROM bank_account WHERE workspace_id = ?')
      .all(ctx.workspaceId) as BankAccountRow[]
  ).filter((r) => r.id !== without).map((r) => ({ id: r.id, iban: r.iban, currency: r.currency, archived: r.archived === 1, isQrIban: r.is_qr_iban === 1 }));
  const instead = currencyAccountFor({ profileIban: profile, currency, issueDate: onDate, accounts, fallback: fallbackValue });
  if (instead !== null) return { iban: instead.iban, bankAccountId: instead.bankAccountId, source: 'currency_account' };
  return { iban: profile, bankAccountId: null, source: 'workspace' };
}
