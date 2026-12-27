/**
 * A19, the bank-account verb surface: the register reachable from every shipped face.
 *
 * Eight verbs: the six §7 enumerates, plus `unarchive_bank_account` (finding F12), which §7 assumed
 * A19 had by parity with A01 and which nothing had ever built (archiving was therefore irreversible
 * from every face), plus `preview_bank_opening_balance` (owner decision D43/B2), the read half of
 * `set_bank_opening_balance`. §6 and US-A19.4 ask for a base-currency readout before the opening
 * balance is booked, and the design proposed shipping without one because no preview verb existed;
 * the owner declined, because the click it defers verification past posts an immutable entry. `validateIban` is deliberately NOT among them: it is a
 * pure predicate A18/A20/A21 call in-process, and exposing it would invite an agent to pre-validate
 * an IBAN and then send a different one, splitting the check from the write it is supposed to guard.
 * `create_bank_account` validates the IBAN it actually stores, which is the only place the answer
 * can be trusted.
 *
 * ONE NAMING RULE, and it is the whole reason this file reads carefully. A14 already ships a field
 * called `bankAccountId` meaning the LEDGER account money moved on. Here `bankAccountId` is a
 * `bank_account` row and the ledger link is `ledgerAccountId`. A tool description is the only thing
 * an agent has to pick a verb and fill a field with, so every description below says which of the
 * two it wants, in the product's own words: the account is a **Bankkonto**, the thing it maps to is
 * the **verknüpftes Konto**, and retiring one is **archivieren**, never "löschen".
 *
 * The opening balance is a SEPARATE verb from create, and that is a contract, not a convenience
 * (Pattern P8, spec US-A19.6): an agent registering an account from an instruction must not be able
 * to move money as a side effect of creating a master-data row. Confirming an opening balance is its
 * own explicit act with its own idempotency key.
 *
 * Defined here rather than inline in `registry.ts` for the reason §H-FX and A14 both established:
 * the registry is the one append-only tool list and several agents append to it at once, so the
 * smaller the hunk the cheaper the merge. The helpers arrive as a parameter to keep the module
 * graph acyclic.
 */

import type { ActionDef, ActionInput, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import {
  updateBankAccount,
  setBankOpeningBalance,
  previewBankOpeningBalance,
  archiveBankAccount,
  unarchiveBankAccount,
  listBankAccounts,
  bankAccountBalances,
  bankAccountUses,
  getBankAccount,
} from '../core/banking/index.js';
import { archiveEmptyBankAccount, registerBankAccount } from '../core/onboarding/index.js';
import { listInvoiceAccounts, setInvoiceAccount } from '../core/sales/invoiceAccount.js';
import type { ActionKind } from './actionKind.js';

export interface BankActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  INT: { readonly type: 'integer' };
  BOOL: { readonly type: 'boolean' };
}

