/**
 * Which account the invoices to come are paid into, and choosing it (A11 US-A11.36 and US-A11.37, rows bk-us-default,
 * bk-us-doc, bk-us-cust and bk-li-change). The resolution itself is `resolveCreditorAccount` (`accountMapping.ts`), asked
 * once at issue; nothing here touches an issued invoice.
 *
 * `set_invoice_account` names exactly one place the account is chosen for: a currency (it writes the setting
 * `invoices.bank_account_by_currency`, one currency at a time), a customer, one draft invoice, or every place an old
 * account is named (`replacesBankAccountId`, the change of bank). Whether a customer or a single invoice may have an
 * account of its own is the setting `invoices.bank_account_choice`; what was chosen before it was turned back stays in
 * force until somebody takes it away, so turning it back never moves money to another account by itself.
 *
 * Every write asks what `settings_set` asks for that setting: a person, or a proposal a person approves.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Err, Result } from '../result.js';
import { optionalId } from '../ledger/inputGuards.js';
import { getSetting, refuseHumanOnly, writeInvoiceAccountMapping } from '../settings/settings.js';
import { ACCOUNT_MAPPING_KEY, chosenAccountProblem, parseAccountMapping, profileOrCurrencyAccount, resolveCreditorAccount } from './accountMapping.js';
import type { AccountSource, ResolvedAccount } from './accountMapping.js';
import { CURRENCY_ACCOUNT_FALLBACK_KEY, ibanCarryProblem, PAYMENT_PART_CURRENCIES } from './currencyAccount.js';
import { bookToday } from './documentNumbering.js';
import { isQrIban, normalizeIban } from '../setup/iban.js';
import { listOpenItems } from '../debtors/openItems.js';
import type { OpenItem } from '../debtors/openItems.js';
import { readContact } from './contact.js';

export const ACCOUNT_CHOICE_KEY = 'invoices.bank_account_choice';
export const ACCOUNT_CHOICES = ['per_currency', 'per_customer', 'per_invoice'] as const;

type Scope = 'contact' | 'document';

export interface SetInvoiceAccountInput {
  /** The account to pay into; null takes the choice away. */
  bankAccountId?: string | null;
  currency?: string;
  contactId?: string;
  documentId?: string;
  replacesBankAccountId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** The account the invoices of a currency go into by default today, or why none can. */
export function defaultInvoiceAccounts(ctx: WorkspaceContext): Map<string, ResolvedAccount | Err> {
  const day = bookToday(ctx, ctx.clock.now());
  const mapping = getSetting(ctx, ACCOUNT_MAPPING_KEY);
  const fallback = getSetting(ctx, CURRENCY_ACCOUNT_FALLBACK_KEY);
  return new Map(
    PAYMENT_PART_CURRENCIES.map((currency) => {
      const account = resolveCreditorAccount(ctx, currency, day, mapping, fallback);
      if ('error' in account) return [currency, account];
      const problem = ibanCarryProblem(account.iban, currency, day);
      return [currency, problem === null ? account : err('no_carrying_account', { reason: problem })];
    }),
  );
}

interface AccountRow {
  id: string;
  name: string;
  iban: string;
  currency: string;
}

