/**
 * J06 §12, WHAT THE BOOKS ALREADY HOLD ON A STOCK ACCOUNT, and why the next run changes it.
 *
 * The one rule: a valuation run books the stock value at its cut-off less what TILL's OWN entries left on the account.
 * TILL's own entries are the runs, the landed cost vouchers (I03) and their reversals. Beside them count the entries a
 * person booked that ARE stock value: those the first run of the book took over (an opening balance), and those a person
 * said so about. An entry that reverses another follows it. Every other entry stays with whoever booked it, and the
 * reconciliation names it: a run never books it away. (Measuring against the last run instead booked freight twice;
 * measuring against the whole balance would hide a wrong entry in 4200.)
 *
 * NOTHING IS GUESSED about an entry by hand: nothing in the books tells an opening balance entered late, a purchase, a
 * transfer or a correction of an old fault from an entry about something else, and the wrong reading puts goods in the
 * books twice. So every entry without a word is asked about, once, by the run that reaches it (`openStockEntries`), in
 * every book and under every setting. Until then the account is not balanced.
 *
 * What the first run took over is RECORDED, entry by entry (`inventory_stock_entry`, the last word on an entry counts), so
 * taking that run back does not change it. A word a person gave LIVES as long as something rests on it: its own run, or a
 * run posted while it was alive. When the last of them is taken back the word is gone for good, no run posted afterwards
 * brings it back, and the entry is asked about again (`livesOn`). A book whose runs are from before this rule has no record:
 * what its first run took over is read from the order the entries were written in, and recorded with its next run.
 *
 * ONE STOCK ACCOUNT (24.12.2026). All of this holds for a book with one stock account. With several, nothing in the books
 * says for certain which entry belongs to which stock, and three readings of this code each found a book where a guess was
 * wrong (`docs/specs/critic/run-baseline-v4.md`). So such a book is refused before anything is worked out: `severalStockAccounts`
 * is the one place that says so, and everything that would book, promise or confirm an amount asks it first.
 *
 * `changeParts` says what a change is made of beside the goods: what an earlier run left wrong, and what was taken back.
 *
 * A leaf module (rows, the settings reader and nothing else of the engine), so the approval card asks it without a cycle.
 * Read-only, §H-TENANT on every query, integer Rappen. Order is the order of writing, never a clock, wherever a run of
 * this version is involved: two acts of one instant are told apart. It survives a restore (`portability.ts` copies in
 * rowid order).
 */

import type { WorkspaceContext } from '../context.js';
import { accountsNamed, cutEnds } from '../accounts/number.js';
import { assertOpenForLines, linesOfEntry } from '../ledger/vatTouch.js';
import { getSetting } from '../settings/settings.js';
import { settingDef } from '../settings/registry.js';

/** D172: whether the next run books what earlier ones left wrong (`book`, the default) or only names it (`name`). */
export const RUN_CORRECTION_SETTING = 'inventory.run_correction';

export type ChangeKind =
  /** A voucher booked its freight, and a run of an older version booked it again. */
  | 'freight_twice'
  /** A run that is not the last one was taken back, and a later one had been measured against it. */
  | 'run_taken_back'
  /** A run on an earlier day was posted after a later one, and moved the later day. */
  | 'earlier_day_run'
  /** Nothing was in stock any more and a run of an older version left the account standing. */
  | 'left_on_account'
  /** A difference to the run before that none of the reasons above names. It is said as that, never as somebody's fault. */
  | 'earlier_run'
  /** An entry made by hand that stood on the account before the first run. */
  | 'before_first_run'
  /** An entry made by hand a person counts as stock value from this run on. */
  | 'counted_entry'
  /** An entry made by hand that no longer counts, or that an older run had booked away. */
  | 'entry_beside'
  /** An entry made by hand a person leaves beside the stock with this run: nothing is booked, and whoever approves sees it. */
  | 'kept_beside';

/** One named part of a run's change on one account. `booked: false`: said, not booked (`inventory.run_correction`). */
export interface ChangePart {
  kind: ChangeKind;
  accountId: string;
  amountRappen: number;
  booked: boolean;
  /** The day of the entry the part is about (a voucher, an entry by hand). */
  date: string | null;
  /** The cut-off of the run the part is about. */
  runAsOf: string | null;
  entryId: string | null;
  voucherId: string | null;
  text: { 'de-CH': string; en: string };
}

/** What a person says about an entry on a stock account: it is stock value (`counts`), or it stays beside the stock. */
export interface StockEntryWord {
  entryId: string;
  counts: boolean;
}

/** What this module reads of the run it works for: a draft, or no run yet (a read at a day). */
export interface RunScope {
  asOf: string;
  /** The one stock account (`severalStockAccounts` has let the book pass). */
  controlAccountId: string;
  words: readonly StockEntryWord[];
  /** The run books in one step, unseen (an opening): what earlier runs left wrong is only named, the next run books it. */
  namesOnly?: boolean;
  /** Nothing is in stock at the day: the run has no line. */
  noStock?: boolean;
}

/** One entry on the account. `at`: its place in the order of writing. */
interface Row {
  entryId: string;
  at: number;
  date: string;
  net: number;
  own: 'run' | 'run_reversal' | 'freight' | null;
  ownerId: string | null;
  /** The entry this one reverses. */
  reverses: string | null;
}

interface PastRun {
  id: string;
  asOf: string;
  /** Its place in the order of writing, and that of its reversal (`Infinity`: it stands, or an older version took back a run that had booked nothing and kept no place). */
  at: number;
  reversedAt: number;
  standing: boolean;
  /** Its value on the account; null when it has no line. */
  value: number | null;
  /** It has an entry. */
  booked: boolean;
  /** The parts it recorded (all accounts); null for a run of a version before the rule. */
  parts: ChangePart[] | null;
}

interface Voucher {
  id: string;
  components: string;
}

/** Everything the arithmetic of one account needs, read once. */
interface AccountBook {
  accountId: string;
  rows: Row[];
  byId: Map<string, Row>;
  /** In the order they were posted, without those that only looked at an empty stock before the first run (`beforeTheFirst`). */
  runs: PastRun[];
  vouchers: Map<string, Voucher>;
  /** The last recorded word on an entry and its reversals, by the id of the first of them (`rootOf`). */
  words: Map<string, boolean>;
  /** The entries the first run took over, as recorded. */
  over: Set<string>;
  /** A run of this version was posted: what the first run took over is recorded. */
  recorded: boolean;
  /** The first run of the book when it is from before the rule and nothing is recorded yet. */
  firstOld: PastRun | undefined;
}