export function bankActions(h: BankActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT, BOOL } = h;

  const as = <T>(input: ActionInput): T => input as unknown as T;

  return [
    ctxAction(
      'create_bank_account',
      'write:correctable:books',
      'Register a Bankkonto: validates the IBAN (ISO 13616 mod-97), derives whether it is a QR-IBAN (QR-IID 30000 to 31999, receive-only), and links it to a money account in the chart (ledgerAccountId: an asset account of the group 100 Flüssige Mittel, e.g. 1020 Bankkonto). Any other account (Forderungen, their Delkredere, stock, securities) is refused needs_ledger_account with reason not_a_money_account, and possibleAccounts names the ones that fit. The currency must exist (invalid_input, reason unknown_currency) and the name must show a character. An IBAN stands once per company (duplicate_iban); an archived Bankkonto with this IBAN and nothing on it comes back with the values given (broughtBack: true), one with something on it is refused with archived: true: unarchive_bank_account brings that one back as it was. Does NOT set an opening balance: that is set_bank_opening_balance.',
      ctxSchema(
        { name: STR, iban: STR, currency: STR, ledgerAccountId: STR, idempotencyKey: STR },
        ['name', 'iban', 'ledgerAccountId'],
      ),
      (ctx, input) => registerBankAccount(ctx, as(input)),
    ),
    ctxAction(
      'update_bank_account',
      'write:reversible:books',
      'Rename a Bankkonto or correct its details. A new verknüpftes Konto must be a money account, as for create_bank_account. A value sent unchanged is no change. account_in_use { field, reason, entryId, entryDate } refuses what stands on the books: opening_balance_posted (a standing first balance holds IBAN, currency and verknüpftes Konto), payment_batch (a draft or generated run, batchId, holds IBAN and currency: discard it or mark it paid), booked (a booking of this account holds currency and verknüpftes Konto: reverse it, correct the account, book again; mayBecome names the one currency the bank states, which stays allowed), unproven_booking (entries on the verknüpftes Konto that no bank account linked to it claims, entered since the link was set; entryId is the oldest, seen says how many and marks exactly these: a PERSON who knows they all belong to another account passes overrideReason and overrideSeen, the seen just read, both kept with the change; when the bookings are others by then it is refused again; an agent is refused human_only and can only propose it to a person). list_bank_accounts shows the same as locked. The name stays editable for good. lowestBalanceMinor (integer hundredths in the account\'s currency, negative for a credit limit, null takes it away) books and refuses nothing: bank_account_balances says belowLowest and Pendenzen shows it; a new currency without a new amount takes it away (lowestBalanceCleared: true). A changed IBAN, currency or link keeps its old and new value: config_history with object bankAccounts.<bankAccountId>.iban, .currency or .ledgerAccountId.',
      ctxSchema(
        { bankAccountId: STR, name: STR, iban: STR, currency: STR, ledgerAccountId: STR, lowestBalanceMinor: { type: ['integer', 'null'] }, overrideReason: STR, overrideSeen: STR, idempotencyKey: STR },
        ['bankAccountId'],
      ),
      (ctx, input) => updateBankAccount(ctx, as(input)),
    ),
    ctxAction(
      'set_bank_opening_balance',
      'write:correctable:books',
      "Post a Bankkonto's opening balance as a balanced journal entry (the bank account against 9100 Eröffnungsbilanz), in integer Rappen. One stands at a time (opening_balance_already_set). To correct it, reverse its entry (reverse_entry with openingEntryId, dated on its own day) and call this again with a NEW idempotencyKey. Explicitly confirmed and idempotent: re-sending the same idempotencyKey returns the original entry, also once that entry is reversed, and never posts twice. Refused account_already_opened while another opening of the verknüpftes Konto stands: an opening balance sheet, a migration, or the first balance of another Bankkonto on the same account, such as the QR-IBAN of the same bank account (openings names each entry, its day and what booked it). An fxRate far from the last one of its currency is booked and named in `warnings` (rate_far_from_last), as preview_bank_opening_balance names it before.",
      ctxSchema(
        {
          bankAccountId: STR,
          amountMinor: INT,
          currency: STR,
          date: STR,
          fxRate: STR,
          idempotencyKey: STR,
        },
        ['bankAccountId', 'amountMinor', 'date', 'idempotencyKey'],
      ),
      (ctx, input) => setBankOpeningBalance(ctx, as(input)),
    ),
    ctxAction(
      'preview_bank_opening_balance',
      'read',
      "Show what set_bank_opening_balance WOULD post for a Bankkonto, in the workspace base currency, without posting anything: the base amount, the rate it converted on (with `warnings` rate_far_from_last when the fxRate given is more than fx.rate_check_percent away from the last one of its currency: check it; a warning that came or went since is a different answer, so the digest is stale), and the two legs (the Bankkonto's verknüpftes Konto against 9100 Eröffnungsbilanz). It runs the posting's own arithmetic, so the FIGURE cannot disagree, and it answers the same refusals the posting answers for the state it reads (needs_account for a missing or archived 9100, currency_mismatch, opening_balance_already_set, account_already_opened, needs_fx_rate, period_locked). It is not a promise about the posting. It checks no capability, so a caller without the post right gets the full figure here, and at set_bank_opening_balance that caller is refused permission_denied at every amount, including the zero one that books no journal entry; that refusal is not always the FIRST one, because an unknown Bankkonto, an opening balance already set, or (above zero only) a missing 9100 is answered before the capability is consulted, and an idempotencyKey that replays an already-completed call still replays. It also holds no state, so a period locked, a 9100 archived or another actor posting in between still refuses there. Takes no idempotency key and can never post: use it before Buchen, because a posted opening balance is immutable and its only correction is a reversing entry.",
      ctxSchema(
        { bankAccountId: STR, amountMinor: INT, currency: STR, date: STR, fxRate: STR },
        ['bankAccountId', 'amountMinor', 'date'],
      ),
      (ctx, input) => previewBankOpeningBalance(ctx, as(input)),
    ),
    ctxAction(
      'archive_bank_account',
      'write:reversible:internal',
      'Archivieren: hide a closed Bankkonto from pickers while keeping it referenceable by historical statements and entries. Never deletes the account. When invoices to come were paid into it, `invoices` says per currency what happens to them now: still_named (the IBAN of the company profile is this one, so new QR-bills go on carrying it until set_creditor_profile changes it), refused (none is issued in that currency until another account is named, e.g. in invoices.bank_account_by_currency) or without_payment_part. onlyIfEmpty true archives it only while nothing hangs on it (no statement, entry, opening balance, payment, issued invoice, plan, waiting proposal, connection or setting names it) and answers bank_account_not_empty otherwise: the way back after creating one by mistake.',
      ctxSchema({ bankAccountId: STR, onlyIfEmpty: BOOL, idempotencyKey: STR }, ['bankAccountId']),
      (ctx, input) => (input.onlyIfEmpty === undefined || input.onlyIfEmpty === false ? archiveBankAccount(ctx, as(input)) : archiveEmptyBankAccount(ctx, as(input))),
    ),
    ctxAction(
      'unarchive_bank_account',
      'write:reversible:internal',
      'Wiederherstellen: put an archived Bankkonto back in the pickers. The inverse of archive_bank_account, and a Bankkonto that is already active stays active (no rejection). Nothing about the account changes: this only clears the archived flag.',
      ctxSchema({ bankAccountId: STR, idempotencyKey: STR }, ['bankAccountId']),
      (ctx, input) => unarchiveBankAccount(ctx, as(input)),
    ),
    ctxAction(
      'list_bank_accounts',
      'read',
      'List this workspace\'s Bankkonten with their IBAN, currency, verknüpftes Konto, QR-IBAN flag and the opening balance that stands (a reversed one is not shown; reversedOpeningEntryId names it while no entry stands). A Bankkonto linked to an account that is no money account carries ledgerAccountProblem and works as before: tell the person. Archived accounts are excluded unless includeArchived is true. savedViewId applies a saved view (G00): its stored filters are merged underneath any filter named explicitly here.',
      ctxSchema({ includeArchived: BOOL, savedViewId: STR }),
      (ctx, input) => listBankAccounts(ctx, as(input)),
    ),
    ctxAction(
      'get_bank_account',
      'read',
      'Read one Bankkonto, including whether its IBAN is a QR-IBAN and therefore receive-only (a QR-IBAN may only be credited, never used as a debit account), and ledgerAccountProblem when its verknüpftes Konto is no money account.',
      ctxSchema({ bankAccountId: STR }, ['bankAccountId']),
      (ctx, input) => getBankAccount(ctx, as(input)),
    ),
    ctxAction(
      'bank_account_uses',
      'read',
      'What still hangs on a Bankkonto, asked before it is archived or when the bank changes: the currencies whose new invoices go into it (invoices, each with its source), the company profile, customers and draft invoices it is chosen for, open invoices on record as asking for it (openInvoices, askedBy: invoice, reminder, or next_reminder when one issued without a payment part will name it), open invoices whose account is not on record (openInvoicesNotOnRecord: taken over from another program, issued by an earlier version, reminded without a recorded account, or printed with an IBAN no Bankkonto of the book has today; they may ask for any account, so they stand on every one), payment runs not finished, wage payments prepared and not released (wageRunsWaiting), planned flows, bank connections, settings naming it, bank lines not booked, and what the books hold on it. It does not judge whether the account may be closed: a person decides that from the list. Lists name at most 50, count counts all. paidInSince (a day) adds paidIn: who still paid into its verknüpftes Konto since then, to be told the new IBAN. It changes nothing and archiving is never held back by it.',
      ctxSchema({ bankAccountId: STR, paidInSince: STR }, ['bankAccountId']),
      (ctx, input) => bankAccountUses(ctx, as(input)),
    ),
    ctxAction(
      'list_invoice_accounts',
      'read',
      'Which Bankkonto the invoices to come are paid into: per currency of a payment part (defaults: the account, and its source: mapping, currency_account or workspace, the IBAN of the company profile; problem says why none can), and what is chosen beside it for customers and draft invoices (chosen). choice is the setting invoices.bank_account_choice. An issued invoice keeps the account it was issued with.',
      ctxSchema({}),
      (ctx) => listInvoiceAccounts(ctx),
    ),
    ctxAction(
      'set_invoice_account',
      'write:reversible:internal',
      'Choose the Bankkonto invoices to come are paid into, for exactly one of: currency (the default of CHF or EUR; it writes that one currency into invoices.bank_account_by_currency), contactId (this customer, in the account\'s currency; needs invoices.bank_account_choice per_customer or per_invoice), documentId (this one draft invoice; needs per_invoice), or replacesBankAccountId (the change of bank: the currency whose new invoices went into the old account, and every customer and draft it was chosen for, name the new one; defaults says where each currency goes afterwards, notMoved counts choices in a currency the new account does not hold, issuedWithoutAccount the open invoices without a payment part whose reminders name the new one; companyProfileNamesOld true means the company profile still holds the old IBAN, which set_creditor_profile changes). bankAccountId null takes a choice away and always works. The narrowest choice wins: invoice, customer, currency, then the company profile. A chosen account that is archived, in another currency or outside CH and LI refuses the issue, it never falls back. The account printed on an issued invoice stays. An agent proposes it and a person approves.',
      ctxSchema(
        { bankAccountId: { type: ['string', 'null'] }, currency: STR, contactId: STR, documentId: STR, replacesBankAccountId: STR, reason: STR, idempotencyKey: STR },
      ),
      (ctx, input) => setInvoiceAccount(ctx, as(input)),
    ),
    ctxAction(
      'bank_account_balances',
      'read',
      "What is on each Bankkonto as of a day (asOf, default today): booksMinor (the books at the end of that day, in the account's currency), the last statement up to that day (lastStatementDay, statementAgeDays, statementOverdue under the setting bank.statement_max_age_days) and bank, the comparison at the last statement that states a balance: day, bankMinor, booksMinor, the bank lines nobody has booked yet (openCount, openMinor), differenceMinor = bank - books - open, and verdict: agrees, open_lines (the open lines explain all of it), differs, or unknown with a reason (no_statement, no_balance, currency_differs, partly_no_balance, statements_of_different_days, several_currencies, foreign_amount_unknown, archived_beside_live); bank.booksMinor is null with it. Several Bankkonten on ONE ledger account share its balance: it stands once, on the first, and the others have booksMinor null and countedIn, so add booksMinor up without fear of counting twice, one currency at a time. booksMinor is also null when nobody can tell it (noBooksReason several_currencies or foreign_amount_unknown): say so, never 0. lowestBalanceMinor is what update_bank_account set; belowLowest holds the books of the day against it (judgedBy books), or the last statement (judgedBy statement, of judgedDay) where nobody can tell what the books hold on this account alone; null when neither says it. An archived Bankkonto is listed with includeArchived, or when the books still hold money on it and no live one stands on its ledger account. onItsWay lists what stands on the account bank.transfer_account names (accountNumber, minor in the book's currency): transfers that left one own bank account and have not reached the other, and differences of the rate nobody booked out; an account named before is in it while money stands on it. Empty while none is named.",
      ctxSchema({ asOf: STR, includeArchived: BOOL }),
      (ctx, input) => bankAccountBalances(ctx, as(input)),
    ),
  ];
}
