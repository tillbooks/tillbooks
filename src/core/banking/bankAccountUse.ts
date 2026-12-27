/**
 * WHAT HOLDS A BANKKONTO'S IBAN, CURRENCY AND VERKNÜPFTES KONTO (B1, ERP-ERRORS-2312).
 *
 * Every booking made through a bank account lands on the link as it stands that day, so a link moved in between splits one
 * account's money over two ledger accounts. The paper is `docs/planning/lane-rulings/bank-account-link-design.md`.
 *
 * ASKED OF THE LEDGER, NOT OF THE DOORS. Three lists of who books on a bank account were wrong. So a line that STANDS on
 * the linked ledger account holds the link, whoever wrote it, unless it provably belongs to another Bankkonto on the same
 * account. Asked LINE by line: one entry can pay from two bank accounts. The proofs below only say WHOSE a line is. A door
 * missing there still holds the link, as `unproven`. Two proofs count both: a bank line of B that claims the entry of A's
 * payment run does not free A.
 *
 *  - OWN: a line of this Bankkonto claims it, or it is its first balance, or the entry of a run, an advance or a credit
 *    that names it. Holds at any age, and nothing passes it but taking the booking back.
 *  - OTHER'S: the same proof for another Bankkonto on the same ledger account, archived or not. Holds nothing here.
 *  - UNPROVEN: every other line that stands since the link was last set or later; a storno taken back stands since that day.
 *    A book that is years old does not lock a Bankkonto registered today. A person can pass it with a reason, because it may
 *    be the other account's, and names what they saw (`seen`), so a later booking is not passed with it.
 *
 * STANDS is the reversal chain's «live now» and never «has no reversal»: a storno taken back makes the entry stand again. A storno itself is
 * read through what it mirrors, and a revaluation (`source = 'fx'`) moves no money, so neither counts.
 *
 * Pure reads, §H-TENANT on every query.
 */

import { createHash } from 'node:crypto';

import type { WorkspaceContext } from '../context.js';
import { isLiveNowChain, reversalChainOf } from '../ledger/reversalChain.js';
import type { ChainMember } from '../ledger/reversalChain.js';
import { FX_SOURCE } from '../ledger/postEntry.js';
import { ledgerLinkSince } from './bankAccountTrace.js';

export type BankAccountKeyField = 'iban' | 'currency' | 'ledgerAccountId';

export interface FieldHold {
  reason: 'opening_balance_posted' | 'payment_batch' | 'booked' | 'unproven_booking';
  entryId?: string;
  entryDate?: string;
  batchId?: string;
  /** `unproven_booking` only: how many bookings, and a mark of exactly these lines, `<n>:<mark>`. The override repeats it. */
  seen?: string;
  /** `currency` only: the one currency the bank itself states. The account may still take this one. */
  mayBecome?: string;
}

export type BankAccountHolds = Partial<Record<BankAccountKeyField, FieldHold>>;

export interface LinkedAccount {
  id: string;
  currency: string;
  ledger_account_id: string;
  created_at: string;
}

/** The keys `set_bank_opening_balance` posts under; the entry is read by it, since the row names only the last one. */
export const BANK_OPENING_KEY_PREFIX = 'bank-opening';

interface EntryOnLedger {
  entryId: string;
  entryDate: string;
}

/** Whose ONE line is: the bank line that claims it. A collective entry can hold lines of several bank accounts. */
const LINE_PROOF = `SELECT c.journal_line_id AS lineId, t.bank_account_id AS bankAccountId
     FROM bank_line_claim c
     JOIN bank_txn t ON t.workspace_id = c.workspace_id AND t.id = c.bank_txn_id
     JOIN journal_line l ON l.id = c.journal_line_id AND l.account_id = @ledger
    WHERE c.workspace_id = @ws AND c.released_at IS NULL`;

/** Whose an ENTRY is: every other way a booking names the `bank_account` row it was made for (a first balance names it in its
 *  key, `ownersOn`). It counts beside a claim. */