function readBook(ctx: WorkspaceContext, accountId: string): AccountBook {
  const db = ctx.store.db;
  const rows = db
    .prepare(
      `SELECT e.id AS entryId, e.rowid AS at, e.date AS date, e.reverses_entry_id AS reverses, SUM(l.base_debit_minor - l.base_credit_minor) AS net
         FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id
        WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' GROUP BY e.id ORDER BY e.rowid`,
    )
    .all(ctx.workspaceId, accountId) as Omit<Row, 'own' | 'ownerId'>[];

  const own = new Map<string, { own: Row['own']; ownerId: string }>();
  const vouchers = new Map<string, Voucher>();
  // A voucher is TILL's own on its stock account only: the bank it was paid from holds a payment, not stock.
  const vouched = db
    .prepare(
      `SELECT v.id, v.journal_entry_id AS booked, v.reverse_journal_entry_id AS reversed,
              (SELECT GROUP_CONCAT(DISTINCT l.component_type) FROM landed_cost_line l WHERE l.workspace_id = v.workspace_id AND l.voucher_id = v.id) AS components
         FROM landed_cost_voucher v WHERE v.workspace_id = ? AND v.inventory_account_id = ? AND v.journal_entry_id IS NOT NULL`,
    )
    .all(ctx.workspaceId, accountId) as { id: string; booked: string; reversed: string | null; components: string | null }[];
  for (const v of vouched) {
    vouchers.set(v.id, { id: v.id, components: v.components ?? '' });
    own.set(v.booked, { own: 'freight', ownerId: v.id });
    if (v.reversed !== null) own.set(v.reversed, { own: 'freight', ownerId: v.id });
  }

  const posted = db
    .prepare(
      `SELECT r.id, r.as_of AS asOf, r.status, r.journal_entry_id AS booked, r.reversing_journal_entry_id AS reversed,
              r.change_parts_json AS parts, b.rowid AS bookedAt, v.rowid AS reversedAt, a.rowid AS afterAt, z.rowid AS reversedAfterAt,
              COALESCE(r.posted_seq, 0) AS postedSeq, COALESCE(r.reversed_seq, 0) AS reversedSeq,
              (SELECT SUM(l.value_rappen) FROM inventory_valuation_line l WHERE l.workspace_id = r.workspace_id AND l.run_id = r.id AND l.control_account_id = ?) AS value,
              (SELECT MAX(e.rowid) FROM journal_entry e WHERE e.workspace_id = r.workspace_id AND e.created_at <= r.posted_at) AS aboutAt
         FROM inventory_valuation_run r
         LEFT JOIN journal_entry b ON b.id = r.journal_entry_id
         LEFT JOIN journal_entry v ON v.id = r.reversing_journal_entry_id
         LEFT JOIN journal_entry a ON a.id = r.after_entry_id
         LEFT JOIN journal_entry z ON z.id = r.reversed_after_entry_id
        WHERE r.workspace_id = ? AND r.status IN ('posted', 'reversed') ORDER BY r.posted_at, r.created_at, r.rowid`,
    )
    .all(accountId, ctx.workspaceId) as {
    id: string; asOf: string; status: string; booked: string | null; reversed: string | null; parts: string | null;
    bookedAt: number | null; reversedAt: number | null; afterAt: number | null; reversedAfterAt: number | null; postedSeq: number; reversedSeq: number;
    aboutAt: number | null; value: number | null;
  }[];
  // What booked nothing stands right behind the last entry it saw, and among its like in the order of the acts.
  const behind = (entryAt: number | null, seq: number): number => (entryAt ?? 0) + 0.5 + seq * 1e-7;
  const runs = posted
    .map((r): PastRun => {
      if (r.booked !== null) own.set(r.booked, { own: 'run', ownerId: r.id });
      if (r.reversed !== null) own.set(r.reversed, { own: 'run_reversal', ownerId: r.id });
      return {
        id: r.id,
        asOf: r.asOf,
        // A run from before the rule that booked nothing kept only its clock.
        at: r.bookedAt ?? behind(r.parts !== null ? r.afterAt : r.aboutAt, r.postedSeq),
        reversedAt: r.reversedAt ?? (r.reversedSeq > 0 ? behind(r.reversedAfterAt, r.reversedSeq) : Infinity),
        standing: r.status === 'posted',
        value: r.value,
        booked: r.booked !== null,
        parts: r.parts === null ? null : (JSON.parse(r.parts) as ChangePart[]),
      };
    })
    .sort((a, b) => a.at - b.at)
    .filter((r, _i, every) => !beforeTheFirst(r, every));

  const all = rows.map((r): Row => ({ ...r, own: own.get(r.entryId)?.own ?? null, ownerId: own.get(r.entryId)?.ownerId ?? null }));
  const byId = new Map(all.map((r) => [r.entryId, r]));
  const words = new Map<string, boolean>();
  const said = db
    .prepare('SELECT entry_id AS entryId, counts, taken_over AS over, run_id AS runId FROM inventory_stock_entry WHERE workspace_id = ? AND account_id = ? ORDER BY seq')
    .all(ctx.workspaceId, accountId) as { entryId: string; counts: number; over: number; runId: string }[];
  for (const w of said) if (w.over === 1 || livesOn(runs, w.runId)) words.set(rootId(byId, w.entryId), w.counts === 1);
  const over = new Set(said.filter((w) => w.over === 1).map((w) => w.entryId));

  const recorded = runs.some((r) => r.parts !== null);
  return {
    accountId,
    rows: all,
    byId,
    runs,
    vouchers,
    words,
    over,
    recorded,
    firstOld: recorded ? undefined : runs[0],
  };
}

/** Whether a run carried anything: it had goods, or it booked an entry. */
const carried = (r: PastRun): boolean => r.value !== null || r.booked;

/**
 * A run with nothing in stock, posted while no run that carried anything stood, looked at the account and booked nothing. It is no
 * first run: the first one with goods still takes over what stands there. One of an older version stays in the order, because
 * the runs after it were measured against it (`leftBy`).
 */
