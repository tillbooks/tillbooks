/**
 * D243, cluster R (Kasse), R06 several Kassen and rights, R07 procedure: the slice's verbs, spread into
 * `ACTIONS` as ONE line. Engine: `src/core/cash/admin/`.
 */
import type { ActionDef } from './registry.js';
import type { CashActionHelpers } from './cash-actions.js';
import { ok } from '../core/result.js';
import {
  archiveCashRegister,
  cashProcedure,
  createCashRegister,
  listCashTransfers,
  transferCash,
  unarchiveCashRegister,
  updateCashRegister,
} from '../core/cash/admin/index.js';

export function cashAdminActions(h: CashActionHelpers): ActionDef[] {
  const { ctxAction, ctxSchema, STR, INT } = h;
  const NULLABLE_STR = { type: ['string', 'null'] } as const;
  return [
    ctxAction(
      'create_cash_register',
      'write:reversible:books',
      "Create a further Kasse (a market stall, a second till) or a Tresor (kind 'safe'), on its own ledger asset account with its own cash book, count and close. name (1 to 80 characters); kind 'till' (default) or 'safe'; currency (ISO code, default the base currency); the account: ledgerAccountId (a live asset account no Kasse or Bankkonto uses), or accountNumber (taken or created as an asset account), or neither (the next free number 1001 to 1009 is created); costCenterId (the Filiale, per the setting cash.register_cost_center); floatMinor (the change float in Rappen that stays after the close, default the setting cash.float_minor). While cash.registers is 'one' a second Kasse or a Tresor is refused module_disabled; a foreign currency needs cash.foreign_currency 'on'. The book's implicit Kasse on 1000 is stored first, so it stays the default one. Needs manage_chart. Posts nothing. The way back is archive_cash_register (a Kasse without money).",
      ctxSchema(
        { name: STR, kind: STR, currency: STR, ledgerAccountId: STR, accountNumber: STR, costCenterId: STR, floatMinor: INT, idempotencyKey: STR },
        ['name', 'idempotencyKey'],
      ),
      (ctx, input) => createCashRegister(ctx, input),
    ),
    ctxAction(
      'update_cash_register',
      'write:reversible:books',
      "Change a Kasse: rename it (name), set its change float (floatMinor, Rappen, read by the day close) or its cost centre (costCenterId, null clears it, per cash.register_cost_center). Kind, currency and account stay as created. registerId 'default' names the default Kasse (stored first when it is still implicit). An archived Kasse is refused register_archived. Answers changed:false when nothing differs. Needs manage_chart. Posts nothing. The way back is update_cash_register with the previous values.",
      ctxSchema({ registerId: STR, name: STR, floatMinor: INT, costCenterId: NULLABLE_STR, idempotencyKey: STR }, ['registerId', 'idempotencyKey']),
      (ctx, input) => updateCashRegister(ctx, input),
    ),
    ctxAction(
      'archive_cash_register',
      'write:reversible:books',
      'Archive a Kasse that no longer holds money: it leaves the live list and the payment accounts, and keeps its account, its cash book and its history (an archive is a status, never a delete). Refused register_not_empty while its posted balance is not zero (move the cash first with transfer_cash), and register_is_default for the default Kasse. Needs manage_chart. Posts nothing. The way back is unarchive_cash_register.',
      ctxSchema({ registerId: STR, idempotencyKey: STR }, ['registerId', 'idempotencyKey']),
      (ctx, input) => archiveCashRegister(ctx, input),
    ),
    ctxAction(
      'unarchive_cash_register',
      'write:reversible:books',
      'Bring an archived Kasse back into the live list and the payment accounts, with its cash book and history as they were. Refused needs_account when its ledger account was archived meanwhile. Needs manage_chart. Posts nothing. The way back is archive_cash_register.',
      ctxSchema({ registerId: STR, idempotencyKey: STR }, ['registerId', 'idempotencyKey']),
      (ctx, input) => unarchiveCashRegister(ctx, input),
    ),
    ctxAction(
      'transfer_cash',
      'write:correctable:books',
      "Move cash from one Kasse to another (the drawer's surplus into the Tresor): ONE balanced journal entry, the target Kasse's account debited and the source's credited, without VAT, dated date (YYYY-MM-DD), amountMinor in Rappen (or cents of the Kassen's currency), text optional (default 'Geldtransfer <from> an <to>'). fromRegisterId / toRegisterId: a register id or 'default'. Refused: same_register, currency_mismatch (two currencies are an exchange, not a transfer), register_archived. A source that would go negative answers ok with warnings ['source_negative'] (refused negative_balance where cash.negative_balance reads 'refuse'). Two EUR Kassen book in EUR, converted at fxRate or the stored rate of the day (needs_fx_rate otherwise). Needs cash.enter (a cashier needs no general posting right). Idempotent on idempotencyKey. The way back is reverse_entry of the returned entryId.",
      ctxSchema(
        { fromRegisterId: STR, toRegisterId: STR, amountMinor: INT, date: STR, text: STR, fxRate: STR, idempotencyKey: STR },
        ['fromRegisterId', 'toRegisterId', 'amountMinor', 'date', 'idempotencyKey'],
      ),
      (ctx, input) => transferCash(ctx, input),
    ),
    ctxAction(
      'list_cash_transfers',
      'read',
      'List the cash transfers between Kassen, newest first: each with transferId, fromRegisterId, toRegisterId, amountMinor, currency, date, text, the journal entryId and who made it. registerId narrows to the transfers of one Kasse. Needs cash.read. Reads only.',
      ctxSchema({ registerId: STR }),
      (ctx, input) =>
        ok({ transfers: listCashTransfers(ctx, typeof input['registerId'] === 'string' ? input['registerId'] : undefined) }),
    ),
    ctxAction(
      'cash_procedure',
      'read',
      "The Kasse's written procedure (Arbeitsanweisung, GeBüV Art. 4), generated from the settings in force: one section per settings area and one paragraph per cash.*, pos.* and vouchers.* setting, each with its key, the value in force, whether it is the default, what it does and the legal source it names; then the Kassen (name, kind, currency, account, float). lang 'de-CH' (default) or 'en'; format 'text' (default) or 'markdown'. Refused module_disabled while cash.procedure_doc is 'off'. Needs cash.read. Reads only.",
      ctxSchema({ lang: STR, format: STR }),
      (ctx, input) => cashProcedure(ctx, input),
    ),
  ];
}
