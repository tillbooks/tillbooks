/**
 * D243, cluster R (Kasse), R01 the Kassenbuch: the slice's verbs, spread into `ACTIONS` as ONE line.
 */
import type { ActionDef } from './registry.js';
import type { CashActionHelpers } from './cash-actions.js';
import { ok } from '../core/result.js';
import { listMoneyAccounts, moneyAccountsRule } from '../core/cash/book/moneyAccounts.js';
import { archiveReason, listReasons, setReason } from '../core/cash/book/reasons.js';
import { bookCashEntry } from '../core/cash/book/entries.js';
import { cashBook, cashNegativeDays } from '../core/cash/book/book.js';
import { cashEntryFromBeleg } from '../core/cash/book/fromBeleg.js';
import { importCashBook, parseCashBookFile } from '../core/cash/book/importBook.js';
import { cashDepositClearing } from '../core/cash/book/depositClearing.js';

export function cashBookActions(h: CashActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR, BOOL, INT } = h;
  const STR_ARRAY = { type: 'array', items: STR } as const;
  return [
    ctxAction(
      'list_money_accounts',
      'read',
      "List the money accounts a payment may land on: the ledger account of every live Kasse (kind cash) and every live Bankkonto (kind bank), each with id (the ledger account id record_payment takes as bankAccountId), number, name, ref (the register or Bankkonto id) and implicit. While no Bankkonto is registered, 1020 stands in as the implicit bank. rule says which rule is in force (payments.money_accounts: registered, or any_asset, which also accepts any other asset account outside the receivables and VAT accounts). Reads only.",
      ctxSchema({}),
      (ctx) => ok({ rule: moneyAccountsRule(ctx), accounts: listMoneyAccounts(ctx) }),
    ),
    ctxAction(
      'cash_book',
      'read',
      "Read the Kassenbuch of one Kasse (registerId, default the default Kasse) for a period (from, to; default the year to today): every posted entry on the Kasse's ledger account in date order with date, belegNumber (the Belegnummer, or K<n> under ledger.belegnummer_cash_series), text, inMinor (Einnahme), outMinor (Ausgabe), balanceMinor (the running Saldo), the Grund, party and purpose where it was booked with book_cash_entry, eigenbeleg and belegFileIds; plus openingMinor, closingMinor, the totals and negativeDays (the days the Kasse closed below zero). The ledger is the truth: payments, bank deposits and reversals on the Kasse show too. Filters direction (in|out), reasonId (a Grund code), party and text narrow the rows, never the Saldo. savedViewId applies a saved view (entity kind journal_entry). Amounts in the Kasse's own currency, in Rappen. Reads only.",
      ctxSchema({ registerId: STR, from: STR, to: STR, direction: STR, reasonId: STR, party: STR, text: STR, savedViewId: STR }),
      (ctx, input) => cashBook(ctx, input),
    ),
    ctxAction(
      'cash_negative_days',
      'read',
      'List the days a Kasse (registerId, default the default Kasse) closed below zero in a period (from, to), each with its closing balance in Rappen. A negative cash balance is impossible in fact and points to a missing or wrong entry (BVGer A-5892/2018 E. 3.1). Reads only.',
      ctxSchema({ registerId: STR, from: STR, to: STR }),
      (ctx, input) => cashNegativeDays(ctx, input),
    ),
    ctxAction(
      'list_cash_reasons',
      'read',
      "List the Gründe of the Kassenbuch: each with code (what book_cash_entry takes as reasonId), name, direction (in for an Einnahme, out for an Ausgabe), kind (normal; private, booked on the private account of the legal form; transit, Bareinzahlung Bank), counterAccountNumber and vatCode. Until the workspace stores one, the seeded list is answered (stored:false) and stored by the first write. includeArchived lists archived Gründe too. Reads only.",
      ctxSchema({ includeArchived: BOOL }),
      (ctx, input) => ok({ reasons: listReasons(ctx, { includeArchived: input['includeArchived'] === true }) }),
    ),
    ctxAction(
      'book_cash_entry',
      'write:correctable:books',
      "Book one cash Einnahme or Ausgabe in the Kassenbuch: ONE balanced journal entry on the Kasse's ledger account (registerId, default the default Kasse, stored on first use). direction in|out, amountMinor (gross, in Rappen, in the Kasse's currency), date, and either reasonId (a Grund code from list_cash_reasons: it brings the counter account and the VAT code) or counterAccountId (a ledger account id). vatCode overrides the Grund's ('none' books without VAT) and must fit the direction (an output code on an Einnahme, an input code on an Ausgabe), else vat_code_direction_mismatch. party (from whom or to whom) and purpose (what for, on an Ausgabe): missing ones warn (cash.require_party=warn) or refuse needs_party (refuse). An Ausgabe that would make the Kasse close below zero on its date or any later day warns cash_negative (cash.negative_balance=warn) or refuses cash_would_go_negative (refuse). belegFileIds attach stored files; under cash.require_beleg an entry without one needs a text and is marked Eigenbeleg. A replay of idempotencyKey returns the first result and books nothing twice. A mistake is corrected with reverse_entry on the returned entryId, never by an edit.",
      ctxSchema(
        { registerId: STR, direction: STR, amountMinor: INT, date: STR, reasonId: STR, counterAccountId: STR, vatCode: STR, party: STR, purpose: STR, text: STR, belegFileIds: STR_ARRAY, costCenterId: STR, idempotencyKey: STR },
        ['direction', 'amountMinor', 'date', 'idempotencyKey'],
      ),
      (ctx, input) => bookCashEntry(ctx, input),
    ),
    ctxAction(
      'set_cash_reason',
      'write:reversible:internal',
      "Create or change a Grund of the Kassenbuch by code (lowercase letters, digits, underscore): name, direction (in|out), counterAccountNumber (a live account number; not taken by a private Grund, which books on the private account of the legal form) and vatCode (optional, it must fit the direction: an output code on an Einnahme, an input code on an Ausgabe; 'none' for none). An archived Grund comes back. Entries already booked keep the account and code they were booked with. Nothing posts.",
      ctxSchema({ code: STR, name: STR, direction: STR, counterAccountNumber: STR, vatCode: STR, idempotencyKey: STR }, ['code', 'name', 'direction', 'idempotencyKey']),
      (ctx, input) => setReason(ctx, input),
    ),
    ctxAction(
      'archive_cash_reason',
      'write:reversible:internal',
      'Archive a Grund of the Kassenbuch by code: it leaves the entry form; entries booked with it keep it. The way back is set_cash_reason with the same code. Nothing posts.',
      ctxSchema({ code: STR, idempotencyKey: STR }, ['code', 'idempotencyKey']),
      (ctx, input) => archiveReason(ctx, input),
    ),
    ctxAction(
      'cash_entry_from_beleg',
      'read',
      "Turn a captured Kassenbeleg (fileId, a stored file with a capture) into a DRAFT book_cash_entry input: date, amountMinor, party (the supplier), vatCode and a suggested Grund, plus what is missing. Never posts: the draft is booked with book_cash_entry. Answers beleg_to_draft_off while cash.beleg_to_draft is off. Reads only.",
      ctxSchema({ fileId: STR, registerId: STR }, ['fileId']),
      (ctx, input) => cashEntryFromBeleg(ctx, input),
    ),
    ctxAction(
      'cash_deposit_clearing',
      'read',
      "For a bank credit (bankTxnId, an open line of the bank inbox) that shows a cash deposit waiting on the transit account (cash.transit_account, 1090): the target book_bank_line takes to clear it, as { kind: accounts, legs }. case exact: the credit equals the waiting deposit. case fee: the credit is smaller by at most cash.deposit_fee_max_minor (0, the default, is off), so the whole deposit clears and the difference is the bank's fee, a leg on the bank fee account (bank.fee_account, else 6940, else 6900) running against the line, without VAT. case partial or more_than_waiting: the line clears only what it shows; the rest stays on the transit account. Also waitingMinor, shownMinor, feeMinor and the account ids. Refuses not_found, wrong_direction (a debit), no_open_deposit, needs_account (no transit account), unsupported (a foreign-currency line). Reads only: book the line with book_bank_line.",
      ctxSchema({ bankTxnId: STR }, ['bankTxnId']),
      (ctx, input) => cashDepositClearing(ctx, input),
    ),
    ctxAction(
      'parse_cash_book_file',
      'read',
      "Read a cash book from a CSV or Excel file (base64 in content, with filename) WITHOUT booking: the parsed rows (date, text, Einnahme or Ausgabe, Grund, party), the warnings per row, and the book_cash_entry inputs import_cash_book would post. Columns are found by their header (Datum, Text, Einnahme, Ausgabe, Grund, Partei). Reads only.",
      ctxSchema({ content: STR, filename: STR, registerId: STR }, ['content', 'filename']),
      (ctx, input) => parseCashBookFile(ctx, input),
    ),
    ctxAction(
      'import_cash_book',
      'write:correctable:books',
      'Book a cash book read with parse_cash_book_file: each valid row is one book_cash_entry on the Kasse (registerId), keyed per row on idempotencyKey, so a replay or a second import of the same file books nothing twice. Rows with an error are skipped and listed. Each entry is corrected with reverse_entry, never by an edit.',
      ctxSchema({ content: STR, filename: STR, registerId: STR, idempotencyKey: STR }, ['content', 'filename', 'idempotencyKey']),
      (ctx, input) => importCashBook(ctx, input),
    ),
  ];
}