const beforeTheFirst = (r: PastRun, every: readonly PastRun[]): boolean =>
  r.parts !== null && !carried(r) && !every.some((x) => carried(x) && x.at < r.at && endOf(x) > r.at);

/**
 * THE OWNER'S RULE (23.12.2026): a first run with nothing in stock posts nothing, whatever stands on the account. An opening
 * balance without goods is somebody's figure; it shows as the difference and is never taken off. "First" as long as no run that
 * carried anything stands, so a first run taken back leaves the book where it began.
 */
const startsEmpty = (book: AccountBook, scope: RunScope): boolean => scope.noStock === true && !book.runs.some((r) => r.standing && carried(r));

/** The same for a run about to be drawn up: nothing is booked, so there is no word to say about an entry. */
export function firstRunWithoutStock(ctx: WorkspaceContext, scope: RunScope): boolean {
  return startsEmpty(readBook(ctx, scope.controlAccountId), scope);
}

/** Where a run ended in the order of writing. One whose reversal kept no place carries nothing from its post on. */
const endOf = (r: PastRun): number => (r.standing ? Infinity : Number.isFinite(r.reversedAt) ? r.reversedAt : r.at);

/**
 * Whether a word given with a run still lives: that run stands, or one does that was posted while the word was alive. Worked
 * out along the order of writing (`runs`), so a word that ended once stays ended, whatever is posted later: better asked
 * again than counted by an answer somebody took back.
 */
function livesOn(runs: readonly PastRun[], runId: string): boolean {
  const own = runs.find((r) => r.id === runId);
  if (own === undefined) return false;
  let end = endOf(own);
  for (const r of runs) if (r.at > own.at && r.at < end) end = Math.max(end, endOf(r));
  return end === Infinity;
}

/** True for an entry by hand the first run of the book takes over, or took over in a book from before the record. */
function takenOver(book: AccountBook, row: Row, asOf: string): boolean {
  if (row.own !== null || book.recorded) return false;
  if (book.firstOld !== undefined) return row.at < book.firstOld.at && row.date <= book.firstOld.asOf;
  return book.runs.length === 0 && row.date <= asOf;
}

/** The entry a chain of reversals began with. A word on one of them is a word on all: they never part. */
function rootId(byId: ReadonlyMap<string, Row>, entryId: string): string {
  let id = entryId;
  for (let up = byId.get(id)?.reverses ?? null; up !== null && byId.has(up); up = byId.get(id)?.reverses ?? null) id = up;
  return id;
}
const rootOf = (book: AccountBook, row: Row): Row => book.byId.get(rootId(book.byId, row.entryId)) as Row;

/** True for an entry this run takes over: the first run of the book, and no word on it yet. */
const takesOver = (book: AccountBook, row: Row, asOf: string): boolean => {
  const root = rootOf(book, row);
  return !book.words.has(root.entryId) && takenOver(book, root, asOf);
};

/** What is known of an entry: it counts, it stays beside the stock, or nobody said (`undefined`). */
function stateOf(book: AccountBook, scope: RunScope): (row: Row) => boolean | undefined {
  const now = new Map(scope.words.map((w) => [rootId(book.byId, w.entryId), w.counts]));
  return (row) => {
    const root = rootOf(book, row);
    if (row.own !== null || root.own !== null) return true;
    return now.get(root.entryId) ?? book.words.get(root.entryId) ?? (takenOver(book, root, scope.asOf) ? true : undefined);
  };
}

/** Whether an entry counts: TILL's own always, one by hand by the last word on it, because the first run took it over, or with the entry it reverses. */
function countsWith(book: AccountBook, scope: RunScope): (row: Row) => boolean {
  const state = stateOf(book, scope);
  return (row) => state(row) === true;
}

const sum = (rows: readonly Row[]): number => rows.reduce((s, r) => s + r.net, 0);

const swiss = (day: string): string => `${day.slice(8, 10)}.${day.slice(5, 7)}.${day.slice(0, 4)}`;

/** What a voucher is called: by its component when it has one kind, else by what they have in common. */
function voucherName(components: string): { 'de-CH': string; en: string } {
  if (components === 'freight') return { 'de-CH': 'Fracht', en: 'freight' };
  if (components === 'duty') return { 'de-CH': 'Zoll', en: 'duty' };
  return { 'de-CH': 'Bezugskosten', en: 'landed cost' };
}

type Fact = Pick<ChangePart, 'kind' | 'amountRappen'> & Partial<Pick<ChangePart, 'date' | 'runAsOf' | 'entryId' | 'voucherId'>> & { components?: string };

function textOf(f: Fact): ChangePart['text'] {
  const date = f.date === undefined || f.date === null ? '' : swiss(f.date);
  const run = f.runAsOf === undefined || f.runAsOf === null ? '' : swiss(f.runAsOf);
  switch (f.kind) {
    case 'freight_twice': {
      const name = voucherName(f.components ?? '');
      return { 'de-CH': `${name['de-CH']} vom ${date}, vom Lauf am ${run} doppelt gebucht`, en: `${name.en} of ${date}, booked twice by the run of ${run}` };
    }
    case 'run_taken_back':
      return { 'de-CH': `Lauf vom ${run} zurückgenommen, nachdem ein späterer auf ihm aufgebaut hatte`, en: `run of ${run} taken back after a later one was built on it` };
    case 'earlier_day_run':
      return { 'de-CH': `Lauf vom ${run}, erst nach einem späteren Tag gebucht`, en: `run of ${run}, posted after one for a later day` };
    case 'left_on_account':
      return { 'de-CH': `Stand auf dem Konto, den der Lauf am ${run} nicht ausgebucht hat`, en: `balance the run of ${run} did not clear` };
    case 'earlier_run':
      return { 'de-CH': `Differenz zum Stand nach dem Lauf vom ${run}, keiner einzelnen Buchung zuzuordnen`, en: `difference to where the run of ${run} left the account, not traceable to one entry` };
    case 'before_first_run':
      return { 'de-CH': `Buchung vom ${date}, stand schon vor dem ersten Lauf auf dem Konto`, en: `entry of ${date}, on the account before the first run` };
    case 'counted_entry':
      return { 'de-CH': `Buchung vom ${date} von Hand, zählt zum Lagerwert`, en: `entry of ${date} made by hand, counts as stock value` };
    case 'entry_beside':
      return { 'de-CH': `Buchung vom ${date} von Hand, zählt nicht zum Lagerwert`, en: `entry of ${date} made by hand, does not count as stock value` };
    case 'kept_beside':
      return { 'de-CH': `Buchung vom ${date} von Hand, bleibt neben dem Lagerwert auf dem Konto`, en: `entry of ${date} made by hand, stays on the account beside the stock value` };
  }
}