const ENTRY_PROOFS: readonly string[] = [
  `SELECT p.journal_entry_id AS entryId, m.bank_account_id AS bankAccountId
     FROM reconciliation_match m JOIN payment p ON p.workspace_id = m.workspace_id AND p.id = m.payment_id
    WHERE m.workspace_id = @ws`,
  `SELECT p.journal_entry_id AS entryId, b.bank_account_id AS bankAccountId
     FROM payment_batch b
     JOIN payment_batch_item i ON i.workspace_id = b.workspace_id AND i.batch_id = b.id
     JOIN payment p ON p.workspace_id = i.workspace_id AND p.id = i.posted_payment_id
    WHERE b.workspace_id = @ws`,
  'SELECT r.entry_id AS entryId, r.bank_account_id AS bankAccountId FROM payroll_net_pay_runs r WHERE r.workspace_id = @ws',
  `SELECT p.journal_entry_id AS entryId, r.bank_account_id AS bankAccountId
     FROM payroll_net_pay_runs r
     JOIN payroll_net_pay_claims c ON c.workspace_id = r.workspace_id AND c.run_id = r.id
     JOIN payment p ON p.workspace_id = c.workspace_id AND p.id = c.payment_id
    WHERE r.workspace_id = @ws`,
  'SELECT a.entry_id AS entryId, a.bank_account_id AS bankAccountId FROM payroll_advances a WHERE a.workspace_id = @ws',
];

type Owners = Map<string, Set<string>>;

/** Line, and entry, to the Bankkonten LINKED TO THIS LEDGER ACCOUNT it is proven to belong to. */
function ownersOn(ctx: WorkspaceContext, ledgerAccountId: string): { ofLine: Owners; ofEntry: Owners } {
  const read = (proof: string, column: 'lineId' | 'entryId'): Owners => {
    const owners: Owners = new Map();
    const rows = ctx.store.db
      .prepare(
        `SELECT DISTINCT p.${column} AS id, p.bankAccountId FROM (${proof}) p
           JOIN bank_account ba ON ba.workspace_id = @ws AND ba.id = p.bankAccountId AND ba.ledger_account_id = @ledger
          WHERE p.${column} IS NOT NULL`,
      )
      .all({ ws: ctx.workspaceId, ledger: ledgerAccountId }) as { id: string; bankAccountId: string }[];
    for (const r of rows) owners.set(r.id, (owners.get(r.id) ?? new Set()).add(r.bankAccountId));
    return owners;
  };
  const ofEntry = read(ENTRY_PROOFS.join('\nUNION ALL\n'), 'entryId');
  // The first balances ever booked, named by their key. One read for all accounts: the key has no index.
  const opened = ctx.store.db.prepare('SELECT id FROM bank_account WHERE workspace_id = ? AND ledger_account_id = ? AND opening_entry_id IS NOT NULL').all(ctx.workspaceId, ledgerAccountId) as { id: string }[];
  if (opened.length > 0) {
    const ids = new Set(opened.map((o) => o.id));
    const entries = ctx.store.db
      .prepare("SELECT id, idempotency_key AS key FROM journal_entry WHERE workspace_id = ? AND source = 'import' AND idempotency_key >= ? AND idempotency_key < ?")
      .all(ctx.workspaceId, `${BANK_OPENING_KEY_PREFIX}:`, `${BANK_OPENING_KEY_PREFIX};`) as { id: string; key: string }[];
    for (const e of entries) {
      const of = e.key.split(':')[1] as string;
      if (ids.has(of)) ofEntry.set(e.id, (ofEntry.get(e.id) ?? new Set()).add(of));
    }
  }
  return { ofLine: read(LINE_PROOF, 'lineId'), ofEntry };
}

