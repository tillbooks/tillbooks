/**
 * A39 §22 (bk-us-transit): MONEY ON ITS WAY BETWEEN TWO OWN ACCOUNTS. While `bank.transfer_account` names an account, a
 * transfer is proposed onto it instead of onto the other bank account, so each bank's line is booked on its own day, in its
 * own currency: what left one bank and has not reached the other stands there. Empty (the default): one entry for both, as
 * before. Nothing is booked here; it decides what a line is offered and refuses a second booking. §H-TENANT.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { baseCurrencyOf } from '../fx/rates.js';
import { ROLE_ACCOUNT_NUMBER } from '../payments/accounts.js';
import { getSetting } from '../settings/settings.js';
import { normalizeIban } from '../setup/iban.js';
import { HAS_REVERSAL_SQL, signedAmountOf } from './bankLineReads.js';
import type { BankTxnRow } from './bankLines.js';
import { CASH_TRANSIT_SETTING, TRANSFER_ACCOUNT_SETTING } from './transferSettings.js';


interface TransferAccount {
  id: string;
  number: string;
}

const numberIn = (ctx: WorkspaceContext, key: string): string => String(getSetting<string>(ctx, key) ?? '').trim();

/** The account the company named, or null. */
export function transferAccountOf(ctx: WorkspaceContext): TransferAccount | null {
  const number = numberIn(ctx, TRANSFER_ACCOUNT_SETTING);
  if (number === '') return null;
  return (ctx.store.db.prepare('SELECT id, number FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as TransferAccount | undefined) ?? null;
}

/** The accounts the setting named before, the one left first in front. */
function accountsBefore(ctx: WorkspaceContext, now: TransferAccount | null): TransferAccount[] {
  const past = ctx.store.db
    .prepare('SELECT new_value_json AS n FROM workspace_setting_change WHERE workspace_id = ? AND key = ? AND new_value_json IS NOT NULL ORDER BY at, rowid')
    .all(ctx.workspaceId, TRANSFER_ACCOUNT_SETTING) as { n: string }[];
  const byNumber = ctx.store.db.prepare('SELECT id, number FROM account WHERE workspace_id = ? AND number = ?');
  return [...new Set(past.map((p) => String(JSON.parse(p.n)).trim()))]
    .filter((number) => number !== '' && number !== now?.number)
    .flatMap((number) => (byNumber.get(ctx.workspaceId, number) as TransferAccount | undefined) ?? []);
}

/** The ledger account of the own bank account an IBAN names, or null. */
export function ownLedgerOfIban(ctx: WorkspaceContext, iban: string | null | undefined): string | null {
  if (!iban) return null;
  const wanted = normalizeIban(iban);
  const own = ctx.store.db.prepare('SELECT iban, ledger_account_id AS ledgerId FROM bank_account WHERE workspace_id = ? AND iban IS NOT NULL').all(ctx.workspaceId) as { iban: string; ledgerId: string }[];
  return own.find((a) => normalizeIban(a.iban) === wanted)?.ledgerId ?? null;
}

/** One side of a transfer on a transfer account: which bank booked it, and which own account its line names. */
interface Side {
  entryId: string;
  date: string;
  /** What it put on the account, in the line's currency: positive when money left the bank. */
  minor: number;
  currency: string;
  ledgerId: string;
  /** null: no bank line holds the entry, or its line names no account at all. */
  peerLedgerId: string | null;
  /** A bank line booked it, no hand entry. */
  fromLine: boolean;
}

/** Could these be the two sides of one transfer? One currency: the exact amount. Two: no amount can agree, so the direction alone. */
type Half = Omit<Side, 'entryId' | 'date' | 'fromLine'>;
const belong = (a: Half, b: Half): boolean =>
  a.ledgerId !== b.ledgerId &&
  (a.peerLedgerId === null || a.peerLedgerId === b.ledgerId) &&
  (b.peerLedgerId === null || b.peerLedgerId === a.ledgerId) &&
  (a.currency === b.currency ? a.minor === -b.minor : a.minor * b.minor < 0);

const kindOfSide = (s: Side): string => `${s.ledgerId}|${s.peerLedgerId ?? ''}`;

/** The sides no other side sets off. A side whose line names nobody is set off only where one kind of partner is possible. */
function leftOver(sides: readonly Side[]): Side[] {
  const open: Side[] = [];
  for (const side of sides) {
    const at = side.peerLedgerId === null ? -1 : open.findIndex((o) => o.peerLedgerId !== null && belong(o, side));
    if (at < 0) open.push(side);
    else open.splice(at, 1);
  }
  for (let i = 0; i < open.length; i += 1) {
    const mates = open.filter((o) => belong(o, open[i]!));
    const mate = mates[0];
    if (mate === undefined || new Set(mates.map(kindOfSide)).size > 1 || new Set(open.filter((o) => belong(o, mate)).map(kindOfSide)).size > 1) continue;
    open.splice(open.indexOf(mate), 1);
    open.splice(open.findIndex((o) => belong(o, mate)), 1);
    i = -1;
  }
  return open;
}

interface AccountState extends TransferAccount {
  /** The balance in the book's currency. */
  minor: number;
  /** Zero, and what is left over is settled by it (`ofOnePair`). */
  empty: boolean;
  /** At least one side was booked from a bank line that names another own account, or none at all: it did carry transfers. */
  carried: boolean;
  open: Side[];
}

function stateOf(ctx: WorkspaceContext, account: TransferAccount): AccountState {
  const live = `e.workspace_id = @ws AND e.status = 'posted' AND e.reverses_entry_id IS NULL AND NOT ${HAS_REVERSAL_SQL('e.id', 'e.workspace_id')}`;
  const bind = { ws: ctx.workspaceId, account: account.id };
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT t.id AS lineId, e.id AS entryId, e.date AS date, t.debit_minor - t.credit_minor AS minor, t.currency AS currency, b.account_id AS ledgerId,
              (SELECT d.counterparty_iban FROM bank_line_claim c JOIN bank_txn_detail d ON d.bank_txn_id = c.bank_txn_id AND d.workspace_id = c.workspace_id
                WHERE c.workspace_id = e.workspace_id AND c.journal_line_id = b.id AND c.released_at IS NULL) AS iban,
              EXISTS (SELECT 1 FROM bank_line_claim c WHERE c.workspace_id = e.workspace_id AND c.journal_line_id = b.id AND c.released_at IS NULL) AS fromLine
         FROM journal_line t JOIN journal_entry e ON e.id = t.entry_id
         JOIN journal_line b ON b.entry_id = e.id AND b.id <> t.id AND (b.debit_minor - b.credit_minor) * (t.debit_minor - t.credit_minor) < 0
        WHERE ${live} AND t.account_id = @account
          AND EXISTS (SELECT 1 FROM bank_account a WHERE a.workspace_id = e.workspace_id AND a.ledger_account_id = b.account_id)
        ORDER BY e.date, e.rowid`,
    )
    .all(bind) as (Omit<Side, 'peerLedgerId' | 'fromLine'> & { iban: string | null; fromLine: number })[];
  const peers = new Map<string, string | null>();
  const peerOf = (iban: string | null): string | null => {
    if (iban === null) return null;
    if (!peers.has(iban)) peers.set(iban, ownLedgerOfIban(ctx, iban));
    return peers.get(iban) ?? null;
  };
  // A line that names somebody else's account is a payment, not a side of a transfer: it only moves the balance. So
  // does one between two bank accounts that share a ledger account.
  const sides = rows.map(({ iban, ...r }): Side => ({ ...r, fromLine: r.fromLine === 1, peerLedgerId: peerOf(iban) })).filter((s, i) => s.peerLedgerId !== s.ledgerId && (s.peerLedgerId !== null || !rows[i]!.iban));
  const { minor } = ctx.store.db
    .prepare(
      `SELECT COALESCE(SUM(t.base_debit_minor - t.base_credit_minor), 0) AS minor FROM journal_line t JOIN journal_entry e ON e.id = t.entry_id
        WHERE e.workspace_id = @ws AND e.status = 'posted' AND t.account_id = @account`,
    )
    .get(bind) as { minor: number };
  const open = leftOver(sides);
  const empty = minor === 0 && ofOnePair(open);
  return { ...account, minor, empty, carried: sides.some((s) => s.fromLine), open: empty ? [] : open };
}

/**
 * Do these sides concern one pair of own accounts at most? With a balance of zero they then set each other off: one credit
 * for two transfers, a fee booked out, an opening. Sides of two pairs do not, whatever they add up to,
 * and neither do money sent and money sent back that only one bank has booked: neither has reached the other.
 */
function ofOnePair(sides: readonly Side[]): boolean {
  const pairs = new Set(sides.filter((s) => s.peerLedgerId !== null).map((s) => [s.ledgerId, s.peerLedgerId].sort().join('|')));
  const banks = new Set(sides.flatMap((s) => (s.peerLedgerId === null ? [s.ledgerId] : [s.ledgerId, s.peerLedgerId])));
  const thereAndBack = sides.some((s) => sides.some((o) => o.ledgerId === s.ledgerId && o.minor * s.minor < 0));
  return !thereAndBack && pairs.size <= 1 && banks.size <= 2;
}

/** What stands on the account named now, or null, and on those named before that are not empty. */
export interface TransferAccounts {
  now: AccountState | null;
  before: AccountState[];
}

export function transferAccounts(ctx: WorkspaceContext): TransferAccounts {
  const now = transferAccountOf(ctx);
  return {
    now: now === null ? null : stateOf(ctx, now),
    before: accountsBefore(ctx, now)
      .map((a) => stateOf(ctx, a))
      .filter((a) => !a.empty),
  };
}

/** The side on one of the accounts that this line may be the arrival of, the oldest first, or null. `from`: the own ledger account the line names. */
export function sideWaitingFor(on: TransferAccounts, row: BankTxnRow, bankLedgerId: string, from: string | null): { account: TransferAccount; entryId: string; entryDate: string; currency: string } | null {
  const mine = { ledgerId: bankLedgerId, peerLedgerId: from, currency: row.currency, minor: -signedAmountOf(row) };
  for (const account of [...on.before, ...(on.now === null ? [] : [on.now])]) {
    // On an account that carried no transfer TILL can tell, only the very amount speaks for one.
    const side = account.open.find((s) => belong(s, mine) && (account.carried || account === on.now || s.currency === mine.currency));
    if (side !== undefined) return { account: { id: account.id, number: account.number }, entryId: side.entryId, entryDate: side.date, currency: side.currency };
  }
  return null;
}

/**
 * The account a transfer between these two goes through, or null for one entry. The one its other side waits on, else one
 * named before that is still in use, else the one named now. Never where TILL has not seen a line of the other account:
 * nothing would clear it; and for an archived one only while something stands there.
 */
export function transferRoute(ctx: WorkspaceContext, on: TransferAccounts, row: BankTxnRow, bankLedgerId: string, otherLedgerId: string): TransferAccount | null {
  if (on.now === null && on.before.length === 0) return null;
  const other = ctx.store.db
    .prepare(
      `SELECT MAX(a.archived = 0) AS active, MAX(EXISTS (SELECT 1 FROM bank_txn t WHERE t.workspace_id = a.workspace_id AND t.bank_account_id = a.id)) AS seen
         FROM bank_account a WHERE a.workspace_id = ? AND a.ledger_account_id = ?`,
    )
    .get(ctx.workspaceId, otherLedgerId) as { active: number | null; seen: number | null };
  if (other.seen !== 1) return null;
  const waits = sideWaitingFor(on, row, bankLedgerId, otherLedgerId);
  if (waits !== null) return waits.account;
  const inUse = on.before.find((a) => a.carried);
  if (inUse !== undefined) return inUse;
  return on.now !== null && (other.active === 1 || !on.now.empty) ? on.now : null;
}

/** A leg straight onto the other bank account while money stands on the account in between could book the transfer twice. */
export function transferOnItsWay(ctx: WorkspaceContext, row: BankTxnRow, bankLedgerId: string, otherLedgerId: string): Err | null {
  const on = transferAccounts(ctx);
  if (on.before.length === 0 && (on.now === null || on.now.empty)) return null;
  const through = transferRoute(ctx, on, row, bankLedgerId, otherLedgerId);
  if (through === null) return null;
  const waits = sideWaitingFor(on, row, bankLedgerId, otherLedgerId);
  return err('transfer_on_its_way', {
    bankTxnId: row.id,
    ...(waits === null ? {} : { entryId: waits.entryId }),
    accountId: through.id,
    accountNumber: through.number,
    setting: TRANSFER_ACCOUNT_SETTING,
    reason: `money between own accounts stands on account ${through.number}; book this line to that account, not to the other bank account, or say anotherTransfer: true if neither side of its transfer goes there`,
  });
}

/** Is this the account transfers go through, now or before? */
export function isTransferAccount(ctx: WorkspaceContext, accountId: string): boolean {
  const now = transferAccountOf(ctx);
  return now?.id === accountId || accountsBefore(ctx, now).some((a) => a.id === accountId);
}

interface OnItsWay {
  accountId: string;
  accountNumber: string;
  currency: string;
  minor: number;
}

/** What is on the transfer account at the end of a day, in the book's currency; an account named before, while money stands on it. */
export function moneyOnItsWay(ctx: WorkspaceContext, asOf: string): OnItsWay[] {
  const now = transferAccountOf(ctx);
  const currency = baseCurrencyOf(ctx);
  const read = ctx.store.db.prepare(
    `SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) AS minor FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
      WHERE e.workspace_id = ? AND e.status = 'posted' AND e.date <= ? AND l.account_id = ?`,
  );
  return [...(now === null ? [] : [now]), ...accountsBefore(ctx, now)]
    .map((a) => ({ accountId: a.id, accountNumber: a.number, currency, minor: (read.get(ctx.workspaceId, asOf, a.id) as { minor: number }).minor }))
    .filter((a) => a.accountId === now?.id || a.minor !== 0);
}

/** Why a value of the setting is refused: a reason while money stands on the account it leaves; and the new one must be an asset account of its own, not one that holds something else. */
export function refuseTransferAccount(ctx: WorkspaceContext, key: string, value: unknown, reason: string): Err | null {
  const number = String(value).trim();
  const now = transferAccountOf(ctx);
  const left = now === null || now.number === number || reason !== '' ? null : stateOf(ctx, now);
  if (now !== null && left !== null && !left.empty) {
    return err('reason_required', { key, value, why: 'money_on_its_way', accountNumber: now.number, minor: left.minor, reason: `${left.minor === 0 ? 'transfers that have not reached the other bank yet stand' : 'money stands'} on account ${now.number}: say why it changes now. TILL keeps using that account until it is empty.` }) as Err;
  }
  if (number === '') return null;
  const refused = (reason: string): Err => err('invalid_setting_value', { key, value, accountNumber: number, reason }) as Err;
  const row = ctx.store.db.prepare('SELECT id, type, archived FROM account WHERE workspace_id = ? AND number = ?').get(ctx.workspaceId, number) as { id: string; type: string; archived: number } | undefined;
  if (row === undefined) return refused('missing');
  if (row.archived === 1) return refused('archived');
  if (row.type !== 'asset') return refused('not_an_asset_account');
  if (Object.values(ROLE_ACCOUNT_NUMBER).includes(number)) return refused('reserved_account');
  if (number === numberIn(ctx, CASH_TRANSIT_SETTING)) return refused('holds_cash_deposits');
  const register = ctx.store.db
    .prepare('SELECT 1 FROM bank_account WHERE workspace_id = @ws AND ledger_account_id = @id UNION SELECT 1 FROM cash_register WHERE workspace_id = @ws AND ledger_account_id = @id')
    .get({ ws: ctx.workspaceId, id: row.id });
  return register === undefined ? null : refused('bank_or_cash_account');
}

/** `cash.transit_account` may not be the same account: a deposit is matched against the whole balance that waits on it. */
export function refuseCashTransitAccount(ctx: WorkspaceContext, key: string, value: unknown): Err | null {
  const number = String(value).trim();
  return number !== '' && number === numberIn(ctx, TRANSFER_ACCOUNT_SETTING) ? (err('invalid_setting_value', { key, value, accountNumber: number, reason: 'holds_transfers' }) as Err) : null;
}