/** The number of the inventory account, a setting (default 1200). */
export const INVENTORY_CONTROL_ACCOUNT_SETTING = 'inventory.control_account';

/**
 * THE ONE READING of a stored `inventory.control_account`, whether it stands or stood once: nothing that shows means the
 * default. Which account the text names is the chart's answer (`accountsNamed`), never a comparison of our own: the text and
 * the account's own number may both carry white space an older version stored as it was typed. The run, the gate, a draft
 * without an account, the purchase line and the setting's history all read it here; two readings let a book past the gate
 * twice (critics of 23.12.2026). `test/inventory/stock-account-reader.test.mjs` keeps every other reader out.
 */
function numberIn(stored: unknown): string {
  const number = typeof stored === 'string' ? cutEnds(stored) : '';
  return number === '' ? String(settingDef(INVENTORY_CONTROL_ACCOUNT_SETTING)?.default) : number;
}

/** The number of the stock account by setting, as it is written there. */
export function stockAccountNumber(ctx: WorkspaceContext): string {
  return numberIn(getSetting(ctx, INVENTORY_CONTROL_ACCOUNT_SETTING));
}

/** The account the setting names: one, none, or `alike`, two that look the same, and then nobody can say which. */
export function stockAccountBySetting(ctx: WorkspaceContext): { accountId: string; alike: null } | { accountId: null; alike: StockAccountInUse[] | null } {
  const named = accountsNamed(ctx, stockAccountNumber(ctx));
  const [one] = named;
  if (one === undefined) return { accountId: null, alike: null };
  if (named.length === 1) return { accountId: one.id, alike: null };
  return { accountId: null, alike: named.map((a) => ({ accountId: a.id, accountNumber: a.number, accountName: a.name, because: ['looks_alike'] })) };
}

/** Whether the setting names this account, alone or as one of two that look alike. */
export function isStockAccountBySetting(ctx: WorkspaceContext, accountId: string): boolean {
  return accountsNamed(ctx, stockAccountNumber(ctx)).some((a) => a.id === accountId);
}

/** The parts that put right what earlier runs left: while one is booked, a correction by hand may stand on a later day. */
const PAST: ReadonlySet<ChangeKind> = new Set(['freight_twice', 'run_taken_back', 'earlier_day_run', 'left_on_account', 'earlier_run']);
/**
 * What the run books on an account beside the goods, when a part of it puts earlier runs right. With runs of an older
 * version in the book (`older`), an entry by hand that is counted is such a part: there it was most likely a correction.
 */
const putRight = (c: AccountChange, older: boolean): number => {
  const booked = c.parts.filter((p) => p.booked);
  const past = booked.some((p) => PAST.has(p.kind) || (p.kind === 'entry_beside' && p.runAsOf !== null) || (older && p.kind === 'counted_entry'));
  return past ? booked.reduce((n, p) => n + p.amountRappen, 0) : 0;
};

/**
 * What `run` left wrong on the account, as the parts that put it right. A run of this version leaves nothing, or what it
 * only named. An older one booked the difference to the run posted before it, whatever TILL had booked in between: that
 * gap is what it left, on top of what the run before had left. Without a run before it, it was measured against the whole
 * balance of the account, entries by hand included.
 */
function leftBy(book: AccountBook, run: PastRun): Fact[] {
  const counted = countsWith(book, { asOf: run.asOf, controlAccountId: book.accountId, words: [] });
  if (run.parts !== null) return run.parts.filter((p) => !p.booked && p.kind !== 'kept_beside').map((p) => ({ ...p }));
  const seen = book.rows.filter((r) => r.at < run.at && r.date <= run.asOf);
  const before = book.runs.filter((r) => r.at < run.at && r.reversedAt > run.at).at(-1);
  const nothingInStock = run.value === null;
  if (before === undefined) {
    if (nothingInStock) return standing(sum(seen.filter(counted)), run);
    return seen.filter((r) => !counted(r)).map((r) => ({ kind: 'entry_beside', amountRappen: r.net, date: r.date, entryId: r.entryId, runAsOf: run.asOf }));
  }
  const since = seen.filter((r) => r.own !== null && (r.at > before.at || r.date > before.asOf));
  const freight = since.filter((r) => r.own === 'freight');
  const parts = [...leftBy(book, before), ...takenBack(book, since, before)];
  return nothingInStock ? [...parts, ...standing((before.value ?? 0) + sum(freight), run)] : [...parts, ...twice(book, freight, run)];
}

/** Vouchers a run booked a second time, one part per voucher (a voucher and its reversal between the same runs cancel). */
function twice(book: AccountBook, rows: readonly Row[], run: PastRun): Fact[] {
  const byVoucher = new Map<string, { net: number; date: string }>();
  for (const r of rows) {
    const known = byVoucher.get(r.ownerId as string);
    byVoucher.set(r.ownerId as string, { net: (known?.net ?? 0) + r.net, date: known?.date ?? r.date });
  }
  return [...byVoucher].filter(([, v]) => v.net !== 0).map(([voucherId, v]) => ({
    kind: 'freight_twice', amountRappen: -v.net, date: v.date, voucherId, runAsOf: run.asOf, components: book.vouchers.get(voucherId)?.components ?? '',
  }));
}

function standing(amount: number, run: PastRun): Fact[] {
  return amount === 0 ? [] : [{ kind: 'left_on_account', amountRappen: -amount, runAsOf: run.asOf }];
}

/** Runs `before` had been measured against (posted before it, for a day it reaches) whose reversal is in `rows`. */
function takenBack(book: AccountBook, rows: readonly Row[], before: PastRun): Fact[] {
  return rows.filter((r) => r.own === 'run_reversal').flatMap((r): Fact[] => {
    const run = book.runs.find((x) => x.id === r.ownerId);
    return run === undefined || run.at > before.at || run.asOf > before.asOf ? [] : [{ kind: 'run_taken_back', amountRappen: -r.net, runAsOf: run.asOf }];
  });
}