/** Since when an entry with a storno stands: when the last act of its chain was entered, or null while it does not stand. */
function standsSince(ctx: WorkspaceContext, entryId: string): string | null {
  const chain = reversalChainOf(ctx, entryId);
  if (!isLiveNowChain(chain)) return null;
  const last = (chain[chain.length - 1] as ChainMember).entryId;
  return (ctx.store.db.prepare('SELECT created_at AS at FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, last) as { at: string }).at;
}

/**
 * The booking that holds the link of each of `accounts`, all of them on `ledgerAccountId`: its own before an unproven one,
 * the oldest first. One walk of the ledger account for all of them, so a register of sixty accounts on 1020 reads it once.
 */
function bookingsHolding(ctx: WorkspaceContext, ledgerAccountId: string, accounts: readonly LinkedAccount[]): Map<string, FieldHold> {
  const { ofLine, ofEntry } = ownersOn(ctx, ledgerAccountId);
  const since = new Map(accounts.map((a) => [a.id, ledgerLinkSince(ctx, a.id) ?? a.created_at]));
  const own = new Map<string, FieldHold>();
  const unproven = new Map<string, FieldHold>();
  const passable = new Map<string, { entries: Set<string>; lines: string[] }>();
  const lines = ctx.store.db
    .prepare(
      `SELECT l.id AS lineId, e.id AS entryId, e.date AS entryDate, e.created_at AS createdAt,
              EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id AND r.status = 'posted') AS mirrored
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE l.account_id = ? AND e.workspace_id = ? AND e.status = 'posted' AND e.reverses_entry_id IS NULL AND e.source <> ?
        ORDER BY e.date, e.rowid, l.rowid`,
    )
    .all(ledgerAccountId, ctx.workspaceId, FX_SOURCE) as (EntryOnLedger & { lineId: string; createdAt: string; mirrored: number })[];
  for (const line of lines) {
    if (own.size === accounts.length) break;
    const owned = new Set([...(ofLine.get(line.lineId) ?? []), ...(ofEntry.get(line.entryId) ?? [])]);
    const open = accounts.filter((a) => !own.has(a.id) && (owned.size === 0 || owned.has(a.id)));
    if (open.length === 0) continue;
    const at = line.mirrored === 1 ? standsSince(ctx, line.entryId) : line.createdAt;
    if (at === null) continue;
    for (const a of open) {
      if (owned.size > 0) {
        own.set(a.id, { reason: 'booked', entryId: line.entryId, entryDate: line.entryDate });
        continue;
      }
      if (at < (since.get(a.id) as string)) continue;
      if (!unproven.has(a.id)) unproven.set(a.id, { reason: 'unproven_booking', entryId: line.entryId, entryDate: line.entryDate });
      const all = passable.get(a.id) ?? { entries: new Set<string>(), lines: [] };
      all.entries.add(line.entryId);
      all.lines.push(line.lineId);
      passable.set(a.id, all);
    }
  }
  for (const [id, hold] of unproven) {
    const all = passable.get(id) as { entries: Set<string>; lines: string[] };
    hold.seen = `${all.entries.size}:${createHash('sha256').update(all.lines.sort().join(' ')).digest('hex').slice(0, 16)}`;
  }
  return new Map([...unproven, ...own]);
}

/** The one currency the bank states for this account: of its statements' balances, else of its lines; null when none or several. */
function currencyTheBankStates(ctx: WorkspaceContext, bankAccountId: string): string | null {
  const one = (sql: string): string | null | undefined => {
    const found = ctx.store.db.prepare(sql).all(ctx.workspaceId, bankAccountId) as { currency: string }[];
    return found.length === 0 ? undefined : found.length === 1 ? (found[0] as { currency: string }).currency : null;
  };
  const balances = one('SELECT DISTINCT balance_currency AS currency FROM bank_statement WHERE workspace_id = ? AND bank_account_id = ? AND balance_currency IS NOT NULL');
  return balances !== undefined ? balances : (one('SELECT DISTINCT currency FROM bank_txn WHERE workspace_id = ? AND bank_account_id = ?') ?? null);
}

/**
 * What holds each key field of each account now; a field that is absent is free. `openings` names the first balance that
 * STANDS, by account (`bankAccounts.ts` reads it for the register anyway).
 */
export function holdsOf(ctx: WorkspaceContext, accounts: readonly LinkedAccount[], openings: ReadonlyMap<string, EntryOnLedger>): Map<string, BankAccountHolds> {
  const booked = new Map<string, FieldHold>();
  for (const ledger of new Set(accounts.map((a) => a.ledger_account_id))) {
    // A standing first balance answers for itself, so its account needs no walk.
    const asked = accounts.filter((a) => a.ledger_account_id === ledger && !openings.has(a.id));
    if (asked.length > 0) for (const [id, hold] of bookingsHolding(ctx, ledger, asked)) booked.set(id, hold);
  }
  const openRun = ctx.store.db.prepare("SELECT id FROM payment_batch WHERE workspace_id = ? AND bank_account_id = ? AND status IN ('draft', 'generated') LIMIT 1");
  return new Map(
    accounts.map((a): [string, BankAccountHolds] => {
      const opening = openings.get(a.id);
      if (opening !== undefined) {
        const hold: FieldHold = { reason: 'opening_balance_posted', entryId: opening.entryId, entryDate: opening.entryDate };
        return [a.id, { iban: hold, currency: hold, ledgerAccountId: hold }];
      }
      const run = openRun.get(ctx.workspaceId, a.id) as { id: string } | undefined;
      const batch: FieldHold | undefined = run === undefined ? undefined : { reason: 'payment_batch', batchId: run.id };
      const use = booked.get(a.id);
      const stated = use === undefined || batch !== undefined ? null : currencyTheBankStates(ctx, a.id);
      const currency = batch ?? (use === undefined || stated === null || stated === a.currency ? use : { ...use, mayBecome: stated });
      return [
        a.id,
        {
          ...(batch !== undefined ? { iban: batch } : {}),
          ...(currency !== undefined ? { currency } : {}),
          ...(use !== undefined ? { ledgerAccountId: use } : {}),
        },
      ];
    }),
  );
}

/**
 * The verb that books an act of a Bankkonto again, when taking back its storno would put money on a ledger account the
 * Bankkonto is no longer linked to; null when the entry is no such act or still fits. A hand entry and an opening sheet name
 * their ledger account themselves and are never asked. Read by `reverse_entry`.
 */
export function bankActToBookAgain(ctx: WorkspaceContext, entryId: string): string | null {
  const { db } = ctx.store;
  const fits = (bankAccountId: string, inItsCurrency: boolean): boolean =>
    db
      .prepare(
        `SELECT 1 FROM bank_account ba JOIN journal_line l ON l.account_id = ba.ledger_account_id AND l.entry_id = ?
          WHERE ba.workspace_id = ? AND ba.id = ? AND (? = 0 OR l.currency = ba.currency) LIMIT 1`,
      )
      .get(entryId, ctx.workspaceId, bankAccountId, inItsCurrency ? 1 : 0) !== undefined;
  const entry = db.prepare('SELECT source, idempotency_key AS key FROM journal_entry WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, entryId) as
    | { source: string; key: string | null }
    | undefined;
  if (entry?.source === 'import' && entry.key?.startsWith(`${BANK_OPENING_KEY_PREFIX}:`) === true) {
    const of = entry.key.split(':')[1] as string;
    const known = db.prepare('SELECT 1 FROM bank_account WHERE workspace_id = ? AND id = ? AND opening_entry_id IS NOT NULL').get(ctx.workspaceId, of);
    return known === undefined || fits(of, true) ? null : 'set_bank_opening_balance';
  }
  // A net-pay run that wired nothing (every wage kept for an advance) has no reference and no bank line, so no link to fit.
  for (const [table, verb] of [
    ['payroll_net_pay_runs', 'payroll_net_pay'],
    ['payroll_advances', 'payroll_advance_post'],
  ] as const) {
    const act = db.prepare(`SELECT bank_account_id AS id FROM ${table} WHERE workspace_id = ? AND entry_id = ? AND msg_id IS NOT NULL`).get(ctx.workspaceId, entryId) as { id: string } | undefined;
    if (act !== undefined) return fits(act.id, false) ? null : verb;
  }
  return null;
}
