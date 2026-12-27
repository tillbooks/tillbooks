/**
 * «Bankauszug per Jahresende stimmt» (spec G22 §12, D359): every bank account against the bank, one line per account of the
 * chart and currency.
 *
 * THE RULE: the point starts as not checked, and only a complete list of proofs makes it green (`PROOF`). It never looks
 * for something wrong and is content when it finds nothing: a line nobody thought of is a line without a proof.
 *
 * The books' side of an account with foreign money comes from the revaluation's reader alone (`heldOnAccounts`), and where
 * that reader cannot tell, the line is `unclear` and has no amount of the books at all.
 *
 * What a person typed or confirmed stands in ONE structured text on the `bank_balance_typed` sign-off, one part per line:
 * `1020 CHF 5000.00 @0b1c2d3e4f5a; 1026 EUR 990.00 @5a4f3e2d1c0b ok 990.00#3fa9c2d10b7e by hand`. The `@` names the bank
 * accounts the figure was typed for. A confirmation carries the bank's balance and a fingerprint of the bookings and of the
 * bank accounts it was given for. When any of them differs, the figure or the confirmation no longer counts.
 *
 * §H-TENANT on every query. Integer hundredths in every currency, as everywhere in TILL, also where one has no cents.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { LINE_STATE_EXPR, LINE_STATE_JOINS } from '../banking/bankLines.js';
import { bankShortName } from '../banking/ebics/banks.js';
import { IMPLICIT_BANK_ACCOUNT_NUMBER } from '../cash/book/moneyAccounts.js';
import { baseCurrencyOf, heldOnAccounts, type HeldOnAccount } from '../fx/index.js';
import { getSetting } from '../settings/settings.js';
import { describeActor, type ChecklistActorKind } from './actor.js';
import { bookDayOf } from '../time/day.js';
import { accountNetAsOf, ledgerNetOfAccountId } from './balances.js';
import { canonicalHashOf } from './hash.js';
import type { ChecklistPeriod } from './periods.js';

/** The item of the point itself, and the sign-off row that carries what a person said (spec §10.5 items 6 and 6a). */
export const BANK_BALANCE_ITEM_ID = 'bank_balance_matches';
export const BANK_BALANCE_TYPED_ITEM_ID = 'bank_balance_typed';
/** Why a sign-off text was voided: the next one carries its other lines on, or nothing is left of it. */
export const LINE_UPDATED = 'line_updated';
export const LINES_EMPTIED = 'lines_emptied';

/** Every outcome a line can have, and whether it is a proof. What is not named as one here is none. */
const PROOF = { equal: true, confirmed: true, empty: true, differs: false, missing: false, unclear: false } as const;
export type BankLineStatus = keyof typeof PROOF;

/** What a line without a bank account is, by its number: what to type, or where the money belongs. */
export type BankLineHint = 'card_provider' | 'counted' | 'market_price' | 'link';

/** A bank account on a line. `bank` only where its bank is known: from the EBICS connection, never read off the name. */
export interface BankOfLine {
  readonly bankAccountId: string;
  readonly name: string;
  readonly iban: string;
  readonly bank?: string;
}

export interface BankLine {
  /** How the text names the line: `1025 EUR`. */
  readonly key: string;
  /** The number and name in the chart, the bank accounts on it (none: nobody linked one), and the currency of every figure. */
  readonly account: string;
  readonly name: string;
  readonly banks: readonly BankOfLine[];
  readonly currency: string;
  /** What the books hold; absent where the book does not say. */
  readonly booksMinor?: number;
  /** What the bank says; absent when a bank account of the line has no figure. */
  readonly bankMinor?: number;
  readonly from?: 'statement' | 'typed';
  /** A typed figure that says something else than the statement: named, it changes nothing. */
  readonly typedMinor?: number;
  readonly status: BankLineStatus;
  /** Bank lines up to the day nobody has booked yet; absent when there are none. */
  readonly openBankLines?: number;
  /** Nothing on it and nothing typed: shown only where the company shows empty accounts (`closing.empty_bank_accounts`). */
  readonly quiet?: true;
  /**
   * `bank_account_changed`: the bank has to say what it holds now, the last statement is older, or there is none.
   * `statement_silent`: a statement over the day was read, but it does not tell the balance of the day.
   */
  readonly reason?: 'bank_account_changed' | 'statement_silent';
  readonly hint?: BankLineHint;
  /**
   * A balance that counts for nothing until somebody says it again: typed for other bank accounts than stand here now, or
   * `from: 'statement'`, with its last day, read before the bank account was last changed.
   */
  readonly proposal?: { readonly minor: number; readonly from: 'typed' | 'statement'; readonly day?: string; readonly by?: string; readonly byKind?: ChecklistActorKind; readonly byName?: string | null; readonly at?: string };
  /** Who typed or confirmed the line, and when. */
  readonly by?: string;
  readonly byKind?: ChecklistActorKind;
  readonly byName?: string | null;
  readonly at?: string;
  readonly note?: string;
}

export interface BankPoint {
  readonly result: 'pass' | 'fail' | 'unavailable';
  readonly figures: Record<string, unknown>;
  readonly summary: string;
  readonly reason?: string;
}

// --- The text ------------------------------------------------------------------------------------

/** What a person said about one line. */
interface Said {
  typedMinor?: number;
  /** The bank accounts it was typed for (`setOf`); absent in a text from before the set was kept. */
  set?: string;
  ok?: { readonly seal: string; readonly note: string };
}

type Word = 'ok' | 'open' | 'empty';

interface Part {
  readonly account: string;
  readonly currency: string | null;
  readonly amount: string | null;
  readonly set: string | null;
  readonly word: Word | null;
  readonly seal: string | null;
  readonly note: string;
}

const AMOUNT_START = /^[-−]?[\d'’]/;
const SET = /^@[0-9a-f]{12}$/;
const SEAL = /^-?\d+(?:\.\d+)?#[0-9a-f]{12}$/;
const WORDS: ReadonlySet<string> = new Set(['ok', 'open', 'empty']);

/** One part of the text, or null when it is none. A missing currency is told apart: it has its own refusal. */
function readPart(text: string): Part | null {
  const words = text.trim().split(/\s+/);
  const account = words.shift() ?? '';
  if (account === '') return null;
  const currency = words[0] !== undefined && /^[A-Za-z]{3}$/.test(words[0]) ? (words.shift() as string).toUpperCase() : null;
  const amount = words[0] !== undefined && AMOUNT_START.test(words[0]) ? (words.shift() as string) : null;
  const set = amount !== null && words[0] !== undefined && SET.test(words[0]) ? (words.shift() as string).slice(1) : null;
  const said = words[0]?.toLowerCase();
  const word = said !== undefined && WORDS.has(said) ? (words.shift(), said as Word) : null;
  const seal = word === 'ok' && words[0] !== undefined && SEAL.test(words[0]) ? (words.shift() as string) : null;
  const note = words.join(' ');
  if ((amount === null && word === null) || (note !== '' && word !== 'ok') || (amount !== null && (word === 'open' || word === 'empty'))) return null;
  return { account, currency, amount, set, word, seal, note };
}

/** How many decimals a currency has (ISO 4217, as the runtime knows it): 2 for CHF, 0 for JPY. */
function decimalsOf(currency: string): number {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  } catch {
    return 2;
  }
}