/** One account of a run: what it carries, what the books hold, what the run books, and what that is made of. */
export interface AccountChange {
  accountId: string;
  subledger: number;
  baseline: number;
  delta: number;
  /** The change of the goods themselves: the change less the parts that are booked. */
  goods: number;
  parts: ChangePart[];
}

const partOf = (accountId: string, f: Fact, amountRappen: number, booked: boolean): ChangePart => ({
  kind: f.kind,
  accountId,
  amountRappen,
  booked,
  date: f.date ?? null,
  runAsOf: f.runAsOf ?? null,
  entryId: f.entryId ?? null,
  voucherId: f.voucherId ?? null,
  text: 'text' in f ? (f as unknown as ChangePart).text : textOf(f),
});

function accountChange(ctx: WorkspaceContext, subledger: number, scope: RunScope, heals: boolean): AccountChange {
  const accountId = scope.controlAccountId;
  const book = readBook(ctx, accountId);
  if (startsEmpty(book, scope)) return { accountId, subledger, baseline: subledger, delta: 0, goods: 0, parts: [] };
  const counts = countsWith(book, scope);
  const upTo = book.rows.filter((r) => r.date <= scope.asOf);
  const baseline = sum(upTo.filter(counts));

  // The run this one follows: the standing one for the latest day up to the cut-off, of those the one posted last.
  const last = book.runs.filter((r) => r.standing && r.asOf <= scope.asOf).reduce<PastRun | undefined>((best, r) => (best === undefined || r.asOf >= best.asOf ? r : best), undefined);
  const before = countsWith(book, { ...scope, words: [] });
  const said: Fact[] = saidNow(book, upTo, scope, before);
  let facts: Fact[] = [];
  let left: Fact[] = [];
  let normal: number;
  // The first run of a book takes over what stands there, entry by entry.
  if (book.firstOld === undefined) {
    for (const r of upTo) if (r.own === null && takesOver(book, r, scope.asOf) && counts(r)) facts.push({ kind: 'before_first_run', amountRappen: -r.net, date: r.date, entryId: r.entryId });
  }
  // Named already, or a word this run changes: not a second time below.
  const countedBefore = (r: Row): Fact | null =>
    r.own !== null || !before(r) || !counts(r) || facts.some((f) => f.entryId === r.entryId) ? null
      : { kind: book.over.has(r.entryId) || takesOver(book, r, scope.asOf) ? 'before_first_run' : 'counted_entry', amountRappen: -r.net, date: r.date, entryId: r.entryId };
  if (last === undefined) {
    // No run stands: the goods are the whole difference, less what the reasons name. What a run that was taken back had
    // taken over is named again, or its amount would pass for goods.
    facts.push(...said);
    for (const r of upTo) { const fact = countedBefore(r); if (fact !== null) facts.push(fact); }
    normal = subledger - baseline - facts.reduce((s, f) => s + f.amountRappen, 0);
  } else {
    left = leftBy(book, last);
    facts.push(...left);
    const since = upTo.filter((r) => r.own !== null && r.at > last.at);
    facts.push(...takenBack(book, since, last));
    for (const r of since) {
      const run = r.own === 'run' ? book.runs.find((x) => x.id === r.ownerId) : undefined;
      if (run?.standing === true) facts.push({ kind: 'earlier_day_run', amountRappen: -r.net, runAsOf: run.asOf });
    }
    facts.push(...said);
    // An entry that counted already and that the last run did not see: for a day it did not reach, or written since (the
    // reversal of an entry that counts).
    for (const r of upTo) {
      const fact = r.date <= last.asOf && r.at < last.at ? null : countedBefore(r);
      if (fact === null) continue;
      facts.push(fact);
      if (fact.kind === 'counted_entry') said.push(fact);
    }
    const freight = upTo.filter((r) => r.own === 'freight' && (r.at > last.at || r.date > last.asOf));
    normal = subledger - (last.value ?? 0) - sum(freight);
  }
  const rest = subledger - baseline - normal - facts.reduce((s, f) => s + f.amountRappen, 0);
  if (rest !== 0 && last !== undefined) {
    // Older runs posted out of order can leave more than the reasons explain. What is left over against a named amount means
    // the name does not hold, so then only the difference is said, never a reason that may be wrong.
    const doubtful = left.some((f) => Math.sign(f.amountRappen) === -Math.sign(rest));
    const known = doubtful ? left.reduce((s, f) => s + f.amountRappen, 0) : 0;
    if (doubtful) facts = facts.filter((f) => !left.includes(f));
    facts.push({ kind: 'earlier_run', amountRappen: rest + known, runAsOf: last.asOf });
  }

  // An entry an older run had booked away and a person now counts changes nothing, nor does one with its reversal.
  const chainOf = (f: Fact): string | null => (f.entryId == null ? null : rootId(book.byId, f.entryId));
  const byRoot = new Map<string, number>();
  for (const f of facts) { const id = chainOf(f); if (id !== null) byRoot.set(id, (byRoot.get(id) ?? 0) + f.amountRappen); }
  const named = facts.filter((f) => { const id = chainOf(f); return f.amountRappen !== 0 && (id === null || byRoot.get(id) !== 0); });
  const kept = keptBeside(book, scope, before).map((fact) => ({ fact, amount: fact.amountRappen, booked: false }));
  const parts = [...bookedOf(named, said, heals), ...kept].map(({ fact, amount, booked }) => partOf(accountId, fact, amount, booked));
  const delta = normal + parts.filter((p) => p.booked).reduce((s, p) => s + p.amountRappen, 0);
  return { accountId, subledger, baseline: subledger - delta, delta, goods: normal, parts };
}

/**
 * Which of the named amounts a run books. All of them when it heals. When it only names what earlier runs left wrong,
 * that stays out, except what a person already put right by hand: a counted entry takes back as much of the fault as it
 * is worth, so the two are booked together (they are nothing), and only the rest is named again.
 */