function accountRow(ctx: WorkspaceContext, id: string): AccountRow | undefined {
  return ctx.store.db.prepare('SELECT id, name, iban, currency FROM bank_account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, id) as AccountRow | undefined;
}

/** One customer's or one draft's choice, replaced whole; the audit row names whose it is. */
function choose(ctx: WorkspaceContext, scope: Scope, scopeId: string, account: AccountRow | null, currency: string | null, now: string): void {
  const db = ctx.store.db;
  db.prepare(`DELETE FROM invoice_account_choice WHERE workspace_id = ? AND scope_kind = ? AND scope_id = ?${currency === null ? '' : ' AND currency = ?'}`).run(
    ...[ctx.workspaceId, scope, scopeId, ...(currency === null ? [] : [currency])],
  );
  if (account !== null) {
    db.prepare(
      'INSERT INTO invoice_account_choice (id, workspace_id, scope_kind, scope_id, currency, bank_account_id, chosen_by, chosen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(ctx.ids.next('invacct'), ctx.workspaceId, scope, scopeId, account.currency, account.id, ctx.actor, now);
  }
  ctx.audit.record({ entityKind: scope, entityId: scopeId, action: account === null ? 'invoice_account_cleared' : 'invoice_account_chosen', actor: ctx.actor, at: now });
}

/** The mapping with one currency changed, the others as they stand (a broken one is not this act's to judge). */
function mappingWith(ctx: WorkspaceContext, currency: string, bankAccountId: string | null): string | Err {
  const parsed = parseAccountMapping(getSetting(ctx, ACCOUNT_MAPPING_KEY));
  if (!(parsed instanceof Map)) return err('invalid_setting_value', { key: ACCOUNT_MAPPING_KEY, reason: parsed.problem });
  if (bankAccountId === null) parsed.delete(currency);
  else parsed.set(currency, bankAccountId);
  return [...parsed].map(([c, id]) => `${c}=${id}`).join(',');
}

export function setInvoiceAccount(ctx: WorkspaceContext, input: SetInvoiceAccountInput): Result {
  const guard =
    optionalId(input.contactId, 'contactId') ?? optionalId(input.documentId, 'documentId') ?? optionalId(input.replacesBankAccountId, 'replacesBankAccountId') ?? optionalId(input.idempotencyKey, 'idempotencyKey');
  if (guard) return guard;
  const places = (['currency', 'contactId', 'documentId', 'replacesBankAccountId'] as const).filter((field) => input[field] !== undefined);
  if (places.length !== 1) return err('invalid_input', { field: 'currency', reason: 'name exactly one of currency, contactId, documentId and replacesBankAccountId' });
  if (input.bankAccountId !== null && (typeof input.bankAccountId !== 'string' || input.bankAccountId.length === 0)) return err('invalid_input', { field: 'bankAccountId' });
  if (input.reason !== undefined && typeof input.reason !== 'string') return err('invalid_input', { field: 'reason' });
  const humanOnly = refuseHumanOnly(ctx, ACCOUNT_MAPPING_KEY);
  if (humanOnly !== null) return humanOnly;
  const run = (): Result => apply(ctx, input, places[0]!, (input.reason ?? '').trim());
  const key = input.idempotencyKey;
  return key !== undefined ? ctx.store.rememberIdempotent(ctx.workspaceId, key, 'set_invoice_account', run) : ctx.store.tx(run);
}

function apply(ctx: WorkspaceContext, input: SetInvoiceAccountInput, place: 'currency' | 'contactId' | 'documentId' | 'replacesBankAccountId', reason: string): Result {
  const now = ctx.clock.now();
  const today = bookToday(ctx, now);
  const id = input.bankAccountId as string | null;
  const account = id === null ? null : accountRow(ctx, id);
  if (account === undefined) return err('bank_account_not_found', { bankAccountId: id });

  if (place === 'replacesBankAccountId') return replace(ctx, input.replacesBankAccountId as string, account, reason, now, today);

  if (place === 'currency') {
    const currency = String(input.currency).trim().toUpperCase();
    if (!(PAYMENT_PART_CURRENCIES as readonly string[]).includes(currency)) return err('invalid_input', { field: 'currency', allowed: [...PAYMENT_PART_CURRENCIES] });
    const problem = account === null ? null : chosenAccountProblem(ctx, account.id, currency, today, { setting: ACCOUNT_MAPPING_KEY });
    if (problem !== null) return problem;
    const next = mappingWith(ctx, currency, id);
    if (typeof next !== 'string') return next;
    const written = writeInvoiceAccountMapping(ctx, next, reason, now);
    if (written !== null) return written;
    return ok({ currency, bankAccountId: id, defaults: defaultsOf(ctx) });
  }

  const allowed = getSetting(ctx, ACCOUNT_CHOICE_KEY);
  if (place === 'contactId') {
    const contact = readContact(ctx, input.contactId as string);
    if (contact === undefined) return err('not_found', { contactId: input.contactId });
    if (contact.merged_into_id !== null) return err('invalid_state', { contactId: contact.id, reason: 'merged', mergedIntoId: contact.merged_into_id });
    if (account !== null) {
      if (allowed === 'per_currency') return err('setting_off', { setting: ACCOUNT_CHOICE_KEY, value: allowed, field: 'contactId' });
      const problem = chosenAccountProblem(ctx, account.id, account.currency, today, { chosenFor: 'contact' });
      if (problem !== null) return problem;
    }
    choose(ctx, 'contact', contact.id, account, account?.currency ?? null, now);
    return ok({ contactId: contact.id, bankAccountId: id, ...(account === null ? {} : { currency: account.currency }) });
  }

  const doc = ctx.store.db.prepare('SELECT id, type, status, currency FROM document WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, input.documentId) as
    | { id: string; type: string; status: string; currency: string }
    | undefined;
  if (doc === undefined) return err('not_found', { documentId: input.documentId });
  if (doc.type !== 'invoice') return err('not_an_invoice', { documentId: doc.id, type: doc.type });
  // An issued invoice keeps its account, except the one whose reminders still ask this choice (`choicesOf`).
  if (doc.status !== 'draft' && !choicesOf(ctx, undefined, true).some((c) => c.scope === 'document' && c.scopeId === doc.id)) return err('invalid_state', { documentId: doc.id, status: doc.status, reason: 'issued_keeps_its_account' });
  if (account !== null) {
    if (allowed !== 'per_invoice') return err('setting_off', { setting: ACCOUNT_CHOICE_KEY, value: allowed, field: 'documentId' });
    const problem = chosenAccountProblem(ctx, account.id, doc.currency, today, { chosenFor: 'document' });
    if (problem !== null) return problem;
  }
  choose(ctx, 'document', doc.id, account, null, now);
  return ok({ documentId: doc.id, bankAccountId: id, currency: doc.currency });
}

/**
 * The change of bank: what named the old account for invoices to come names the new one. A currency whose invoices
 * went to the old account without a mapping (the company profile's IBAN, or the one account in it) gets the mapping. The
 * company profile keeps its IBAN, which is said (`companyProfileNamesOld`): `set_creditor_profile` changes that.
 */
function replace(ctx: WorkspaceContext, oldId: string, account: AccountRow | null, reason: string, now: string, today: string): Result {
  if (account === null) return err('invalid_input', { field: 'bankAccountId', reason: 'name the account that takes over' });
  const old = accountRow(ctx, oldId);
  if (old === undefined) return err('bank_account_not_found', { bankAccountId: oldId });
  if (old.id === account.id) return err('invalid_input', { field: 'bankAccountId', reason: 'the same account' });
  const problem = chosenAccountProblem(ctx, account.id, old.currency, today, {});
  if (problem !== null) return problem;

  const parsed = parseAccountMapping(getSetting(ctx, ACCOUNT_MAPPING_KEY));
  if (!(parsed instanceof Map)) return err('invalid_setting_value', { key: ACCOUNT_MAPPING_KEY, reason: parsed.problem });
  // An account carries its own currency alone, so a CHF account the profile names for EUR bills is not carried over.
  // Without a mapping the old account is judged as before the new one was opened: one EUR account was named because it
  // was the only one, and the new one beside it ended that.
  const wentTo = (currency: string): boolean => {
    if (parsed.has(currency)) return parsed.get(currency) === old.id;
    const before = profileOrCurrencyAccount(ctx, profileIban(ctx), currency, today, getSetting(ctx, CURRENCY_ACCOUNT_FALLBACK_KEY), account.id);
    return before.iban !== null && normalizeIban(before.iban) === normalizeIban(old.iban);
  };
  const moved = PAYMENT_PART_CURRENCIES.filter((currency) => currency === account.currency && wentTo(currency));
  for (const currency of moved) {
    const next = mappingWith(ctx, currency, account.id);
    if (typeof next !== 'string') return next;
    const written = writeInvoiceAccountMapping(ctx, next, reason, now);
    if (written !== null) return written;
  }
  // A choice for a currency the new account does not hold (the old one's was edited since) stays, and is counted.
  const all = choicesOf(ctx, old.id, true);
  const chosen = all.filter((c) => c.currency === account.currency);
  for (const c of chosen) choose(ctx, c.scope, c.scopeId, account, c.scope === 'document' ? null : c.currency, now);
  return ok({
    replacedBankAccountId: old.id,
    bankAccountId: account.id,
    currencies: moved,
    customers: chosen.filter((c) => c.scope === 'contact').length,
    drafts: chosen.filter((c) => c.scope === 'document' && !c.issued).length,
    issuedWithoutAccount: chosen.filter((c) => c.issued).length,
    notMoved: all.length - chosen.length,
    companyProfileNamesOld: profileNames(ctx, old),
    defaults: defaultsOf(ctx),
  });
}

/** The currencies whose invoices go into this account by default today, and where they got it from. */
export function invoiceCurrenciesOf(ctx: WorkspaceContext, account: { iban: string }): { currency: string; source: AccountSource }[] {
  const iban = normalizeIban(account.iban);
  return [...defaultInvoiceAccounts(ctx)].flatMap(([currency, a]) => ('error' in a || a.iban === null || normalizeIban(a.iban) !== iban ? [] : [{ currency, source: a.source }]));
}

function profileIban(ctx: WorkspaceContext): string | null {
  return (ctx.store.db.prepare('SELECT creditor_iban AS iban FROM workspace WHERE id = ?').get(ctx.workspaceId) as { iban: string | null }).iban;
}

export function profileNames(ctx: WorkspaceContext, account: { iban: string }): boolean {
  const iban = profileIban(ctx);
  return iban !== null && normalizeIban(iban) === normalizeIban(account.iban);
}

export interface AccountChoice {
  scope: Scope;
  scopeId: string;
  currency: string;
  bankAccountId: string;
  /** The customer's name, or the customer of the draft. */
  customer: string | null;
  /** An issued invoice whose reminders still ask this choice. */
  issued: boolean;
}

/**
 * What is chosen for a customer or a draft that is still one. An issued invoice carries its account itself, except an
 * open one issued without a payment part, or on a QR-IBAN that no longer carries its currency: its next reminder asks
 * the choice again (`dunning/pdf.ts`), where the two reminder settings let it, so it still counts. `ever` adds the ones no
 * reminder asks today (paid, or a setting says no): the change of bank moves them too, a payment can be taken back.
 */
export function choicesOf(ctx: WorkspaceContext, bankAccountId?: string, ever = false): AccountChoice[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT c.scope_kind AS scope, c.scope_id AS scopeId, c.currency, c.bank_account_id AS bankAccountId, p.name AS customer,
              (c.scope_kind = 'document' AND d.status != 'draft') AS issued, s.document_id AS snapshot, json_extract(s.payload_json, '$.bank.iban') AS frozenIban
         FROM invoice_account_choice c
         LEFT JOIN document d ON c.scope_kind = 'document' AND d.workspace_id = c.workspace_id AND d.id = c.scope_id
         LEFT JOIN document_snapshot s ON s.workspace_id = d.workspace_id AND s.document_id = d.id
         LEFT JOIN contact p ON p.workspace_id = c.workspace_id AND p.id = CASE c.scope_kind WHEN 'contact' THEN c.scope_id ELSE d.contact_id END
        WHERE c.workspace_id = @ws AND (@account IS NULL OR c.bank_account_id = @account) AND ((c.scope_kind = 'contact' AND p.merged_into_id IS NULL) OR d.id IS NOT NULL)
        ORDER BY c.scope_kind, p.name, c.scope_id, c.currency`,
    )
    .all({ ws: ctx.workspaceId, account: bankAccountId ?? null }) as (Omit<AccountChoice, 'issued'> & { issued: number; snapshot: string | null; frozenIban: string | null })[];
  const asked = rows.filter((r) => r.issued === 0 || (r.snapshot !== null && (r.frozenIban === null || (r.currency !== 'CHF' && isQrIban(r.frozenIban)))));
  const open = !ever && asked.some((r) => r.issued === 1) ? openInvoiceIds(ctx) : new Set<string>();
  const reminds = (r: { frozenIban: string | null }): boolean =>
    r.frozenIban === null ? getSetting(ctx, 'dunning.frozen_null_account') === 'current' : getSetting(ctx, 'dunning.reminder_account_after_cutover') !== 'frozen';
  return asked
    .filter((r) => r.issued === 0 || ever || (open.has(r.scopeId) && reminds(r)))
    .map(({ snapshot: _s, frozenIban: _f, ...r }) => ({ ...r, issued: r.issued === 1 }));
}

function openInvoiceIds(ctx: WorkspaceContext): Set<string> {
  const open = listOpenItems(ctx, {});
  return new Set(open.ok ? (open as unknown as { items: OpenItem[] }).items.flatMap((i) => (i.kind === 'document' && i.documentId !== null ? [i.documentId] : [])) : []);
}

function defaultsOf(ctx: WorkspaceContext): Record<string, unknown>[] {
  return [...defaultInvoiceAccounts(ctx)].map(([currency, a]) =>
    'error' in a ? { currency, bankAccountId: null, iban: null, source: null, problem: (a as { reason?: string }).reason ?? a.error } : { currency, bankAccountId: a.bankAccountId, iban: a.iban, source: a.source },
  );
}

/** `list_invoice_accounts`: the account per currency with where it comes from, and what is chosen beside it. */
export function listInvoiceAccounts(ctx: WorkspaceContext): Result {
  return ok({ choice: getSetting(ctx, ACCOUNT_CHOICE_KEY), defaults: defaultsOf(ctx), chosen: choicesOf(ctx) });
}