/** `5'000.00` in hundredths. The decimals have to stand there as the currency has them, and the book holds two at most. */
function readAmount(text: string, currency: string): number | 'form' | 'decimals' {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text.replace(/['’]/g, '').replace('−', '-'));
  if (m === null) return 'form';
  const fraction = m[3] ?? '';
  if (fraction.length !== decimalsOf(currency) || /[1-9]/.test(fraction.slice(2))) return 'decimals';
  const minor = Number(m[2]) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
  if (!Number.isSafeInteger(minor)) return 'form';
  return m[1] === '-' && minor !== 0 ? -minor : minor;
}

/** The amount as `readAmount` takes it. A bank's figure finer than its currency keeps its cents. */
function writeAmount(minor: number, currency: string): string {
  const cents = String(Math.abs(minor) % 100).padStart(2, '0');
  const decimals = decimalsOf(currency);
  const fraction = decimals === 0 && cents === '00' ? '' : `.${cents.padEnd(decimals, '0')}`;
  return `${minor < 0 ? '-' : ''}${Math.floor(Math.abs(minor) / 100)}${fraction}`;
}

/** `1025 EUR`. An account number may hold a space, which would split the part, or a `;`, which would split the text. */
const lineKey = (account: string, currency: string): string => `${bare(account)} ${currency}`;
const bare = (account: string): string => account.replace(/\s+/g, '').replace(/;/g, '_');

function writeText(said: ReadonlyMap<string, Said>): string {
  const parts: string[] = [];
  for (const [key, s] of [...said].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (s.typedMinor === undefined && s.ok === undefined) continue;
    const amount = s.typedMinor === undefined ? '' : ` ${writeAmount(s.typedMinor, key.slice(-3))}${s.set === undefined ? '' : ` @${s.set}`}`;
    parts.push(`${key}${amount}${s.ok === undefined ? '' : ` ok ${s.ok.seal}${s.ok.note === '' ? '' : ` ${s.ok.note}`}`}`);
  }
  return parts.join('; ');
}

/** A stored text. One signed off before §12 carries one number, which can only mean 1020 in the company's currency. */
function readStored(text: string, base: string): Map<string, Said> {
  const said = new Map<string, Said>();
  for (const piece of text.split(';')) {
    const part = readPart(piece);
    const minor = part?.currency != null && part.amount !== null ? readAmount(part.amount, part.currency) : null;
    if (part?.currency == null || typeof minor === 'string') {
      const old = readOldText(text);
      return new Map(old === null ? [] : [[lineKey(IMPLICIT_BANK_ACCOUNT_NUMBER, base), { typedMinor: old }]]);
    }
    said.set(lineKey(part.account, part.currency), { ...(minor === null ? {} : { typedMinor: minor, ...(part.set === null ? {} : { set: part.set }) }), ...(part.seal === null ? {} : { ok: { seal: part.seal, note: part.note } }) });
  }
  return said;
}

/** The rule before §12: a number, minor units when it carries no point (`5000` was 50.00). */
function readOldText(ref: string): number | null {
  const m = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(ref.replace(/['’\s]/g, '').replace(',', '.'));
  if (m === null) return null;
  const whole = Number(m[2]);
  return (m[1] === '-' ? -1 : 1) * (m[3] === undefined ? whole : whole * 100 + Number(m[3].padEnd(2, '0')));
}

// --- What was said, by whom ----------------------------------------------------------------------

interface SaidBy {
  readonly actor: string;
  readonly at: string;
}

interface SaidOnFile {
  readonly said: Map<string, Said>;
  /** Per line, `typed` or `ok`: the first text that said what the live one says. */
  readonly by: Map<string, SaidBy>;
}

/** The live text of the period's run, and from the texts before it who said which line first. */
function saidOnFile(ctx: WorkspaceContext, period: ChecklistPeriod, base: string): SaidOnFile {
  const none = { said: new Map<string, Said>(), by: new Map<string, SaidBy>() };
  const row = ctx.store.db
    .prepare(
      `SELECT i.id FROM checklist_run_item i JOIN checklist_run r ON r.id = i.run_id
        WHERE i.workspace_id = ? AND i.item_id = ? AND i.status = 'done'
          AND r.period_start = ? AND r.period_end = ? AND r.status <> 'abandoned'
        ORDER BY r.created_at DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, BANK_BALANCE_TYPED_ITEM_ID, period.periodStart, period.periodEnd) as { id: string } | undefined;
  if (row === undefined) return none;
  const texts = ctx.store.db
    .prepare('SELECT evidence_ref, actor, created_at, voided_at, void_reason FROM checklist_signoff WHERE workspace_id = ? AND run_item_id = ? ORDER BY rowid ASC')
    .all(ctx.workspaceId, row.id) as { evidence_ref: string; actor: string; created_at: string; voided_at: string | null; void_reason: string | null }[];
  let file: SaidOnFile = none;
  let live: SaidOnFile = none;
  for (const text of texts) {
    const said = readStored(text.evidence_ref, base);
    const by = new Map<string, SaidBy>();
    for (const [key, s] of said) {
      const before = file.said.get(key);
      const now = { actor: text.actor, at: text.created_at };
      if (s.typedMinor !== undefined) by.set(`${key} typed`, (before?.typedMinor === s.typedMinor && before.set === s.set ? file.by.get(`${key} typed`) : undefined) ?? now);
      if (s.ok !== undefined) by.set(`${key} ok`, (before?.ok?.seal === s.ok.seal && before.ok.note === s.ok.note ? file.by.get(`${key} ok`) : undefined) ?? now);
    }
    file = { said, by };
    if (text.voided_at === null) live = file;
    else if (text.void_reason !== LINE_UPDATED) file = none;
  }
  return live;
}

// --- The two sides -------------------------------------------------------------------------------

interface Line {
  readonly accountId: string;
  readonly account: string;
  readonly name: string;
  /** How the text names it, `1025 EUR`. */
  readonly key: string;
  readonly currency: string;
  readonly banks: readonly BankOfLine[];
  /** Null where the book does not say. */
  readonly booksMinor: number | null;
  /** Nothing is left on the account, in francs or in any currency. */
  readonly bare: boolean;
  /** The bookings the books' side was read from, for the fingerprint of a confirmation. */
  readonly basis: Record<string, unknown>;
  /** The bank's balance by statements: null unless every bank account of the line has one that counts. */
  readonly statementMinor: number | null;
  /** What the statements said before a bank account of the line was changed, while no statement read since then says it; no amount where they do not tell the day's. */
  readonly lapsed: { readonly minor: number | null; readonly day: string; readonly of: readonly string[] } | null;
  /** Per bank account of the line: what the statements that may cover the day say of it. */
  readonly told: readonly Told[];
}

/** The balance of the day by statement; `silent` where one may cover the day and none that counts tells it, null without one. */
type Told = { readonly minor: number } | 'silent' | null;

interface BankRow {
  id: string;
  name: string;
  iban: string;
  currency: string;
  account_id: string;
  number: string;
  account_name: string;
}

function bankRows(ctx: WorkspaceContext): BankRow[] {
  return ctx.store.db
    .prepare(
      `SELECT b.id, b.name, b.iban, b.currency, a.id AS account_id, a.number, a.name AS account_name FROM bank_account b JOIN account a ON a.id = b.ledger_account_id AND a.workspace_id = b.workspace_id
        WHERE b.workspace_id = ? ORDER BY a.number, b.name, b.id`,
    )
    .all(ctx.workspaceId) as BankRow[];
}

/** What a bank is called, by bank account: only where a live EBICS connection names it. */
function bankNames(ctx: WorkspaceContext): Map<string, string> {
  const rows = ctx.store.db
    .prepare(
      `SELECT ca.bank_account_id AS id, c.host_id, c.host_url FROM ebics_connection_account ca JOIN ebics_connection c ON c.id = ca.connection_id AND c.workspace_id = ca.workspace_id
        WHERE ca.workspace_id = ? ORDER BY c.created_at, c.id`,
    )
    .all(ctx.workspaceId) as { id: string; host_id: string; host_url: string }[];
  return new Map(rows.map((r) => [r.id, bankShortName({ hostId: r.host_id, hostUrl: r.host_url })]));
}

/** An account of the chart that is a bank account: the bank accounts that stand on it, or none. */
interface Listed {
  readonly id: string;
  readonly number: string;
  readonly name: string;
  readonly banks: readonly BankRow[];
}

/**
 * THE LIST (§12.1): the account of every bank account, and every account numbered 1000 to 1059, whatever its type, archived
 * ones too. Off it are only 1000 and the accounts of the cash registers, while no bank account stands there.
 */
function listedAccounts(ctx: WorkspaceContext): Listed[] {
  const rows = bankRows(ctx);
  const accounts = ctx.store.db
    .prepare(
      `SELECT a.id, a.number, a.name, EXISTS (SELECT 1 FROM cash_register r WHERE r.workspace_id = a.workspace_id AND r.ledger_account_id = a.id) AS till
         FROM account a WHERE a.workspace_id = ? ORDER BY a.number, a.id`,
    )
    .all(ctx.workspaceId) as { id: string; number: string; name: string; till: number }[];
  return accounts
    .map((a) => ({ ...a, banks: rows.filter((r) => r.account_id === a.id) }))
    .filter((a) => a.banks.length > 0 || (/^10[0-5]\d/.test(bare(a.number)) && bare(a.number) !== '1000' && a.till === 0));
}

/** THE LINES (§12.1): one per account of the list and currency, each account at least one. */
function linesOf(ctx: WorkspaceContext, period: ChecklistPeriod, base: string, changes: Changes): Line[] {
  const listed = listedAccounts(ctx);
  const names = bankNames(ctx);
  const money = heldOnAccounts(ctx, period.periodEnd, new Map(listed.map((a) => [a.id, new Set(a.banks.map((b) => b.currency))])));
  const words = wordsOf(listed);
  const lines = listed.flatMap((a): Line[] => {
    const of = money.get(a.id) as HeldOnAccount;
    const francs = ledgerNetOfAccountId(ctx, a.id, period.periodEnd);
    const held = of.held ?? new Map([[base, francs]]);
    return [...held].map(([currency, booksMinor]) => {
      const banks = a.banks.filter((b) => b.currency === currency);
      const since = banks.map((b) => statementThatCounts(ctx, b.id, currency, period.periodEnd, changes));
      const statementMinor = sumOf(since)?.minor ?? null;
      const lapsed = statementMinor === null ? sumOf(banks.map((b, i) => since[i] ?? statementReadLast(ctx, b.id, currency, period.periodEnd, changes))) : null;
      return {
        accountId: a.id,
        account: a.number,
        name: a.name,
        key: `${words.get(a.id) as string} ${currency}`,
        currency,
        banks: banks.map((b) => ({ bankAccountId: b.id, name: b.name, iban: b.iban, ...(names.has(b.id) ? { bank: names.get(b.id) as string } : {}) })),
        booksMinor,
        bare: booksMinor === 0 && francs === 0 && !of.foreignLeft,
        basis: of.basis,
        statementMinor,
        lapsed,
        told: banks.map((b, i): Told => since[i] ?? (pagesOver(ctx, b.id, period.periodEnd).length > 0 ? 'silent' : null)),
      };
    });
  });
  return lines.sort((a, b) => (a.key < b.key ? -1 : 1));
}

/** The balances of a line's bank accounts together, with the latest last day; null unless every one of them has one. */
function sumOf<Minor extends number | null>(balances: readonly (StatementBalance<Minor> | null)[]): { minor: Minor; day: string; of: string[] } | null {
  if (balances.length === 0) return null;
  let minor: number | null = 0;
  let day = '';
  const of: string[] = [];
  for (const b of balances) {
    if (b === null) return null;
    minor = minor === null || b.minor === null ? null : minor + b.minor;
    of.push(b.statement);
    if (b.to > day) day = b.to;
  }
  return { minor: minor as Minor, day, of: of.sort() };
}

/**
 * How a text names each account: its number, without the space that would split a part and with `_` for the `;` that would
 * split the text. No two accounts share a word: beside a twin a space becomes `_` too, and what still meets is counted on.
 */
function wordsOf(listed: readonly Listed[]): Map<string, string> {
  const twins = (a: Listed): boolean => listed.some((other) => other.id !== a.id && bare(other.number) === bare(a.number));
  const words = new Map(listed.filter((a) => a.number === bare(a.number)).map((a) => [a.id, a.number]));
  const taken = new Set(words.values());
  for (const a of listed) {
    if (words.has(a.id)) continue;
    const plain = twins(a) ? a.number.trim().replace(/[\s;]+/g, '_') : bare(a.number);
    let word = plain;
    for (let n = 2; taken.has(word); n += 1) word = `${plain}_${n}`;
    taken.add(word);
    words.set(a.id, word);
  }
  return words;
}

/** The day of a bank line, as the inbox reads it (`bankInbox.ts`): booked, else valued, else the day it was read in. */
const LINE_DAY = 'COALESCE(t.booking_date, t.value_date, substr(t.created_at, 1, 10))';

function openLinesOf(ctx: WorkspaceContext, bankAccountId: string, day: string): number {
  const row = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM bank_txn t ${LINE_STATE_JOINS('t')} WHERE t.workspace_id = ? AND t.bank_account_id = ? AND ${LINE_DAY} <= ? AND ${LINE_STATE_EXPR('t')} = 'open'`)
    .get(ctx.workspaceId, bankAccountId, day) as { n: number };
  return row.n;
}

/**
 * THE BANK ACCOUNT AS IT STANDS NOW (§12.2). A file is read only into the bank account whose IBAN it names, so a statement
 * read after the last change of the bank account belongs to it. For one read before, the book does not say which IBAN it
 * was for: the audit row says that something was changed, not what. The order is the log's own (`rowid`), never the clock.
 *
 * Both reads of the log run once, and the second only for a bank account that changed. Saving the columns of a CSV file
 * writes the same row and is no change: the row at the instant of the saved columns is left out, when it is the only one
 * there.
 */
interface Changes {
  /** The last change of a bank account: its place in the log and its day. */
  readonly of: (bankAccountId: string) => { readonly seq: number; readonly day: string } | undefined;
  /** Where in the log each page of a statement was read in. */
  readonly readIn: () => ReadonlyMap<string, number>;
}

function changesOf(ctx: WorkspaceContext): Changes {
  let last: Map<string, { seq: number; day: string }> | undefined;
  let pages: Map<string, number> | undefined;
  const readIn = (): Map<string, number> => {
    if (pages === undefined) {
      const rows = ctx.store.db
        .prepare("SELECT entity_id AS id, MAX(rowid) AS seq FROM audit_log WHERE workspace_id = ? AND entity_kind = 'bank_statement' AND action = 'import' GROUP BY entity_id")
        .all(ctx.workspaceId) as { id: string; seq: number }[];
      pages = new Map(rows.map((r) => [r.id, r.seq]));
    }
    return pages;
  };
  const of = (bankAccountId: string): { seq: number; day: string } | undefined => {
    if (last === undefined) {
      const rows = ctx.store.db
        .prepare(
          `SELECT u.entity_id AS id, MAX(u.seq) AS seq, u.at AS at
             FROM (SELECT entity_id, at, MAX(rowid) AS seq, COUNT(*) AS n FROM audit_log
                    WHERE workspace_id = ? AND entity_kind = 'bank_account' AND action = 'update' GROUP BY entity_id, at) u
             LEFT JOIN bank_csv_mapping m ON m.workspace_id = ? AND m.bank_account_id = u.entity_id AND m.updated_at = u.at
            WHERE m.id IS NULL OR u.n > 1 GROUP BY u.entity_id`,
        )
        .all(ctx.workspaceId, ctx.workspaceId) as { id: string; seq: number; at: string }[];
      last = new Map(rows.map((r) => [r.id, { seq: r.seq, day: bookDayOf(ctx, r.at) }]));
    }
    return last.get(bankAccountId);
  };
  return { of, readIn };
}

const nameOfStatement = (p: { statement_id: string; electronic_seq_nb: string | null }): string => JSON.stringify([p.statement_id, p.electronic_seq_nb ?? '']);

/** The statements of a bank account whose every page was read after its last change, by id of a page. */
function pagesThatCount(ctx: WorkspaceContext, bankAccountId: string, changes: Changes): ReadonlySet<string> {
  const changed = changes.of(bankAccountId)?.seq ?? 0;
  const read = changes.readIn();
  const pages = ctx.store.db
    .prepare('SELECT id, statement_id, electronic_seq_nb FROM bank_statement WHERE workspace_id = ? AND bank_account_id = ?')
    .all(ctx.workspaceId, bankAccountId) as { id: string; statement_id: string; electronic_seq_nb: string | null }[];
  const lapsed = new Set(pages.filter((p) => (read.get(p.id) ?? 0) < changed).map(nameOfStatement));
  return new Set(pages.filter((p) => !lapsed.has(nameOfStatement(p))).map((p) => p.id));
}

interface StatementBalance<Minor = number> {
  readonly id: string;
  /** The bank's own name of the statement: it survives a restore, and another statement has another one. */
  readonly statement: string;
  readonly to: string;
  readonly minor: Minor;
}

/**
 * What the bank's statement says an account held at the end of a day, or null when none covers it: the last page, with a
 * closing balance in the currency of the account, that begins on or before the day and ends on or after it.
 *
 * A20 §12 (critic F2): a statement over several days (a CSV gap fill, a multi-day camt or MT940) closes after the day; the
 * balance AT the day is its closing less its lines booked after it (the balance line's own `bankBalanceAt` rule).
 *
 * The one that ends first, as the balance line reads: the rule before §12, for the years sealed under it.
 */
function statementAt(ctx: WorkspaceContext, bankAccountId: string, currency: string, day: string): StatementBalance | null {
  const stmt = coveringStatements(ctx, bankAccountId, currency, day)[0];
  if (stmt === undefined) return null;
  const { attached } = linesWithin(ctx, bankAccountId, stmt, day);
  return { id: stmt.id, statement: nameOfStatement(stmt), to: stmt.to_date, minor: stmt.closing_balance_minor - attached.after };
}

/** §12.2: of the statements that count for the bank account as it stands now, the first that tells the balance of the day. */
function statementThatCounts(ctx: WorkspaceContext, bankAccountId: string, currency: string, day: string, changes: Changes): StatementBalance | null {
  const covering = closingOver(ctx, bankAccountId, currency, day);
  if (covering.length === 0) return null;
  const count = changes.of(bankAccountId) === undefined ? null : pagesThatCount(ctx, bankAccountId, changes);
  for (const stmt of covering) {
    if (count !== null && !count.has(stmt.id)) continue;
    const minor = toldOn(ctx, bankAccountId, stmt, day);
    if (minor !== null) return { id: stmt.id, statement: nameOfStatement(stmt), to: stmt.to_date, minor };
  }
  return null;
}

/**
 * For the proposal of a line no statement counts for: the statement of a changed bank account that was read last. Its
 * amount is null where it does not tell the balance of the day; it has spoken all the same. A page that begins after the day
 * itself, of a statement whose beginning was never read, has not: it takes away neither a figure nor a proposal.
 */
function statementReadLast(ctx: WorkspaceContext, bankAccountId: string, currency: string, day: string, changes: Changes): StatementBalance<number | null> | null {
  const over = changes.of(bankAccountId) === undefined ? [] : pagesOver(ctx, bankAccountId, day).filter((page) => page.start !== null || page.from_date === null || page.from_date <= day);
  if (over.length === 0) return null;
  const at = (page: { id: string }): number => changes.readIn().get(page.id) ?? 0;
  const { id, statement, to_date } = over.reduce((a, b) => (at(b) > at(a) ? b : a));
  const closing = closingOver(ctx, bankAccountId, currency, day).find((page) => page.statement === statement);
  return { id, statement, to: closing?.to_date ?? to_date ?? day, minor: closing === undefined ? null : toldOn(ctx, bankAccountId, closing, day) };
}

/**
 * The balance a statement tells for a day, null when it cannot tell. One that ends on the day says it itself, whatever is
 * known of its beginning. One that
 * ends later says it through its lines, and only where they are complete: every page read, and opening plus lines is
 * closing. Reading a file leaves out the lines the book already holds, and those hang on the statement that brought them,
 * so the lines are counted both ways, its own and every one held of its days. Where neither adds up, or both do and
 * differ, nobody knows the balance.
 */
function toldOn(ctx: WorkspaceContext, bankAccountId: string, stmt: CoveringStatement & Pick<PageOver, 'opening'>, day: string): number | null {
  if (stmt.to_date === day) return stmt.closing_balance_minor;
  const { opening } = stmt;
  if (opening === null) return null;
  const { attached, held } = linesWithin(ctx, bankAccountId, stmt, day);
  const told = new Set([attached, held].filter((lines) => opening + lines.all === stmt.closing_balance_minor).map((lines) => stmt.closing_balance_minor - lines.after));
  return told.size === 1 ? ([...told][0] as number) : null;
}

interface CoveringStatement {
  readonly id: string;
  readonly statement_id: string;
  readonly electronic_seq_nb: string | null;
  readonly from_date: string;
  readonly to_date: string;
  readonly closing_balance_minor: number;
}

interface PageRow {
  readonly id: string;
  readonly statement_id: string;
  readonly electronic_seq_nb: string | null;
  readonly page_number: number;
  readonly from_date: string | null;
  readonly to_date: string | null;
  readonly opening_balance_minor: number | null;
}

/** A page that may say something of a day, and the statement it belongs to. */
interface PageOver extends PageRow {
  readonly statement: string;
  /** The day the whole statement begins, null when nobody knows. */
  readonly start: string | null;
  /** What the whole statement opens with, null when that is not known or a page of it was never read. */
  readonly opening: number | null;
}

/**
 * Every page that may say something of the day, whatever it says and in whatever currency, in the order they were read. A
 * page is judged by its statement: page 2 begins where page 1 ends. The page that states an opening is the first, whatever
 * its number (a page in between states none: `INTM`, `60M`). Where the first page was never read, or there are no dates,
 * the statement may have begun before the day; one without an end does not speak of a day after it was read.
 */
function pagesOver(ctx: WorkspaceContext, bankAccountId: string, day: string): PageOver[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT id, statement_id, electronic_seq_nb, page_number, from_date, COALESCE(to_date, date(imported_at)) AS until, to_date, opening_balance_minor
         FROM bank_statement WHERE workspace_id = ? AND bank_account_id = ? ORDER BY imported_at, rowid`,
    )
    .all(ctx.workspaceId, bankAccountId) as unknown as (PageRow & { until: string })[];
  const statements = new Map<string, PageRow[]>();
  for (const row of rows) statements.set(nameOfStatement(row), [...(statements.get(nameOfStatement(row)) ?? []), row]);
  return rows
    .filter((row) => row.until >= day)
    .map((row) => {
      const statement = nameOfStatement(row);
      const pages = (statements.get(statement) as PageRow[]).toSorted((a, b) => a.page_number - b.page_number);
      const first = pages.find((p) => p.opening_balance_minor !== null) ?? pages.find((p) => p.page_number === 1);
      const read = new Set(pages.map((p) => p.page_number).filter((n) => first !== undefined && n >= first.page_number && n <= row.page_number));
      const whole = first !== undefined && read.size === row.page_number - first.page_number + 1;
      return { ...row, statement, start: first?.from_date ?? null, opening: whole ? first.opening_balance_minor : null };
    })
    .filter((page) => page.start === null || page.start <= day);
}

/**
 * Of the pages over the day the last ones with a closing balance in the currency, the statement that ends first in front.
 * Where nobody knows when the statement began, only one that ends on the day: no line of it is needed then.
 */
function closingOver(ctx: WorkspaceContext, bankAccountId: string, currency: string, day: string): (PageOver & CoveringStatement)[] {
  const closes = new Map(
    (
      ctx.store.db
        .prepare(
          `SELECT id, closing_balance_minor FROM bank_statement
            WHERE workspace_id = ? AND bank_account_id = ? AND last_page_ind = 1 AND closing_balance_minor IS NOT NULL AND balance_currency = ? AND to_date IS NOT NULL`,
        )
        .all(ctx.workspaceId, bankAccountId, currency) as { id: string; closing_balance_minor: number }[]
    ).map((row) => [row.id, row.closing_balance_minor]),
  );
  return pagesOver(ctx, bankAccountId, day)
    .toReversed()
    .flatMap((page) => {
      const minor = closes.get(page.id);
      const from = page.start ?? (page.to_date === day ? day : null);
      return minor === undefined || from === null || page.to_date === null ? [] : [{ ...page, from_date: from, to_date: page.to_date, closing_balance_minor: minor }];
    })
    .sort((a, b) => (a.to_date < b.to_date ? -1 : a.to_date > b.to_date ? 1 : 0));
}

/** The last pages with a closing balance in the currency that begin on or before the day and end on or after it, the one that ends first in front: the reading of years sealed under the old rule. */
function coveringStatements(ctx: WorkspaceContext, bankAccountId: string, currency: string, day: string): CoveringStatement[] {
  return ctx.store.db
    .prepare(
      `SELECT id, statement_id, electronic_seq_nb, from_date, to_date, closing_balance_minor FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND last_page_ind = 1 AND closing_balance_minor IS NOT NULL
          AND balance_currency = ?
          AND from_date IS NOT NULL AND to_date IS NOT NULL AND from_date <= ? AND to_date >= ?
        ORDER BY to_date ASC, imported_at DESC, rowid DESC`,
    )
    .all(ctx.workspaceId, bankAccountId, currency, day, day) as unknown as CoveringStatement[];
}

interface LineSums {
  /** The sum of every line, and of those after the day. */
  readonly all: number;
  readonly after: number;
}

/** The lines a statement brought itself, and every line held of its days, whichever statement brought it. */
function linesWithin(ctx: WorkspaceContext, bankAccountId: string, stmt: CoveringStatement, day: string): { attached: LineSums; held: LineSums } {
  const amount = "CASE WHEN t.credit_debit = 'CRDT' THEN t.amount_minor ELSE -t.amount_minor END";
  const sums = (which: string, ...values: (string | null)[]): LineSums =>
    ctx.store.db
      .prepare(
        `SELECT COALESCE(SUM(${amount}), 0) AS "all", COALESCE(SUM(CASE WHEN ${LINE_DAY} > ? THEN ${amount} ELSE 0 END), 0) AS "after"
           FROM bank_txn t WHERE t.workspace_id = ? AND t.bank_account_id = ? AND ${which}`,
      )
      .get(day, ctx.workspaceId, bankAccountId, ...values) as unknown as LineSums;
  return {
    attached: sums(
      "t.statement_id IN (SELECT p.id FROM bank_statement p WHERE p.workspace_id = ? AND p.bank_account_id = ? AND p.statement_id = ? AND COALESCE(p.electronic_seq_nb, '') = COALESCE(?, ''))",
      ctx.workspaceId, bankAccountId, stmt.statement_id, stmt.electronic_seq_nb,
    ),
    held: sums(`${LINE_DAY} BETWEEN ? AND ?`, stmt.from_date, stmt.to_date),
  };
}

/** Whether anything was booked on an account in the period. */
function bookedIn(ctx: WorkspaceContext, accountId: string, period: ChecklistPeriod): boolean {
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 AS one FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
          WHERE e.workspace_id = ? AND e.status = 'posted' AND l.account_id = ? AND e.date BETWEEN ? AND ? LIMIT 1`,
      )
      .get(ctx.workspaceId, accountId, period.periodStart, period.periodEnd) !== undefined
  );
}

/**
 * What the bank itself says against an empty bank account, null when nothing: a balance that is not zero, a statement over
 * the day that does not tell it, a line in the period or after the last balance it gave, or no balance since the bank
 * account was changed. In whatever currency. What
 * a lapsed statement says still speaks against, it only never speaks for.
 */
function bankObjects(ctx: WorkspaceContext, bankAccountId: string, told: Told, period: ChecklistPeriod, changes: Changes): 'said' | 'changed' | null {
  if (told === 'silent' || (told !== null && told.minor !== 0)) return 'said';
  const ids = [ctx.workspaceId, bankAccountId];
  const changed = changes.of(bankAccountId);
  const ended = ctx.store.db
    .prepare(
      `SELECT id, to_date AS day, closing_balance_minor AS minor FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND last_page_ind = 1 AND closing_balance_minor IS NOT NULL AND to_date <= ?
        ORDER BY to_date DESC, closing_balance_minor <> 0 DESC`,
    )
    .all(...ids, period.periodEnd) as { id: string; day: string; minor: number }[];
  const last = ended[0];
  const count = changed === undefined || last === undefined ? null : pagesThatCount(ctx, bankAccountId, changes);
  const counting = count === null ? last : ended.find((s) => count.has(s.id));
  // What a statement opens with is the balance of the day before it begins.
  const opened = ctx.store.db
    .prepare(
      `SELECT 1 AS one FROM bank_statement
        WHERE workspace_id = ? AND bank_account_id = ? AND opening_balance_minor <> 0 AND date(from_date, '-1 day') BETWEEN ? AND ? LIMIT 1`,
    )
    .get(...ids, last?.day ?? '', period.periodEnd);
  const read = ctx.store.db
    .prepare(`SELECT MAX(${LINE_DAY}) AS day FROM bank_txn t WHERE t.workspace_id = ? AND t.bank_account_id = ?`)
    .get(...ids) as { day: string | null };
  const inPeriod = ctx.store.db
    .prepare(`SELECT 1 AS one FROM bank_txn t WHERE t.workspace_id = ? AND t.bank_account_id = ? AND ${LINE_DAY} BETWEEN ? AND ? LIMIT 1`)
    .get(...ids, period.periodStart, period.periodEnd);
  if ((last?.minor ?? 0) !== 0 || (counting?.minor ?? 0) !== 0 || opened !== undefined || inPeriod !== undefined || (read.day !== null && read.day > (last?.day ?? ''))) return 'said';
  // A balance from before the change says nothing of what came between: the statement has to end after it as well.
  return changed !== undefined && !(counting !== undefined && counting.day > changed.day) ? 'changed' : null;
}

// --- The point -----------------------------------------------------------------------------------

const fingerprint = (value: Record<string, unknown>): string => canonicalHashOf(value).slice(0, 12);
const ibansOf = (line: Line): string[] => line.banks.map((b) => b.iban).sort();
/** The bank accounts of a line, by IBAN: it survives a restore, and a changed IBAN is a change. */
const banksOf = (line: Line): string => fingerprint({ ibans: ibansOf(line) });
/** What a figure is typed for: the bank accounts, and in view of which lapsed statement. */
const setOf = (line: Line): string => (line.lapsed === null ? banksOf(line) : fingerprint({ ibans: ibansOf(line), lapsed: line.lapsed }));
const sealOf = (line: Line, bankMinor: number): string => `${writeAmount(bankMinor, line.currency)}#${fingerprint({ basis: line.basis, ibans: ibansOf(line) })}`;
/** A confirmation from before the bank accounts were in it. */
const olderSealOf = (line: Line, bankMinor: number): string => `${writeAmount(bankMinor, line.currency)}#${fingerprint(line.basis)}`;

/**
 * What a person said about a line, as far as it still counts: only for the bank accounts it was said for. A statement that
 * lapsed never brings back a figure it had contradicted: one typed before it counts only where the two say the same.
 */
function countsNow(line: Line, said: Said | undefined): { typedMinor?: number; lapsedMinor?: number } {
  if (said?.typedMinor === undefined) return {};
  const sameBanks = said.set === undefined ? line.banks.length <= 1 : said.set === banksOf(line);
  const holds = said.set === setOf(line) || (sameBanks && (line.lapsed === null || line.lapsed.minor === said.typedMinor));
  return holds ? { typedMinor: said.typedMinor } : { lapsedMinor: said.typedMinor };
}

const isConfirmed = (line: Line, bankMinor: number, seal: string | undefined): boolean => seal === sealOf(line, bankMinor) || (line.banks.length <= 1 && seal === olderSealOf(line, bankMinor));

function hintOf(line: Line): BankLineHint | undefined {
  const number = bare(line.account);
  if (/^104[56]/.test(number)) return 'card_provider';
  if (line.banks.length > 0) return undefined;
  return number.startsWith('100') ? 'counted' : number.startsWith('105') ? 'market_price' : 'link';
}

/** THE PROOF (§12.1): one line and its one outcome, without who said it. */
function judge(ctx: WorkspaceContext, period: ChecklistPeriod, changes: Changes, line: Line, said: Said | undefined): Omit<BankLine, 'by' | 'byKind' | 'byName' | 'at'> {
  const { typedMinor, lapsedMinor } = countsNow(line, said);
  const bankMinor = line.statementMinor ?? typedMinor;
  let status: BankLineStatus;
  let reason: BankLine['reason'] = bankMinor !== undefined ? undefined : line.lapsed !== null ? 'bank_account_changed' : line.told.includes('silent') ? 'statement_silent' : undefined;
  if (line.booksMinor === null) status = bankMinor !== undefined && isConfirmed(line, bankMinor, said?.ok?.seal) ? 'confirmed' : 'unclear';
  else if (bankMinor !== undefined) status = bankMinor === line.booksMinor ? 'equal' : 'differs';
  else {
    status = 'missing';
    if (line.bare && (lapsedMinor ?? 0) === 0 && !bookedIn(ctx, line.accountId, period)) {
      const objections = line.banks.map((b, i) => bankObjects(ctx, b.bankAccountId, line.told[i] ?? null, period, changes));
      if (objections.every((o) => o === null)) status = 'empty';
      else if (!objections.includes('said')) reason = 'bank_account_changed';
    }
  }
  const proposal: BankLine['proposal'] =
    bankMinor !== undefined || line.lapsed?.minor === null ? undefined : line.lapsed !== null ? { minor: line.lapsed.minor, from: 'statement', day: line.lapsed.day } : lapsedMinor === undefined ? undefined : { minor: lapsedMinor, from: 'typed' };
  const quiet = status === 'empty' || (status === 'equal' && line.bare && bankMinor === 0 && said?.typedMinor === undefined && !bookedIn(ctx, line.accountId, period));
  const hint = PROOF[status] ? undefined : hintOf(line);
  const openBankLines = line.banks.reduce((n, bank) => n + openLinesOf(ctx, bank.bankAccountId, period.periodEnd), 0);
  return {
    key: line.key,
    account: line.account,
    name: line.name,
    banks: line.banks,
    currency: line.currency,
    ...(line.booksMinor === null ? {} : { booksMinor: line.booksMinor }),
    ...(bankMinor === undefined ? {} : { bankMinor, from: line.statementMinor === null ? ('typed' as const) : ('statement' as const) }),
    ...(line.statementMinor !== null && typedMinor !== undefined && typedMinor !== line.statementMinor ? { typedMinor } : {}),
    status,
    ...(openBankLines > 0 ? { openBankLines } : {}),
    ...(quiet ? { quiet: true as const } : {}),
    ...(reason === undefined ? {} : { reason }),
    ...(hint === undefined ? {} : { hint }),
    ...(proposal === undefined ? {} : { proposal }),
    ...(status === 'confirmed' && said?.ok !== undefined && said.ok.note !== '' ? { note: said.ok.note } : {}),
  };
}

/**
 * Statements that arrived over a connection for an account nobody registered: the last word on each file.
 *
 * The last word is the latest by the time the row states (`occurred_at`, as the channels read their logs), and among
 * rows of one instant the one that is no refusal (an answer never comes before the refusal it answers). Never by the place of the row (26.12.2026): a company
 * restored by 1.0.0-beta.7 to beta.11 holds these logs sorted by what a row relates to, so an early refusal could stand
 * behind the import that answered it and count as waiting.
 */
function unmatchedStatements(ctx: WorkspaceContext): number {
  const count = (table: string, kind: string, refused: (row: string) => string): number =>
    (
      ctx.store.db
        .prepare(
          `SELECT COUNT(DISTINCT o.order_ref) AS n FROM ${table} o WHERE o.workspace_id = ?${kind.replaceAll('p.', 'o.')} AND ${refused('o')}
              AND NOT EXISTS (SELECT 1 FROM ${table} p WHERE p.workspace_id = o.workspace_id AND p.order_ref = o.order_ref${kind}
                    AND (p.occurred_at > o.occurred_at OR (p.occurred_at = o.occurred_at AND NOT ${refused('p')})))`,
        )
        .get(ctx.workspaceId) as { n: number }
    ).n;
  return (
    count('ebics_order_log', " AND p.related_kind = 'member_outcome'", (r) => `COALESCE(${r}.bank_reason, '') = 'unmatched_account'`) +
    count('managed_order_log', '', (r) => `${r}.related_kind = 'unmatched_statement'`)
  );
}

/** Every bank account at the period end against the bank (spec §12.1). */
export function bankPoint(ctx: WorkspaceContext, period: ChecklistPeriod): BankPoint {
  const base = baseCurrencyOf(ctx);
  const { said, by } = saidOnFile(ctx, period, base);
  const showEmpty = getSetting<string>(ctx, 'closing.empty_bank_accounts') === 'show';
  const changes = changesOf(ctx);
  const saidBy = (key: string): Pick<BankLine, 'by' | 'byKind' | 'byName' | 'at'> => {
    const who = by.get(key);
    if (who === undefined) return {};
    const person = describeActor(ctx, who.actor);
    return { by: who.actor, byKind: person.kind, byName: person.name, at: who.at };
  };
  const all = linesOf(ctx, period, base, changes).map((of) => {
    const line = judge(ctx, period, changes, of, said.get(of.key));
    const proposal = line.proposal?.from !== 'typed' ? {} : { proposal: { ...line.proposal, ...saidBy(`${of.key} typed`) } };
    return { key: of.key, line: { ...line, ...proposal, ...(line.status === 'confirmed' ? saidBy(`${of.key} ok`) : line.from === 'typed' ? saidBy(`${of.key} typed`) : {}) } };
  });
  const having = (status: BankLineStatus): string[] => all.filter((l) => l.line.status === status).map((l) => l.key);
  const [differs, missing, unclear] = [having('differs'), having('missing'), having('unclear')];
  const [confirmed, empty] = [having('confirmed').length, having('empty').length];
  const lines: BankLine[] = all.map((l) => l.line).filter((l) => showEmpty || l.quiet !== true);
  const figures = { asOf: period.periodEnd, lines, differs, missing, unclear, confirmed, empty, unmatchedStatements: unmatchedStatements(ctx) };
  const summary = `${all.length} line(s) at ${period.periodEnd}; differs: ${differs.join(', ') || 'none'}; missing: ${missing.join(', ') || 'none'}; unclear: ${unclear.join(', ') || 'none'}; confirmed: ${confirmed}; empty: ${empty}`;
  if (all.length > 0 && all.every((l) => PROOF[l.line.status])) return { result: 'pass', figures, summary };
  if (all.length === 0) return { result: 'unavailable', figures, summary, reason: 'no_bank_line' };
  return differs.length > 0 ? { result: 'fail', figures, summary } : { result: 'unavailable', figures, summary, reason: 'bank_lines_open' };
}

/** Whether a line still waits for a person's figure or word: then the row that takes them is open, whatever was said before. */
export function typedRowAsks(figures: Record<string, unknown>): boolean {
  const lines = Array.isArray(figures.lines) ? (figures.lines as BankLine[]) : [];
  return lines.some((l) => !PROOF[l.status] && !(l.status === 'differs' && l.from === 'statement'));
}

// --- What a person says --------------------------------------------------------------------------

/**
 * Read `ref` (one line or several, spec §12.3) into what stands. Answers the whole new text, empty when nothing is left, or
 * the refusal of the first part that cannot be taken: then nothing of it counts. Called inside the transaction that writes.
 */
export function sayBankFigures(ctx: WorkspaceContext, period: ChecklistPeriod, ref: string): Result {
  const base = baseCurrencyOf(ctx);
  const changes = changesOf(ctx);
  const all = new Map(linesOf(ctx, period, base, changes).map((l) => [l.key, l]));
  const { said } = saidOnFile(ctx, period, base);
  const before = writeText(said);
  const asked = [...all.values()].filter((l) => judge(ctx, period, changes, l, said.get(l.key)).quiet !== true).map((l) => l.key);
  const lines = asked.length > 0 ? asked : [...all.keys()];
  const example = lines.map((l) => `${l} ${writeAmount(500_000, l.slice(-3))}`).join('; ');
  const bad = (reason: string, part: string): Result => err('invalid_bank_figure', { itemId: BANK_BALANCE_TYPED_ITEM_ID, reason, part, lines, expected: example });

  const pieces = ref.split(';');
  // An amount alone means the one line of the book, and is stored as that line.
  const alone = pieces.length === 1 && AMOUNT_START.test(ref.trim()) && !/\s/.test(ref.trim());
  if (alone && asked.length !== 1) return bad('form', ref.trim());
  const seen = new Set<string>();
  for (const piece of alone ? [`${asked[0]} ${ref.trim()}`] : pieces) {
    const text = piece.trim();
    const account = text.split(/\s+/)[0] as string;
    const kept = [...all.values()].filter((l) => l.key === `${account} ${l.currency}`).map((l) => l.currency);
    if (text === '') return bad('form', text);
    if (kept.length === 0) return bad('unknown_account', text);
    const part = readPart(text);
    if (part === null) return bad('form', text);
    if (part.currency === null || !kept.includes(part.currency)) return err('currency_mismatch', { itemId: BANK_BALANCE_TYPED_ITEM_ID, account, currency: part.currency, expected: kept, part: text });
    const line = all.get(`${account} ${part.currency}`) as Line;
    const { key } = line;
    if (seen.has(key)) return bad('repeated_account', text);
    seen.add(key);

    const now: Said = { ...said.get(key) };
    if (part.amount !== null) {
      const minor = readAmount(part.amount, part.currency);
      if (typeof minor === 'string') return bad(minor, text);
      if (minor !== now.typedMinor) delete now.ok;
      now.typedMinor = minor;
      now.set = setOf(line);
    }
    if (part.word === 'open' || part.word === 'empty') delete now.ok;
    if (part.word === 'empty') {
      delete now.typedMinor;
      delete now.set;
    }
    if (part.word === 'ok') {
      const judged = judge(ctx, period, changes, line, now);
      const refused = judged.status === 'differs' ? 'differs' : line.booksMinor !== null ? 'clear' : judged.bankMinor === undefined ? 'no_bank_figure' : null;
      if (refused !== null) return err('bank_line_not_confirmable', { itemId: BANK_BALANCE_TYPED_ITEM_ID, reason: refused, line: judged });
      now.ok = { seal: sealOf(line, judged.bankMinor as number), note: part.note };
    }
    said.set(key, now);
  }
  const text = writeText(said);
  return ok({ text, unchanged: text === before });
}

// --- The rule before §12 -------------------------------------------------------------------------

/**
 * A year sealed before §12 has no answer stored, so it is read as it was when it was sealed, and does not open: the
 * statements of the accounts in the company's currency, else one typed figure against 1020.
 */
export function bankPointByOldRule(ctx: WorkspaceContext, period: ChecklistPeriod): BankPoint {
  const base = baseCurrencyOf(ctx);
  const asOf = period.periodEnd;
  const accounts = bankRows(ctx).flatMap((row) => {
    const stmt = row.currency === base ? statementAt(ctx, row.id, base, asOf) : null;
    if (stmt === null) return [];
    const ledgerMinor = ledgerNetOfAccountId(ctx, row.account_id, asOf);
    return [{ bankAccount: row.name, ledgerAccount: row.number, statementId: stmt.id, statementTo: stmt.to, statementMinor: stmt.minor, ledgerMinor, differenceMinor: stmt.minor - ledgerMinor }];
  });
  if (accounts.length > 0) {
    const mismatched = accounts.filter((a) => a.differenceMinor !== 0).map((a) => a.bankAccount);
    return { result: mismatched.length === 0 ? 'pass' : 'fail', figures: { asOf, source: 'statement', accounts, mismatched }, summary: `${accounts.length} statement(s) covering ${asOf}; mismatched: ${mismatched.join(', ') || 'none'}; not checked: bank accounts without a covering statement or in a foreign currency; a typed balance is not read` };
  }
  const { said, by } = saidOnFile(ctx, period, base);
  const key = lineKey(IMPLICIT_BANK_ACCOUNT_NUMBER, base);
  const typedMinor = said.get(key)?.typedMinor;
  const ledger1020Minor = accountNetAsOf(ctx, IMPLICIT_BANK_ACCOUNT_NUMBER, asOf);
  if (typedMinor === undefined) {
    return { result: 'unavailable', figures: { asOf, source: 'none', ledger1020Minor, typedItemId: BANK_BALANCE_TYPED_ITEM_ID }, summary: 'no_statement_no_typed_balance', reason: 'no_statement_no_typed_balance' };
  }
  if (ledger1020Minor === null) return { result: 'unavailable', figures: { asOf, source: 'typed', typedMinor }, summary: 'no_account_1020', reason: 'no_account_1020' };
  const who = by.get(`${key} typed`);
  const differenceMinor = typedMinor - ledger1020Minor;
  return {
    result: differenceMinor === 0 ? 'pass' : 'fail',
    figures: { asOf, source: 'typed', typedMinor, typedBy: who?.actor, typedAt: who?.at, ledger1020Minor, differenceMinor },
    summary: `typed ${typedMinor} vs 1020 ${ledger1020Minor}: difference ${differenceMinor}; not checked: every other bank account`,
  };
}