function bookedOf(facts: readonly Fact[], said: readonly Fact[], heals: boolean): { fact: Fact; amount: number; booked: boolean }[] {
  const isPast = (f: Fact): boolean => !said.includes(f) && f.kind !== 'before_first_run' && f.kind !== 'counted_entry';
  const past = facts.filter(isPast);
  const words = facts.filter((f) => said.includes(f)).reduce((s, f) => s + f.amountRappen, 0);
  if (heals || past.reduce((s, f) => s + f.amountRappen, 0) + words === 0) return facts.map((fact) => ({ fact, amount: fact.amountRappen, booked: true }));
  let undoes = words;
  return facts.flatMap((fact) => {
    if (!isPast(fact)) return [{ fact, amount: fact.amountRappen, booked: true }];
    const back = Math.sign(undoes) === -Math.sign(fact.amountRappen) ? Math.sign(fact.amountRappen) * Math.min(Math.abs(undoes), Math.abs(fact.amountRappen)) : 0;
    undoes += back;
    return [{ fact, amount: back, booked: true }, { fact, amount: fact.amountRappen - back, booked: false }].filter((p) => p.amount !== 0);
  });
}

/** The entries whose word this run changes: one counted from now on, one that no longer counts. */
function saidNow(book: AccountBook, upTo: readonly Row[], scope: RunScope, before: (row: Row) => boolean): Fact[] {
  const now = countsWith(book, scope);
  // What this very run would take over has no word to change yet.
  const fresh = (r: Row): boolean => book.firstOld === undefined && r.own === null && takesOver(book, r, scope.asOf);
  return upTo.filter((r) => before(r) !== now(r) && !fresh(r)).map((r) =>
    now(r)
      ? { kind: 'counted_entry', amountRappen: -r.net, date: r.date, entryId: r.entryId }
      : { kind: 'entry_beside', amountRappen: r.net, date: r.date, entryId: r.entryId });
}

/** The entries a person leaves beside the stock with this very run, with what each and its reversals leave on the account. */
function keptBeside(book: AccountBook, scope: RunScope, before: (row: Row) => boolean): Fact[] {
  const now = stateOf(book, scope);
  const roots = new Set(scope.words.map((w) => rootId(book.byId, w.entryId)));
  return [...roots].flatMap((id): Fact[] => {
    const root = book.byId.get(id);
    if (root === undefined || now(root) !== false || before(root)) return [];
    const net = sum(book.rows.filter((r) => rootId(book.byId, r.entryId) === id));
    return net === 0 ? [] : [{ kind: 'kept_beside', amountRappen: net, date: root.date, entryId: id }];
  });
}

/** Why an account is one of the stock accounts of a book. */
export type StockAccountUse = 'this_run' | 'run' | 'landed_cost' | 'setting' | 'looks_alike';

export interface StockAccountInUse {
  accountId: string;
  accountNumber: string;
  accountName: string;
  because: StockAccountUse[];
}

/**
 * THE GATE: every stock account the book has or ever had when there is more than one, null when there is one. Draft, post,
 * opening, approval card and reconciliation ask here before anything is worked out, because `stockChange` is right for one
 * account only. An account is one when it is that of the run at hand (`controlAccountId`), of a run posted before, taken back or
 * not, of a landed cost voucher that booked, taken back or not, or when it is or was the setting and anything is booked on it.
 *
 * Nothing is weighed here: no balance, no day, no clock. A run of an older version with nothing in stock kept no word about its
 * account, so it counts for every account that was ever the setting.
 */
export function severalStockAccounts(ctx: WorkspaceContext, controlAccountId: string): StockAccountInUse[] | null {
  const settings = everTheSetting(ctx);
  const used = traces(ctx, settings, new Map([[controlAccountId, new Set([settings.includes(controlAccountId) ? 'setting' : 'this_run'])]]));
  return used.size === 1 ? null : inWords(ctx, used);
}

/** Adds to `used` every account the book has a trace of stock on, and why. */
function traces(ctx: WorkspaceContext, settings: readonly string[], used: Map<string, Set<StockAccountUse>>): Map<string, Set<StockAccountUse>> {
  const db = ctx.store.db;
  const ws = ctx.workspaceId;
  const add = (id: string, use: StockAccountUse): void => { used.set(id, (used.get(id) ?? new Set()).add(use)); };
  const ids = (sql: string): string[] => (db.prepare(sql).all({ ws }) as { id: string }[]).map((r) => r.id);

  const runs = "FROM inventory_valuation_run r WHERE r.workspace_id = :ws AND r.status IN ('posted', 'reversed')";
  for (const id of ids(`SELECT DISTINCT r.control_account_id AS id ${runs} AND r.control_account_id IS NOT NULL`)) add(id, 'run');
  for (const id of ids(`SELECT DISTINCT l.control_account_id AS id FROM inventory_valuation_line l WHERE l.workspace_id = :ws AND l.run_id IN (SELECT r.id ${runs})`)) add(id, 'run');
  for (const id of ids('SELECT DISTINCT inventory_account_id AS id FROM landed_cost_voucher WHERE workspace_id = :ws AND journal_entry_id IS NOT NULL')) add(id, 'landed_cost');

  const wordless = db
    .prepare(`SELECT 1 ${runs} AND r.control_account_id IS NULL AND NOT EXISTS (SELECT 1 FROM inventory_valuation_line l WHERE l.workspace_id = :ws AND l.run_id = r.id) LIMIT 1`)
    .get({ ws }) !== undefined;
  const booked = db.prepare("SELECT 1 FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.account_id = ? AND e.status = 'posted' LIMIT 1");
  for (const id of settings) {
    if (wordless) add(id, 'run');
    if (booked.get(ws, id) !== undefined) add(id, 'setting');
  }

  return used;
}

function inWords(ctx: WorkspaceContext, used: Map<string, Set<StockAccountUse>>): StockAccountInUse[] {
  const named = ctx.store.db.prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?');
  return [...used]
    .map(([accountId, because]) => {
      const { number, name } = named.get(ctx.workspaceId, accountId) as { number: string; name: string };
      return { accountId, accountNumber: number, accountName: name, because: [...because] };
    })
    .sort((a, b) => (a.accountNumber < b.accountNumber ? -1 : 1));
}

/**
 * The one account this book can be valued on: the only one it has a trace of stock on. Null when it has none yet (every account
 * will do) or several (none will, for good). Whoever books on another account or names one takes the valuation from this one.
 */
function theOneAccount(ctx: WorkspaceContext): StockAccountInUse | null {
  const used = traces(ctx, everTheSetting(ctx), new Map());
  return used.size === 1 ? inWords(ctx, used)[0]! : null;
}

/** What TILL itself booked as stock on an account and nobody took back. */
interface Standing {
  /** What a person can still take back. */
  runs: number;
  vouchers: number;
  /** What nobody can take back: it was booked in a year that is closed, or touches VAT in a month whose return is filed. */
  closed: number;
  /** When the last of the closed ones was booked. */
  closedAt: string;
}

function standsOn(ctx: WorkspaceContext, accountId: string): Standing {
  const booked = ctx.store.db
    .prepare(`SELECT 'runs' AS what, r.as_of AS date, r.posted_at AS at, r.journal_entry_id AS entryId FROM inventory_valuation_run r WHERE r.workspace_id = :ws AND r.status = 'posted'
                AND (r.control_account_id = :account OR EXISTS (SELECT 1 FROM inventory_valuation_line l WHERE l.workspace_id = :ws AND l.run_id = r.id AND l.control_account_id = :account))
              UNION ALL
              SELECT 'vouchers', v.effective_date, v.allocated_at, v.journal_entry_id FROM landed_cost_voucher v WHERE v.workspace_id = :ws AND v.inventory_account_id = :account AND v.status = 'allocated'`)
    .all({ ws: ctx.workspaceId, account: accountId }) as { what: 'runs' | 'vouchers'; date: string; at: string | null; entryId: string | null }[];
  const standing: Standing = { runs: 0, vouchers: 0, closed: 0, closedAt: '' };
  for (const b of booked) {
    // The question the reversing entry will be asked, over the same lines. Any other lock a person can lift.
    const open = assertOpenForLines(ctx, b.date, b.entryId === null ? [] : linesOfEntry(ctx, b.entryId));
    if (open.ok || (open.reason !== 'year_close' && open.reason !== 'vat_filed')) standing[b.what] += 1;
    else {
      standing.closed += 1;
      if ((b.at ?? '') > standing.closedAt) standing.closedAt = b.at ?? '';
    }
  }
  return standing;
}

/**
 * The account a voucher on `accountId` would take the valuation from: a run or freight of TILL stands on it. An account that is only
 * there through something taken back or an entry made by hand is not named: it says nothing about where the goods are, and it
 * may be the bank. What nobody can take back (`closed`) gives way to a person who moved the setting here afterwards, by hand, and said
 * why. No other way makes such a move (`byHandOnly` in `settings.ts`), and the configuration ledger says which one a change took.
 */
export function accountStillInUse(ctx: WorkspaceContext, accountId: string): { account: StockAccountInUse; closed: number } | null {
  const one = theOneAccount(ctx);
  if (one === null || one.accountId === accountId) return null;
  const { runs, vouchers, closed, closedAt } = standsOn(ctx, one.accountId);
  if (runs + vouchers === 0) {
    const moved = settingChanges(ctx).filter((c) => onChart(ctx, c.was) !== onChart(ctx, c.now)).at(-1);
    if (closed === 0 || (moved !== undefined && moved.byHand === 1 && moved.reason.trim() !== '' && moved.at > closedAt)) return null;
  }
  return { account: one, closed };
}

/** What a move of the setting costs a book. `in_use`: runs or freight that can be taken back stand on its account. */
export type StockAccountMove = { why: 'in_use'; stockAccountNumber: string; runs: number; vouchers: number } | { why: 'no_run_after'; stockAccountNumber: string };

/**
 * Null when the setting may move to `value`: the book has no trace of stock yet, `value` names the one account it can be valued on
 * or the account the setting names already, or the book cannot be valued any more. Any other move takes the valuation from that account, whatever the setting names today, because
 * a trace counts for good (`severalStockAccounts`).
 */
export function stockAccountMove(ctx: WorkspaceContext, value: unknown): StockAccountMove | null {
  const one = theOneAccount(ctx);
  const named = accountsNamed(ctx, numberIn(value));
  const to = named.length === 1 ? named[0]!.id : null;
  if (one === null || (to !== null && (to === one.accountId || to === stockAccountBySetting(ctx).accountId))) return null;
  const { runs, vouchers } = standsOn(ctx, one.accountId);
  const stockAccount = cutEnds(one.accountNumber);
  return runs + vouchers > 0 ? { why: 'in_use', stockAccountNumber: stockAccount, runs, vouchers } : { why: 'no_run_after', stockAccountNumber: stockAccount };
}

interface SettingChange {
  was: string | null;
  now: string | null;
  reason: string;
  at: string;
  /** 1 when a person made it by hand: no package, revert, automation or Vorschlag. */
  byHand: 0 | 1;
}

/** Every change of the setting, in the order it was made. */
function settingChanges(ctx: WorkspaceContext): SettingChange[] {
  return ctx.store.db
    .prepare(`SELECT s.old_value_json AS was, s.new_value_json AS now, COALESCE(s.reason, '') AS reason, s.at,
                     EXISTS (SELECT 1 FROM config_change c WHERE c.workspace_id = s.workspace_id AND c.area = 'settings' AND c.area_row_id = s.id
                               AND c.seat = 'person' AND c.source = 'direct' AND c.vorschlag IS NULL) AS byHand
                FROM workspace_setting_change s WHERE s.workspace_id = ? AND s.key = ? ORDER BY s.rowid`)
    .all(ctx.workspaceId, INVENTORY_CONTROL_ACCOUNT_SETTING) as SettingChange[];
}

/** The number a stored value of the setting named. */
const then = (json: string | null): string => numberIn(json === null ? null : JSON.parse(json));

/** The accounts of the chart a stored value of the setting names. */
const onChart = (ctx: WorkspaceContext, json: string | null): string => accountsNamed(ctx, then(json)).map((a) => a.id).join();

/** Every account that is or was the stock account by setting, the default included when a change says it stood. */
function everTheSetting(ctx: WorkspaceContext): string[] {
  const numbers = new Set([stockAccountNumber(ctx), ...settingChanges(ctx).flatMap((c) => [then(c.was), then(c.now)])]);
  return [...new Set([...numbers].flatMap((n) => accountsNamed(ctx, n).map((a) => a.id)))];
}

/** The change of the one stock account a run is about, for the stock value it carries. Only for a book the gate let pass. */
export function stockChange(ctx: WorkspaceContext, valueRappen: number, scope: RunScope): AccountChange {
  return accountChange(ctx, valueRappen, scope, scope.namesOnly !== true && getSetting<string>(ctx, RUN_CORRECTION_SETTING) !== 'name');
}

/** What the books hold as stock value at a day, by the rule. With nothing in stock before the first run: only what TILL booked itself. */
export function booksHold(ctx: WorkspaceContext, scope: RunScope): number {
  const book = readBook(ctx, scope.controlAccountId);
  const counts = startsEmpty(book, scope) ? (r: Row): boolean => r.own !== null : countsWith(book, scope);
  return sum(book.rows.filter((r) => r.date <= scope.asOf).filter(counts));
}

/** An entry on the stock account a person has to say a word about before the next run. */
export interface OpenStockEntry {
  entryId: string;
  accountId: string;
  date: string;
  amountRappen: number;
}

/**
 * The entries by hand a run has to be told about: every one on the stock account that nobody said a word about and the first
 * run of the book does not take over. In a new book as in an old one, whatever the setting: an opening balance entered
 * late, a purchase booked on the account, a balance moved over by hand, a fault somebody already corrected, all look like
 * an entry about something else. An entry and its reversal are one question, and none once they cancel.
 *
 * Entries dated after the run are left to the run that reaches them, except when this one puts an old fault right
 * (`change`): the correction may already stand on a later day. A first run with nothing in stock books nothing, so it asks nothing.
 */
export function openStockEntries(ctx: WorkspaceContext, change: AccountChange | null, scope: RunScope): OpenStockEntry[] {
  const older = ctx.store.db
    .prepare("SELECT 1 FROM inventory_valuation_run WHERE workspace_id = ? AND status IN ('posted', 'reversed') AND change_parts_json IS NULL LIMIT 1")
    .get(ctx.workspaceId) !== undefined;
  const heals = change !== null && putRight(change, older) !== 0;
  const book = readBook(ctx, scope.controlAccountId);
  if (startsEmpty(book, scope)) return [];
  const state = stateOf(book, scope);
  const groups = new Map<string, { root: Row; upTo: number; all: number }>();
  for (const r of book.rows) {
    if (state(r) !== undefined) continue;
    const root = rootOf(book, r);
    const g = groups.get(root.entryId) ?? { root, upTo: 0, all: 0 };
    groups.set(root.entryId, { root, upTo: g.upTo + (r.date <= scope.asOf ? r.net : 0), all: g.all + r.net });
  }
  return [...groups.values()]
    .filter(({ upTo, all }) => upTo !== 0 || (heals && all !== 0))
    .map(({ root }) => ({ entryId: root.entryId, accountId: book.accountId, date: root.date, amountRappen: root.net }));
}

/** What a run records about the entries of its stock account when it is posted: what it took over, and the words given. */
export function wordsToRecord(ctx: WorkspaceContext, scope: RunScope): { accountId: string; entryId: string; counts: boolean; takenOver: boolean }[] {
  const book = readBook(ctx, scope.controlAccountId);
  if (startsEmpty(book, scope)) return [];
  const accountId = book.accountId;
  const said = new Set(scope.words.map((w) => rootId(book.byId, w.entryId)));
  const over = book.rows.filter((r) => takenOver(book, r, scope.asOf) && takesOver(book, r, scope.asOf) && !said.has(rootOf(book, r).entryId));
  return [
    ...over.map((r) => ({ accountId, entryId: r.entryId, counts: true, takenOver: true })),
    ...scope.words.map((w) => ({ accountId, entryId: w.entryId, counts: w.counts, takenOver: false })),
  ];
}

/** Whether a word can be said about an entry: it stands on the stock account, and it is not TILL's own. */
export function wordProblem(ctx: WorkspaceContext, entryId: string, controlAccountId: string): 'not_found' | 'not_a_hand_entry' | null {
  const row = readBook(ctx, controlAccountId).rows.find((r) => r.entryId === entryId);
  return row === undefined ? 'not_found' : row.own !== null ? 'not_a_hand_entry' : null;
}

/** A posted run that has to be reversed before an act can go ahead. `periodLocked`: its month is, so the reversal is refused. */
export interface RunInTheWay {
  runId: string;
  asOf: string;
  periodLocked?: true;
}

/**
 * The standing runs an act would come in under, newest first, which is the order to reverse them in (§12.1):
 *  - `{ post: day }`: every run of a later day;
 *  - `{ reverse: runId }`: every run of the same or a later day posted after it.
 * What the act would change is not asked: a run reaches later days by its entry, by a lower value, by an answer about an
 * entry, by what it takes over as the first run with goods. A list of such ways is only ever complete until the next one.
 *
 * "After" is the order the runs were written in, as `readBook` reads it: the place of the run's entry, for a run that booked
 * nothing the place behind the last entry it saw, and never the clock but for such a run of an older version.
 */
export function runsInTheWay(ctx: WorkspaceContext, act: { post: string } | { reverse: string }): RunInTheWay[] {
  const rows = ctx.store.db
    .prepare(
      `SELECT r.id AS runId, r.as_of AS asOf FROM inventory_valuation_run r
         LEFT JOIN journal_entry b ON b.id = r.journal_entry_id AND b.workspace_id = r.workspace_id
         LEFT JOIN journal_entry a ON a.id = r.after_entry_id AND a.workspace_id = r.workspace_id
        WHERE r.workspace_id = ? AND r.status = 'posted'
        ORDER BY COALESCE(b.rowid, 0.5 + COALESCE(CASE WHEN r.change_parts_json IS NOT NULL THEN a.rowid
                   ELSE (SELECT MAX(e.rowid) FROM journal_entry e WHERE e.workspace_id = r.workspace_id AND e.created_at <= r.posted_at) END, 0)) DESC,
                 COALESCE(r.posted_seq, 0) DESC, r.posted_at DESC, r.created_at DESC, r.rowid DESC`,
    )
    .all(ctx.workspaceId) as RunInTheWay[];
  const standing = rows.map((r): RunInTheWay => (ctx.periods.assertOpen(r.asOf).ok ? r : { ...r, periodLocked: true }));
  if ('post' in act) return standing.filter((r) => r.asOf > act.post);
  const at = standing.findIndex((r) => r.runId === act.reverse);
  return standing.slice(0, Math.max(0, at)).filter((r) => r.asOf >= (standing[at]?.asOf ?? ''));
}
