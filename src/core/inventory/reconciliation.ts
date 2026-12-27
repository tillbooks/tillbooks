/**
 * J06, the inventory valuation RUN and the GL link (OP11 for the Inventory domain). This is the ctx /
 * SQL half; it reads the J03 valuation through its PUBLIC API (`inventoryValuationPreview`) and never
 * reaches into the pure calculators or forks a method. J06 is the ONLY path an inventory valuation
 * figure reaches the General Ledger, and it reaches it through A02 `postEntry` / `reverseEntry` and no
 * second door.
 *
 * THE ONE IDENTITY THIS FILE EXISTS TO HOLD (spec §4, OP11), asserted in
 * `test/inventory/valuation-gl-link.test.mjs`:
 *
 *   after a successful posted valuation for a cut-off, for every inventory control account C:
 *     gl_balance(C, as_of) === subledger_valuation(C, as_of)
 *
 * It holds BY CONSTRUCTION because a run posts the DELTA between what J03 reports and what the GL
 * currently carries: `delta(C) = subledger(C) - gl_balance(C, as_of)`. Whatever C held before (an
 * opening entry, a D01 `stock` run, a prior J06 run, a stray manual posting), the delta closes the gap
 * exactly, so the balance equals the sub-ledger the instant the entry is sealed. A re-run over an
 * unchanged ledger computes delta 0 and posts nothing, which is what makes the value idempotent on top
 * of the row-level §H-IDEMPOTENT guard.
 *
 * THE FIVE MONEY-PATH LAWS, enforced here:
 *   - APPEND-ONLY / §H-AUDIT: a correction is a `reverseEntry` plus a fresh run, never an edit. The
 *     line rows are immutable at the DB layer; a posted run's financial identity is frozen (triggers
 *     in `reconciliationSchema.ts`).
 *   - §H-IDEMPOTENT: a replayed run key returns the cached run and posts nothing; the A02 post carries
 *     its own derived key, so a replayed post mints ONE journal.
 *   - §H-PERIOD: a create or post whose cut-off is in a soft/hard-closed period is refused BEFORE any
 *     write (postEntry re-checks, so this is the early structured refusal, not the only one).
 *   - §H-TENANT: every read and write scopes by workspace_id.
 *   - P2 money: J03 owns the single rounding point; J06 posts the already-integer Rappen it reports and
 *     never re-rounds. A02 receives only balanced integer lines.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result, Err } from '../result.js';

/**
 * An internal computation that either fails with a structured `Err` (which a verb returns verbatim) or
 * carries a typed value. Distinct from `Result<T>` on purpose: `Result` constrains `T` to an object
 * with a string index signature, which the shaped interfaces below deliberately do not have.
 */
type Computed$<T> = { readonly ok: true; readonly value: T } | Err;
import { reverseOwnedEntry, INVENTORY_VALUATION_REVERSAL_OWNER } from '../ledger/reverseEntry.js';
import { inventoryValuationPreview, resolveMethodAt } from './valuationPolicy.js';
import { normaliseMethod, VALUATION_METHODS } from './valuation.js';
import type { ValuationMethod } from './valuation.js';
import type { StandingFact } from './writedownFacts.js';
import { getSetting } from '../settings/index.js';
import { isGovernedSeat } from '../access/capability.js';
import { postEventInternalChecked } from '../ledger/postingRules/door.js';
import { entryTextFor } from '../settlement/entryText.js';
import { accountNumberKey, accountsNamed } from '../accounts/number.js';
import { fingerprintsOnce, glBalanceAt, isStaleDraft, ledgerFingerprint, runChange, scopeOfRun } from './valuationChange.js';
import { booksHold, firstRunWithoutStock, INVENTORY_CONTROL_ACCOUNT_SETTING, isStockAccountBySetting, openStockEntries, runsInTheWay, severalStockAccounts, stockAccountBySetting, stockAccountNumber, stockChange, wordProblem, wordsToRecord } from './stockAccount.js';
import type { AccountChange, ChangePart, RunInTheWay, RunScope, StockAccountInUse, StockEntryWord } from './stockAccount.js';
import {
  WRITEDOWN_REASON_SETTING, factPayload, insertWriteDown, saidAt, statementsAt,
} from './writedownFacts.js';
import { OLD_WRITE_DOWNS_OPEN, askOldWriteDowns, openWriteDowns } from './writedownQuestion.js';
import { fiscalYearOf } from '../ledger/periods.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const PERIOD_RE = /^\d{4}-\d{2}$/;

/** The KMU accounts a valuation adjustment moves by default (spec §4; the D01 convention). */
const DEFAULT_CHANGE_ACCOUNT = '4200'; // Bestandesänderung / Einkauf Handelswaren

const RUN_SOURCE = 'inventory_valuation';

// --- shapes -------------------------------------------------------------------------------------

/** The states of a run (§H-ENUM). `discarded` (D334): a draft nobody will post; nothing was booked. */
export const VALUATION_RUN_STATUSES = ['draft', 'posted', 'reversed', 'discarded'] as const;

interface RunRow {
  id: string;
  workspace_id: string;
  as_of: string;
  period: string | null;
  method: string;
  status: string;
  total_value_rappen: number;
  delta_rappen: number;
  line_count: number;
  journal_entry_id: string | null;
  reversing_journal_entry_id: string | null;
  prior_run_id: string | null;
  filters_json: string | null;
  ledger_fingerprint: string | null;
  notes: string | null;
  is_opening: number;
  idempotency_key: string;
  created_at: string;
  created_by: string | null;
  posted_at: string | null;
  posted_by: string | null;
  discarded_at: string | null;
  discarded_by: string | null;
  discard_reason: string | null;
  control_account_id: string | null;
  stock_entries_json: string | null;
  change_parts_json: string | null;
}

interface LineRow {
  id: string;
  run_id: string;
  item_id: string;
  item_name: string | null;
  location_id: string | null;
  lot_id: string | null;
  serial_id: string | null;
  qty: number;
  unit_cost_rappen: number | null;
  value_rappen: number;
  control_account_id: string;
  market_value_rappen: number | null;
  is_market_write_down: number;
  write_down_rappen: number | null;
  valuation_basis: string | null;
  reason: string | null;
}

const RUN_COLUMNS = `id, workspace_id, as_of, period, method, status, total_value_rappen, delta_rappen,
  line_count, journal_entry_id, reversing_journal_entry_id, prior_run_id, filters_json,
  ledger_fingerprint, notes, is_opening, idempotency_key, created_at, created_by, posted_at, posted_by,
  discarded_at, discarded_by, discard_reason,
  control_account_id, stock_entries_json, change_parts_json`;

const LINE_COLUMNS = `id, run_id, item_id, item_name, location_id, lot_id, serial_id, qty,
  unit_cost_rappen, value_rappen, control_account_id, market_value_rappen, is_market_write_down,
  write_down_rappen, valuation_basis, reason`;

// --- small helpers ------------------------------------------------------------------------------

function accountExists(ctx: WorkspaceContext, accountId: string): boolean {
  return (
    ctx.store.db.prepare('SELECT id FROM account WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, accountId) !==
    undefined
  );
}

/**
 * Round 4 (Lager, 25.11.2026): the figure the books hold for inventory as of `asOf`, the one D01's
 * `stock_valuation_report` names `postedValueMinor`: what TILL's own entries and the entries counted as stock value left
 * on the stock account (§12), so freight a voucher booked since the last run is posted, and a purchase someone booked
 * there by hand is not. `source` is `run` once a run up to `asOf` stands (its method comes with it); without one the
 * control account's balance is what the first run takes over (`gl`), so a book whose stock arrived as an A04 opening
 * balance is not reported as wholly unposted. With several stock accounts nobody can say it: null, and `several` names them.
 * §H-TENANT on every query.
 */
export function postedInventoryBaseline(
  ctx: WorkspaceContext,
  asOf: string,
): { valueRappen: number | null; method: string | null; source: 'run' | 'gl'; several: StockAccountInUse[] | null } {
  const run = ctx.store.db
    .prepare(
      `SELECT method FROM inventory_valuation_run
        WHERE workspace_id = ? AND status = 'posted' AND as_of <= ?
        ORDER BY as_of DESC, posted_at DESC, created_at DESC, id DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, asOf) as { method: string } | undefined;
  const accounts = resolveControlAccounts(ctx, {});
  const source = run === undefined ? 'gl' : 'run';
  const method = run?.method ?? null;
  if (!accounts.ok) return { valueRappen: null, method, source, several: stockAccountBySetting(ctx).alike };
  const controlAccountId = accounts.value.inventoryAccountId;
  const several = severalStockAccounts(ctx, controlAccountId);
  if (several !== null) return { valueRappen: null, method, source, several };
  return { valueRappen: booksHold(ctx, { asOf, controlAccountId, words: [] }), method, source, several };
}

/**
 * What a run at `asOf` would book once the goods are worth `moreRappen` more than they are read now. Null when the control account is not set up, in a book with several
 * stock accounts, and while entries by hand on the stock account wait for a word (`openEntries`): no amount can be promised.
 */
export function nextRunChange(ctx: WorkspaceContext, asOf: string, moreRappen: number): { deltaRappen: number | null; openEntries: number; several?: StockAccountInUse[] } {
  const accounts = resolveControlAccounts(ctx, {});
  const computed = computeValuation(ctx, asOf, undefined, undefined);
  if (!accounts.ok || !computed.ok) return { deltaRappen: null, openEntries: 0 };
  const scope: RunScope = { asOf, controlAccountId: accounts.value.inventoryAccountId, words: [], noStock: computed.value.lines.length === 0 };
  const several = severalStockAccounts(ctx, scope.controlAccountId);
  if (several !== null) return { deltaRappen: null, openEntries: 0, several };
  const change = stockChange(ctx, computed.value.totalValueRappen + moreRappen, scope);
  const openEntries = openStockEntries(ctx, change, scope).length;
  return { deltaRappen: openEntries > 0 ? null : change.delta, openEntries };
}

/**
 * The last calendar day of a `YYYY-MM` period, for the cut-off of a period-end valuation.
 * `new Date(y, m, 0)` is the previous month's last day, i.e. the last day of month `m` (1-based).
 */
function periodEnd(period: string): string {
  const [y, m] = period.split('-').map((n) => Number.parseInt(n, 10));
  const d = new Date(Date.UTC(y as number, m as number, 0));
  return d.toISOString().slice(0, 10);
}

function periodOf(asOf: string): string {
  return asOf.slice(0, 7);
}

interface ControlAccounts {
  inventoryAccountId: string;
  changeAccountId: string;
}

/**
 * Resolve the inventory control account (debited to raise the figure) and its counter (the COGS /
 * inventory-change account). Defaults to the KMU `1200` / `4200`; either may be overridden per run,
 * and an overridden account must exist in this workspace (§H-TENANT). A per-item / per-category
 * override is a documented forward seam (no D00 master field exists yet), so every line of a run
 * currently resolves to the one control account, and the journal builder groups by it regardless.
 */
function resolveControlAccounts(
  ctx: WorkspaceContext,
  input: { inventoryAccountId?: string; changeAccountId?: string },
): Computed$<ControlAccounts> {
  let inventoryAccountId: string | undefined;
  if (typeof input.inventoryAccountId === 'string' && input.inventoryAccountId.length > 0) {
    if (!accountExists(ctx, input.inventoryAccountId)) return err('invalid_reference', { field: 'inventoryAccountId' });
    inventoryAccountId = input.inventoryAccountId;
  } else {
    // D172 (round 5): the workspace setting names the control account; 1200 is its default.
    const { accountId, alike } = stockAccountBySetting(ctx);
    if (alike !== null) return refuseAlike(alike);
    inventoryAccountId = accountId ?? undefined;
  }
  let changeAccountId: string | undefined;
  let looksAlike: { id: string; number: string; name: string }[] = [];
  if (typeof input.changeAccountId === 'string' && input.changeAccountId.length > 0) {
    if (!accountExists(ctx, input.changeAccountId)) return err('invalid_reference', { field: 'changeAccountId' });
    changeAccountId = input.changeAccountId;
  } else {
    const named = accountsNamed(ctx, DEFAULT_CHANGE_ACCOUNT);
    if (named.length > 1) looksAlike = named;
    else changeAccountId = named[0]?.id;
  }
  if (inventoryAccountId === undefined || changeAccountId === undefined) {
    return err('needs_inventory_accounts', { accounts: [stockAccountNumber(ctx), DEFAULT_CHANGE_ACCOUNT], setting: INVENTORY_CONTROL_ACCOUNT_SETTING, ...(looksAlike.length > 0 ? { looksAlike } : {}) });
  }
  return { ok: true, value: { inventoryAccountId, changeAccountId } };
}

/**
 * The refusal of the gate (`severalStockAccounts`, §12), null when the book has one stock account: it names the accounts, says
 * why there is no run, and what a person can do instead. Create, post, opening and the reconciliation return it as it is.
 */
function refuseSeveralAccounts(ctx: WorkspaceContext, controlAccountId: string): Err | null {
  const accounts = severalStockAccounts(ctx, controlAccountId);
  if (accounts === null) return null;
  const list = accounts.map(shown).join(', ');
  const first = theOneToName(ctx, accounts, controlAccountId);
  return err('several_stock_accounts', {
    accounts,
    reason: {
      'de-CH': `Dieses Buch hat oder hatte mehrere Lagerkonten: ${list}. TILL kann nicht sicher sagen, welcher Betrag auf welchem Konto zum Lager gehört, und bucht deshalb keine Lagerbewertung. Es wurde nichts gebucht.`,
      en: `This book has or had several stock accounts: ${list}. TILL cannot tell for certain which amount on which account belongs to the stock, so it books no stock valuation. Nothing was booked.`,
    },
    wayOut: { 'de-CH': `${first?.words['de-CH'] ?? ''}${BY_HAND['de-CH']}`, en: `${first?.words.en ?? ''}${BY_HAND.en}` },
    ...(first?.settingShouldName === undefined ? {} : { settingShouldName: first.settingShouldName }),
  });
}

const BY_HAND = {
  'de-CH': `Buche die Bestandesänderung von Hand, auf einem Konto, das wirklich Ware führt, gegen ${DEFAULT_CHANGE_ACCOUNT}: den Lagerwert am Stichtag minus das, was schon als Lagerwert gebucht ist. Zähle dafür nur solche Konten und auf ihnen nur Buchungen für Ware. Ein Konto, das nur aus Versehen dabei ist, zum Beispiel die Bank, zählt nicht mit und bekommt keine Buchung. Steht dort noch eine Lagerbewertung von TILL oder Fracht aus einem Landkostenbeleg, nimm die Bewertung oder den Beleg zuerst zurück und erfasse die Fracht neu auf dem Konto mit der Ware. Das gilt, bis eine spätere Version mehrere Lagerkonten bewerten kann, geplant für Januar 2027.`,
  en: `Book the stock change by hand, on an account that really holds goods, against ${DEFAULT_CHANGE_ACCOUNT}: the stock value at the cut-off less what is already booked as stock value. Count only such accounts for this, and on them only entries for goods. An account that is here by mistake only, the bank for example, does not count and gets no entry. If a stock valuation of TILL or freight from a landed cost voucher still stands on it, take the valuation or the voucher back first and enter the freight again on the account with the goods. This holds until a later version can value several stock accounts, planned for January 2027.`,
};

/** A number with the account's name: white space in a number does not show, so two of them would read as one. */
const shown = (a: StockAccountInUse): string => (a.accountNumber === accountNumberKey(a.accountNumber) ? a.accountNumber : `«${a.accountNumber}» (${a.accountName})`);

/**
 * The shorter way out, when there is one: of two accounts, the other one alone would pass the gate, so the setting (or the
 * run at hand) only names the wrong one. The gate itself says so. Whether the goods are really there only a person knows.
 */
function theOneToName(ctx: WorkspaceContext, accounts: readonly StockAccountInUse[], controlAccountId: string): { words: { 'de-CH': string; en: string }; settingShouldName?: StockAccountInUse } | null {
  const other = accounts.length === 2 ? accounts.find((a) => a.accountId !== controlAccountId) : undefined;
  if (other === undefined || severalStockAccounts(ctx, other.accountId) !== null) return null;
  const n = shown(other);
  if (isStockAccountBySetting(ctx, other.accountId)) {
    return { words: {
      'de-CH': `Führt ${n} deine ganze Ware, bewerte ohne eigenes Konto für diesen Lauf: Die Einstellung «Konto für den Lagerbestand» nennt ${n} schon. Sonst: `,
      en: `If ${n} holds all your goods, value without an account of its own for this run: the setting "Inventory account" names ${n} already. Otherwise: `,
    } };
  }
  return { settingShouldName: other, words: {
    'de-CH': `Führt ${n} deine ganze Ware, nenne ${n} in der Einstellung «Konto für den Lagerbestand»: Dann hat dieses Buch ein Lagerkonto und bekommt seine Bewertung. Sonst: `,
    en: `If ${n} holds all your goods, name ${n} in the setting "Inventory account": then this book has one stock account and gets its valuation. Otherwise: `,
  } };
}

/** The setting names two accounts that look alike. None is picked, because a person who reads the books could not tell which. */
function refuseAlike(accounts: StockAccountInUse[]): Err {
  const list = accounts.map((a) => `«${a.accountNumber}» (${a.accountName})`).join(', ');
  return err('several_stock_accounts', {
    accounts,
    reason: {
      'de-CH': `Die Nummern dieser Konten sehen gleich aus: ${list}. TILL kann nicht sagen, welches dein Lagerkonto ist, und bucht deshalb keine Lagerbewertung. Es wurde nichts gebucht.`,
      en: `The numbers of these accounts look the same: ${list}. TILL cannot tell which one is your stock account, so it books no stock valuation. Nothing was booked.`,
    },
    wayOut: {
      'de-CH': `Ist auf einem davon nie etwas gebucht worden, archiviere es: Dann ist das andere dein Lagerkonto. Steht auf beiden etwas: ${BY_HAND['de-CH']}`,
      en: `If nothing was ever booked on one of them, archive it: then the other one is your stock account. If both hold something: ${BY_HAND.en}`,
    },
  });
}

// --- the computed valuation (via J03's public API) ----------------------------------------------

interface ComputedLine {
  itemId: string;
  itemName: string;
  locationId: string | null;
  qty: number;
  unitCostRappen: number | null;
  valueRappen: number;
  marketValueRappen: number | null;
  isMarketWriteDown: boolean;
  /** Below cost by this much. Cost = `valueRappen + writeDownRappen`: two facts, never one figure. */
  writeDownRappen: number;
  valuationBasis: string;
  reason: string | null;
}

interface Computed {
  method: ValuationMethod;
  totalValueRappen: number;
  totalWriteDownRappen: number;
  lines: ComputedLine[];
  /** The items whose value this call's `netRealisableValues` lowered: the run that posts them records the act. */
  loweredByInput: string[];
  /** What became of each value given to this call. */
  givenValues: Record<string, unknown>[];
  /** The items read at cost because nobody has answered for their old write-down. */
  openWriteDowns: Record<string, unknown>[];
}

interface PreviewRow {
  itemId: string;
  itemName: string;
  locationId: string | null;
  qtyOnHand: number;
  unitCostMinor: number | null;
  totalValueMinor: number;
  writeDownMinor: number;
  lcmApplied: boolean;
  writeDowns: { unitValueMinor: number }[];
  valuationBasis: string;
  reason: string | null;
}

/**
 * The authoritative valuation at `asOf`, read through J03's own `inventoryValuationPreview` with the
 * per-location breakdown on. Because that verb's per-location rows are guaranteed to sum to the item
 * total, `SUM(line.value) === total` holds exactly (identity 1). `netRealisableValues` flows straight
 * to J03's compulsory OR 960c clamp; omitted, the recorded write-downs decide, and an item with none is at cost. Pure quantity-zero, zero-value
 * rows are dropped (spec §2.1): a line is kept when it carries a quantity or a value.
 */
function computeValuation(
  ctx: WorkspaceContext,
  asOf: string,
  methodOverride: ValuationMethod | undefined,
  netRealisableValues: Record<string, number> | undefined,
): Computed$<Computed> {
  const preview = inventoryValuationPreview(ctx, {
    asOf,
    valueByLocation: true,
    ...(methodOverride !== undefined ? { methodOverride } : {}),
    ...(netRealisableValues !== undefined ? { netRealisableValues } : {}),
  });
  if (!preview.ok) return preview;

  const rows = preview.items as unknown as PreviewRow[];
  const lines: ComputedLine[] = [];
  for (const r of rows) {
    if (r.qtyOnHand === 0 && r.totalValueMinor === 0 && r.writeDownMinor === 0) continue;
    lines.push({
      itemId: r.itemId,
      itemName: r.itemName,
      locationId: r.locationId,
      qty: r.qtyOnHand,
      unitCostRappen: r.unitCostMinor,
      valueRappen: r.totalValueMinor,
      // The stated value when one statement lowers this place, else what the units came to.
      marketValueRappen: !r.lcmApplied ? null : r.writeDowns.length === 1 ? (r.writeDowns[0] as { unitValueMinor: number }).unitValueMinor : r.unitCostMinor,
      isMarketWriteDown: r.lcmApplied,
      writeDownRappen: r.writeDownMinor,
      valuationBasis: r.valuationBasis,
      reason: r.reason,
    });
  }

  const { givenValues, openWriteDowns: open } = preview as unknown as { givenValues: Record<string, unknown>[]; openWriteDowns: Record<string, unknown>[] };
  const loweredByInput = givenValues.filter((g) => g.lowers === true).map((g) => g.itemId as string);

  // The workspace default method, only to STAMP the run when no override was given. The figure itself
  // already resolved each item's own method inside the preview (item override beats workspace default);
  // this is a label for the run header, and a run with mixed item methods is stamped with the default.
  const method =
    methodOverride ??
    (rows.length > 0
      ? // Resolve from the first item; the preview already applied each item's own method per line.
        resolveMethodAt(ctx, (rows[0] as PreviewRow).itemId, asOf).method
      : resolveMethodAt(ctx, '', asOf).method);

  return {
    ok: true,
    value: {
      method,
      totalValueRappen: (preview as unknown as { totalValueMinor: number }).totalValueMinor,
      totalWriteDownRappen: (preview as unknown as { totalWriteDownMinor: number }).totalWriteDownMinor,
      lines,
      loweredByInput,
      givenValues,
      openWriteDowns: open,
    },
  };
}

// --- serialisation ------------------------------------------------------------------------------

/** A run with its lines and the statements to look at again. */
function fullPayload(ctx: WorkspaceContext, run: RunRow): Record<string, unknown> {
  const lines = readLines(ctx, run.id);
  return { ...runPayload(ctx, run, lines), writeDownHints: writeDownHints(ctx, run, lines) };
}

/** A run taken back: the booking is gone, what persons said stays, and the answer names it (J06 §11.11). */
function reversedPayload(ctx: WorkspaceContext, run: RunRow): Record<string, unknown> {
  const items = [...new Set(readLines(ctx, run.id).map((l) => l.item_id))];
  return { ...fullPayload(ctx, run), standingWriteDowns: items.flatMap((id) => saidAt(ctx, id, run.as_of)).map((f) => factPayload(ctx, f)) };
}

/**
 * What became of each value given to this run (J06 §11.10): recorded with the run, or why not, and which narrower
 * statements it does not reach. Worked out from the books, so a replay of the same draft hears the same.
 */
function givenToRun(ctx: WorkspaceContext, run: RunRow, given: Record<string, number> | undefined, method: ValuationMethod | undefined): Record<string, unknown>[] {
  const itemIds = Object.keys(given ?? {});
  if (itemIds.length === 0) return [];
  const read = ctx.store.db.prepare('SELECT unit_value_rappen AS v FROM inventory_writedown WHERE workspace_id = ? AND run_id = ? AND item_id = ?');
  return itemIds.map((itemId) => {
    const shown = inventoryValuationPreview(ctx, { asOf: run.as_of, itemIds: [itemId], netRealisableValues: { [itemId]: (given as Record<string, number>)[itemId] as number }, ...(method === undefined ? {} : { methodOverride: method }) });
    const about = shown.ok ? (shown as unknown as { givenValues: Record<string, unknown>[] }).givenValues[0] : { itemId, givenUnitValueRappen: given?.[itemId], reason: shown.error };
    const recorded = read.get(ctx.workspaceId, run.id, itemId) !== undefined;
    return { ...about, recorded, lowers: recorded, reason: recorded ? null : about?.reason };
  });
}

/** The last day of the financial year before the one `day` closes, or null when `day` is no balance day. */
function balanceDayBefore(ctx: WorkspaceContext, day: string): string | null {
  const row = ctx.store.db.prepare('SELECT fiscal_year_start FROM workspace WHERE id = ?').get(ctx.workspaceId) as { fiscal_year_start: string | null } | undefined;
  const start = row?.fiscal_year_start ?? '01-01';
  const next = new Date(Date.parse(`${day}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  if (next.slice(5) !== start) return null;
  return new Date(Date.parse(`${fiscalYearOf(day, start)}-${start}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
}

/**
 * What a person should look at, never a block (J06 §11.8). `review`: on a balance day, a statement last made for the
 * balance day before or earlier, because OR 960c asks for the lower value of each balance day; a value confirmed unchanged
 * from an old run is as old as that run. `goods_elsewhere`, on every
 * run: a place or lot where fewer units are left than the statement covered, while the item still lies somewhere.
 */
function writeDownHints(ctx: WorkspaceContext, run: RunRow, lines: readonly LineRow[]): Record<string, unknown>[] {
  const before = balanceDayBefore(ctx, run.as_of);
  const held = new Map<string, string>();
  for (const l of lines) if (l.qty > 0) held.set(l.item_id, l.item_name ?? l.item_id);
  const hints: Record<string, unknown>[] = [];
  for (const [itemId, itemName] of held) {
    const facts = statementsAt(ctx, itemId, run.as_of);
    for (const f of facts) {
      // One answer for the item is one sentence, also where it was recorded for each place too: said once, about the item.
      if (f.locationId !== null && f.takeoverKey !== null && facts.some((x) => x.locationId === null && x.takeoverKey === f.takeoverKey)) continue;
      const { most, left } = heldSince(ctx, f, run.as_of);
      const coveredQty = f.qty ?? most;
      const say = (kind: string): void => {
        hints.push({ kind, itemName, ...factPayload(ctx, f), writeDownId: f.id, coveredQty, leftQty: left });
      };
      if (before !== null && (f.valueFrom ?? f.since) <= before) say('review');
      if ((f.locationId !== null || f.lotId !== null) && left < coveredQty) say('goods_elsewhere');
    }
  }
  return hints;
}

/** The most units a statement's place or lot held at the end of any day since it was made, and what is there at `asOf`. */
function heldSince(ctx: WorkspaceContext, f: StandingFact, asOf: string): { most: number; left: number } {
  const days = ctx.store.db
    .prepare(
      `SELECT moved_at AS day, SUM(qty) AS n FROM stock_movement
        WHERE workspace_id = ? AND item_id = ? AND moved_at <= ? AND (? IS NULL OR location_id = ?) AND (? IS NULL OR lot_id = ?) GROUP BY moved_at ORDER BY moved_at`,
    )
    .all(ctx.workspaceId, f.itemId, asOf, f.locationId, f.locationId, f.lotId, f.lotId) as { day: string; n: number }[];
  let left = 0;
  let most = 0;
  for (const { day, n } of days) {
    // What lay there at the end of the statement's own day is the first figure that counts.
    if (day > f.since) most = Math.max(most, left);
    left += n;
  }
  return { most: Math.max(most, left), left };
}

/**
 * A run as every verb returns it. `deltaRappen` is the amount a posted run booked, and on a draft the amount a post
 * would book against the books as they stand (`runChange`, worked out on every read, never stored). A draft carries
 * `stale`: true, with no amount, once a movement changed the ledger behind it, because the post refuses it then. It says
 * nothing about the period: a post into one locked meanwhile is refused whatever the amount. `runsToReverse` lists the runs
 * the post is refused for (`later_run_booked`), newest first; `laterRunAsOf` is the latest day with a standing run after
 * the draft's own.
 */
function runPayload(ctx: WorkspaceContext, run: RunRow, lines: LineRow[] | undefined, fingerprintAt?: (asOf: string) => string): Record<string, unknown> {
  const change = runChange(ctx, run, fingerprintAt);
  const later = run.status === 'draft' ? runsInTheWay(ctx, { post: run.as_of }) : [];
  return {
    run: {
      id: run.id,
      asOf: run.as_of,
      period: run.period,
      method: normaliseMethod(run.method) ?? run.method,
      status: run.status,
      totalValueRappen: run.total_value_rappen,
      deltaRappen: change.deltaRappen,
      goodsChangeRappen: change.deltaRappen === null ? null : change.deltaRappen - change.parts.filter((p) => p.booked).reduce((n, p) => n + p.amountRappen, 0),
      changeParts: change.parts,
      ...(change.several === undefined ? {} : { severalStockAccounts: change.several }),
      ...(run.status === 'draft' ? { stale: change.stale, laterRunAsOf: later.map((r) => r.asOf).sort().at(-1) ?? null, runsToReverse: refusesOutOfOrder(ctx) ? later : [] } : {}),
      lineCount: run.line_count,
      journalEntryId: run.journal_entry_id,
      reversingJournalEntryId: run.reversing_journal_entry_id,
      priorRunId: run.prior_run_id,
      filters: run.filters_json === null ? null : JSON.parse(run.filters_json),
      notes: run.notes,
      isOpening: run.is_opening === 1,
      createdAt: run.created_at,
      createdBy: run.created_by,
      postedAt: run.posted_at,
      postedBy: run.posted_by,
      ...(run.status === 'discarded' ? { discardedAt: run.discarded_at, discardedBy: run.discarded_by, discardReason: run.discard_reason } : {}),
    },
    ...(lines !== undefined
      ? {
          lines: lines.map((l) => ({
            id: l.id,
            itemId: l.item_id,
            itemName: l.item_name,
            locationId: l.location_id,
            lotId: l.lot_id,
            serialId: l.serial_id,
            qty: l.qty,
            unitCostRappen: l.unit_cost_rappen,
            valueRappen: l.value_rappen,
            controlAccountId: l.control_account_id,
            marketValueRappen: l.market_value_rappen,
            isMarketWriteDown: l.is_market_write_down === 1,
            // NULL on a line written before the write-down had a column of its own.
            writeDownRappen: l.write_down_rappen,
            costValueRappen: l.write_down_rappen === null ? null : l.value_rappen + l.write_down_rappen,
            valuationBasis: l.valuation_basis,
            reason: l.reason,
          })),
        }
      : {}),
  };
}

function readRun(ctx: WorkspaceContext, runId: string): RunRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${RUN_COLUMNS} FROM inventory_valuation_run WHERE workspace_id = ? AND id = ?`)
    .get(ctx.workspaceId, runId) as RunRow | undefined;
}

function readRunByKey(ctx: WorkspaceContext, key: string): RunRow | undefined {
  return ctx.store.db
    .prepare(`SELECT ${RUN_COLUMNS} FROM inventory_valuation_run WHERE workspace_id = ? AND idempotency_key = ?`)
    .get(ctx.workspaceId, key) as RunRow | undefined;
}

function readLines(ctx: WorkspaceContext, runId: string): LineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT ${LINE_COLUMNS} FROM inventory_valuation_line WHERE workspace_id = ? AND run_id = ?
        ORDER BY item_name, item_id, location_id`,
    )
    .all(ctx.workspaceId, runId) as LineRow[];
}

// --- create -------------------------------------------------------------------------------------

export interface ValuationCreateInput {
  asOf?: string;
  period?: string;
  method?: string;
  netRealisableValues?: Record<string, number>;
  /** Why the stock is worth less, stored with the write-downs this run records. */
  writeDownReason?: string;
  inventoryAccountId?: string;
  changeAccountId?: string;
  notes?: string;
  /** What a person says about entries made by hand on the stock account: part of the stock value, or beside it (§12). */
  stockEntries?: StockEntryWord[];
  /** The draft the same page calculated last for this day: this calculation takes its place (D334). */
  replacesRunId?: string;
  idempotencyKey?: string;
}

/** What a second calculation does with the draft the page made before it (D172): drop it, or keep every one. */
const RECALCULATED_DRAFT_SETTING = 'inventory.recalculated_draft';

/**
 * Why the named draft may not make way for this calculation, or null. Only the person's own of the same day: never one of
 * another person or of an agent, and never one a waiting proposal names. §H-TENANT: `run` was read in this workspace.
 */
function keepsDraft(ctx: WorkspaceContext, run: RunRow | undefined, asOf: string): string | null {
  if (run === undefined) return 'not_found';
  if (run.status !== 'draft') return 'not_draft';
  if (getSetting<string>(ctx, RECALCULATED_DRAFT_SETTING) === 'keep') return 'setting';
  if (run.as_of !== asOf) return 'other_day';
  if (run.created_by === null || isGovernedSeat(ctx.store, run.created_by)) return 'agent';
  if (run.created_by !== ctx.actor) return 'other_person';
  const named = ctx.store.db
    .prepare("SELECT 1 FROM agent_action a, json_tree(a.payload_json) t WHERE a.workspace_id = ? AND a.status = 'pending' AND t.atom = ? LIMIT 1")
    .get(ctx.workspaceId, run.id);
  return named === undefined ? null : 'waiting_for_approval';
}

/** The draft this calculation takes the place of goes in the same transaction, by the act `inventoryValuationDiscard` does. */
function replaceDraft(ctx: WorkspaceContext, runId: string, asOf: string): Record<string, unknown> {
  const run = readRun(ctx, runId);
  const reason = keepsDraft(ctx, run, asOf);
  if (reason === null) dropDraft(ctx, runId, null);
  return { runId, discarded: reason === null, reason };
}

/** A repeat discards nothing: it says how the named draft stands. */
function replacedBefore(ctx: WorkspaceContext, runId: string, asOf: string): Record<string, unknown> {
  const run = readRun(ctx, runId);
  const discarded = run?.status === 'discarded';
  return { runId, discarded, reason: discarded ? null : (keepsDraft(ctx, run, asOf) ?? 'repeat') };
}

/**
 * Create a DRAFT valuation run for a cut-off (US-J06.1). Computes the full inventory valuation through
 * J03, writes the run header plus one immutable line per (item, location) with a value or a quantity,
 * and returns the draft with its proposed journal so the UI can review it before anything hits the
 * books. Writes NO journal. A filtered run is deliberately not offered: a partitioned run cannot hold
 * the OP11 identity (see spec §10.2); use `inventory_valuation_report` for a filtered view. With `replacesRunId` the draft
 * the same page made before goes with it (§10, D334).
 */
export function inventoryValuationCreate(ctx: WorkspaceContext, input: ValuationCreateInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;

  const resolvedAsOf = resolveCutOff(input);
  if (!resolvedAsOf.ok) return resolvedAsOf;
  const { asOf, period } = resolvedAsOf;

  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const replaces = input.replacesRunId;
  if (replaces !== undefined && (typeof replaces !== 'string' || replaces.length === 0)) return err('invalid_input', { field: 'replacesRunId' });
  let methodOverride: ValuationMethod | undefined;
  if (input.method !== undefined) {
    const m = normaliseMethod(input.method);
    if (m === undefined) return err('unknown_method', { method: input.method, allowed: [...VALUATION_METHODS] });
    methodOverride = m;
  }

  const withGiven = (run: RunRow, replaced = replacedBefore): Record<string, unknown> => ({
    ...fullPayload(ctx, run),
    ...(replaces === undefined ? {} : { replaced: replaced(ctx, replaces, asOf) }),
    givenValues: givenToRun(ctx, run, isValueMap(input.netRealisableValues) ? input.netRealisableValues : undefined, methodOverride),
  });

  // §H-IDEMPOTENT: a replay returns the cached run and its lines and values nothing again (`deltaRappen` is read live).
  const replay = readRunByKey(ctx, input.idempotencyKey);
  if (replay !== undefined) return ok(withGiven(replay));

  const words = readWords(input.stockEntries);
  if (words === null) return err('invalid_input', { field: 'stockEntries' });
  const idempotencyKey = input.idempotencyKey;
  // A value for an item that does not exist, or no whole Rappen from 0 up, is refused: left alone, the run would book
  // the full cost (or nothing) while the caller believes the write-down is in it.
  const given = input.netRealisableValues;
  if (given !== undefined && !isValueMap(given)) return err('invalid_input', { field: 'netRealisableValues' });
  for (const [itemId, value] of Object.entries(given ?? {})) {
    if (!Number.isSafeInteger(value) || value < 0) return err('invalid_input', { field: 'netRealisableValues', itemId });
    const known = ctx.store.db.prepare('SELECT 1 FROM item WHERE workspace_id = ? AND id = ?').get(ctx.workspaceId, itemId);
    if (known === undefined) return err('not_found', { itemId });
  }

  const writeDownReason = typeof input.writeDownReason === 'string' && input.writeDownReason.trim().length > 0 ? input.writeDownReason.trim() : null;
  const notes = typeof input.notes === 'string' && input.notes.trim().length > 0 ? input.notes.trim() : null;

  try {
    // The value and the fingerprint its stale check rests on are read under the write lock the draft is written with
    // (`SqliteStore.tx` begins IMMEDIATE), so both describe one state: a movement or a write-down of another process on
    // the file (D12) is in both, or in neither and makes the draft stale.
    return ctx.store.tx((): Result => {
      const raced = readRunByKey(ctx, idempotencyKey);
      if (raced !== undefined) return ok(withGiven(raced));

      const accounts = resolveControlAccounts(ctx, input);
      if (!accounts.ok) return accounts;
      const several = refuseSeveralAccounts(ctx, accounts.value.inventoryAccountId);
      if (several !== null) return several;

      // §H-PERIOD, before any write, so a locked cut-off leaves nothing behind (post re-checks too).
      const periodOpen = ctx.periods.assertOpen(asOf);
      if (!periodOpen.ok) return periodOpen;

      // An old book is asked before the draft is reviewed, not after (J06 §11.12).
      const open = askOldWriteDowns(ctx, asOf);
      if (open !== null) return open;

      const computed = computeValuation(ctx, asOf, methodOverride, given);
      if (!computed.ok) return computed;
      if (computed.value.loweredByInput.length > 0 && writeDownReason === null && getSetting<string>(ctx, WRITEDOWN_REASON_SETTING) === 'on') {
        return err('reason_required', { field: 'writeDownReason', setting: WRITEDOWN_REASON_SETTING });
      }
      const scope: RunScope = { asOf, controlAccountId: accounts.value.inventoryAccountId, words, noStock: computed.value.lines.length === 0 };
      const unsaid = askStockEntries(ctx, computed.value.totalValueRappen, scope);
      if (unsaid !== null) return unsaid;

      const run = writeDraftRun(ctx, {
        asOf,
        words,
        period,
        method: computed.value.method,
        totalValueRappen: computed.value.totalValueRappen,
        lines: computed.value.lines,
        controlAccountId: accounts.value.inventoryAccountId,
        fingerprint: ledgerFingerprint(ctx, asOf),
        notes,
        isOpening: false,
        idempotencyKey,
      });
      // The values given to this run are recorded as statements. They count from the moment the run is posted, so a later
      // run that does not repeat a value books nothing back up.
      for (const itemId of new Set(computed.value.loweredByInput)) {
        insertWriteDown(ctx, {
          itemId, locationId: null, lotId: null, kind: 'set', asOf, qty: null, unitValueRappen: (given as Record<string, number>)[itemId] as number,
          reason: writeDownReason, runId: run.id, carriedFromRunId: null, idempotencyKey: null,
        });
      }
      return ok(withGiven(run, replaceDraft));
    });
  } catch (e) {
    const winner = readRunByKey(ctx, input.idempotencyKey);
    if (winner !== undefined) return ok(withGiven(winner));
    throw e;
  }
}

const isValueMap = (v: unknown): v is Record<string, number> => v !== null && typeof v === 'object' && !Array.isArray(v);

function resolveCutOff(input: { asOf?: string; period?: string }): Result<{ asOf: string; period: string | null }> {
  if (typeof input.period === 'string' && input.period.length > 0) {
    if (!PERIOD_RE.test(input.period)) return err('invalid_input', { field: 'period' });
    return ok({ asOf: periodEnd(input.period), period: input.period });
  }
  if (typeof input.asOf === 'string' && input.asOf.length > 0) {
    const asOf = input.asOf.slice(0, 10);
    if (!DATE_RE.test(asOf)) return err('invalid_input', { field: 'asOf' });
    // A cut-off that lands on a month end carries the period label, so period-close can find it.
    const end = periodEnd(periodOf(asOf));
    return ok({ asOf, period: asOf === end ? periodOf(asOf) : null });
  }
  return err('invalid_input', { field: 'asOf' });
}

/** The words given with a run, or null when they cannot be read. One word per entry: said twice is not said clearly. */
function readWords(raw: unknown): StockEntryWord[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) return null;
  const words: StockEntryWord[] = [];
  for (const w of raw as { entryId?: unknown; counts?: unknown }[]) {
    if (w === null || typeof w !== 'object' || typeof w.entryId !== 'string' || w.entryId.length === 0 || typeof w.counts !== 'boolean') return null;
    if (words.some((x) => x.entryId === w.entryId)) return null;
    words.push({ entryId: w.entryId, counts: w.counts });
  }
  return words;
}

/**
 * The one stated step (§12): an entry made by hand on a stock account that nobody said a word about may be stock value (an
 * opening balance entered late, a balance moved over, an old fault already put right) or something else. Asked before the
 * draft, so nothing is booked twice or unseen; the answer comes with the call (`stockEntries`) and is recorded when the run
 * is posted. Null: nothing to ask.
 */
function askStockEntries(ctx: WorkspaceContext, valueRappen: number, scope: RunScope): Result | null {
  for (const w of scope.words) {
    const problem = wordProblem(ctx, w.entryId, scope.controlAccountId);
    if (problem !== null) return err(problem, { entryId: w.entryId, field: 'stockEntries' });
  }
  // Nothing is booked then, so nothing would keep the word: the first run with goods takes over what stands there. At the post too,
  // where a run taken back meanwhile can have set the book back to its beginning.
  if (scope.words.length > 0 && firstRunWithoutStock(ctx, scope)) return err('invalid_input', { field: 'stockEntries', reason: 'nothing_in_stock' });
  let open = openStockEntries(ctx, stockChange(ctx, valueRappen, scope), scope);
  if (open.length === 0) return null;
  const when = (counts: boolean): RunScope => ({ ...scope, words: [...scope.words, ...open.map((e) => ({ entryId: e.entryId, counts }))] });
  // An answer can put an old fault in the run's way, and with it the entries of later days: they are asked in the same go.
  for (const counts of [true, false]) open = [...open, ...openStockEntries(ctx, stockChange(ctx, valueRappen, when(counts)), when(counts))];
  const deltaWhen = (counts: boolean): number => stockChange(ctx, valueRappen, when(counts)).delta;
  const about = ctx.store.db.prepare(
    `SELECT e.description, n.display AS number, a.number AS accountNumber FROM journal_entry e
       LEFT JOIN journal_entry_number n ON n.entry_id = e.id AND n.workspace_id = e.workspace_id
       JOIN account a ON a.id = ? AND a.workspace_id = e.workspace_id WHERE e.workspace_id = ? AND e.id = ?`,
  );
  const textFor = entryTextFor(ctx); // an agent does not read who paid
  return err('stock_entries_open', {
    asOf: scope.asOf,
    entries: open.map((e) => {
      const row = about.get(e.accountId, ctx.workspaceId, e.entryId) as { description: string | null; number: string | null; accountNumber: string };
      return { ...e, ...row, description: textFor(e.entryId, row.description) };
    }),
    deltaIfCountedRappen: deltaWhen(true),
    deltaIfBesideRappen: deltaWhen(false),
    field: 'stockEntries',
  });
}

/** The number of the next act on a run, a post or a reversal: two that booked nothing are told apart by it. In a transaction only. */
function nextRunAct(ctx: WorkspaceContext): number {
  return (ctx.store.db.prepare('SELECT MAX(COALESCE(MAX(posted_seq), 0), COALESCE(MAX(reversed_seq), 0)) + 1 AS n FROM inventory_valuation_run WHERE workspace_id = ?').get(ctx.workspaceId) as { n: number }).n;
}

/** Seal a run as posted, with what its change was made of and its place in the order of writing. `words` is read before the entry is booked. In a transaction only. */
function markPosted(ctx: WorkspaceContext, run: RunRow, plan: JournalPlan, words: ReturnType<typeof wordsToRecord>, journalEntryId: string | null): RunRow {
  const now = ctx.clock.now();
  const { next } = ctx.store.db.prepare('SELECT COALESCE(MAX(seq), 0) AS next FROM inventory_stock_entry WHERE workspace_id = ?').get(ctx.workspaceId) as { next: number };
  const insert = ctx.store.db.prepare(
    'INSERT INTO inventory_stock_entry (id, workspace_id, seq, account_id, entry_id, counts, taken_over, run_id, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  words.forEach((w, i) =>
    insert.run(ctx.ids.next('invse'), ctx.workspaceId, next + i + 1, w.accountId, w.entryId, w.counts ? 1 : 0, w.takenOver ? 1 : 0, run.id, now, ctx.actor));
  ctx.store.db
    .prepare(
      `UPDATE inventory_valuation_run
          SET status = 'posted', delta_rappen = ?, journal_entry_id = ?, posted_at = ?, posted_by = ?, change_parts_json = ?, control_account_id = ?, posted_seq = ?,
              after_entry_id = (SELECT id FROM journal_entry WHERE workspace_id = ? AND status = 'posted' ORDER BY rowid DESC LIMIT 1)
        WHERE workspace_id = ? AND id = ?`,
    )
    .run(plan.change.delta, journalEntryId, now, ctx.actor, JSON.stringify(plan.change.parts), run.control_account_id, nextRunAct(ctx), ctx.workspaceId, ctx.workspaceId, run.id);
  return readRun(ctx, run.id) as RunRow;
}

const CHF = (rappen: number): string => `${rappen < 0 ? '-' : '+'}${Math.trunc(Math.abs(rappen) / 100)}.${String(Math.abs(rappen) % 100).padStart(2, '0')}`;

/** The text of a run's entry: what is booked beside the goods is named, with its reason, so the journal explains itself. */
function entryText(base: string, plan: JournalPlan): string {
  const booked = plan.change.parts.filter((p) => p.booked);
  const shown = booked.slice(0, 5).map((p) => `${CHF(p.amountRappen)}: ${p.text['de-CH']}`);
  if (booked.length > 5) shown.push(`${CHF(booked.slice(5).reduce((n, p) => n + p.amountRappen, 0))}: ${booked.length - 5} weitere`);
  return shown.length === 0 ? base : `${base}, davon ${shown.join('; ')}`;
}

interface DraftDraft {
  asOf: string;
  words: readonly StockEntryWord[];
  period: string | null;
  method: ValuationMethod;
  totalValueRappen: number;
  lines: ComputedLine[];
  controlAccountId: string;
  fingerprint: string;
  notes: string | null;
  isOpening: boolean;
  idempotencyKey: string;
  priorRunId?: string | null;
}

/** Write the draft run header and its immutable lines. Called inside a transaction only. */
function writeDraftRun(ctx: WorkspaceContext, d: DraftDraft): RunRow {
  const runId = ctx.ids.next('invval');
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `INSERT INTO inventory_valuation_run
         (id, workspace_id, as_of, period, method, status, total_value_rappen, delta_rappen, line_count,
          journal_entry_id, reversing_journal_entry_id, prior_run_id, filters_json, ledger_fingerprint,
          notes, is_opening, idempotency_key, created_at, created_by, control_account_id, stock_entries_json)
       VALUES (?, ?, ?, ?, ?, 'draft', ?, 0, ?, NULL, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      runId,
      ctx.workspaceId,
      d.asOf,
      d.period,
      d.method,
      d.totalValueRappen,
      d.lines.length,
      d.priorRunId ?? null,
      d.fingerprint,
      d.notes,
      d.isOpening ? 1 : 0,
      d.idempotencyKey,
      now,
      ctx.actor,
      d.controlAccountId,
      d.words.length === 0 ? null : JSON.stringify(d.words),
    );
  const insertLine = ctx.store.db.prepare(
    `INSERT INTO inventory_valuation_line
       (id, run_id, workspace_id, item_id, item_name, location_id, lot_id, serial_id, qty,
        unit_cost_rappen, value_rappen, control_account_id, market_value_rappen, is_market_write_down,
        write_down_rappen, valuation_basis, reason)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const line of d.lines) {
    insertLine.run(
      ctx.ids.next('invvl'),
      runId,
      ctx.workspaceId,
      line.itemId,
      line.itemName,
      line.locationId,
      line.qty,
      line.unitCostRappen,
      line.valueRappen,
      d.controlAccountId,
      line.marketValueRappen,
      line.isMarketWriteDown ? 1 : 0,
      line.writeDownRappen,
      line.valuationBasis,
      line.reason,
    );
  }
  return readRun(ctx, runId) as RunRow;
}

// --- the journal builder ------------------------------------------------------------------------

interface JournalPlan {
  lines: { account: string; debit?: number; credit?: number }[];
  change: AccountChange;
}

/**
 * Runs are posted in the order of their days and reversed newest first (§12.1, D332): what a run books or records reaches later
 * days too, and a run standing there would be wrong until somebody runs that day again. The setting says what happens: `refuse`
 * (default) stops the act, whatever its amount, and names the runs to reverse first; `name` lets it through, and the later days
 * can show as drift.
 */
export const EARLIER_DAY_RUN_SETTING = 'inventory.earlier_day_run';
const refusesOutOfOrder = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, EARLIER_DAY_RUN_SETTING) !== 'name';
function laterRunBooked(ctx: WorkspaceContext, asOf: string, runs: RunInTheWay[]): Result | null {
  const first = runs[0];
  if (first === undefined || !refusesOutOfOrder(ctx)) return null;
  return err('later_run_booked', { asOf, laterRunId: first.runId, laterAsOf: first.asOf, runsToReverse: runs, hint: 'inventory_valuation_reverse' });
}

/**
 * Take the change of the stock account (`stockChange`, the one arithmetic, shared with every reader that names the change
 * before it is booked) and build the balanced Dr/Cr it needs: debit the inventory account to raise, credit it to lower,
 * against the change account. A change of zero leaves the plan empty and no journal is posted.
 */
function buildJournalPlan(ctx: WorkspaceContext, lines: LineRow[], scope: RunScope, changeAccountId: string): JournalPlan {
  const change = stockChange(ctx, valueOf(lines), scope);
  const amount = Math.abs(change.delta);
  const [debit, credit] = change.delta > 0 ? [change.accountId, changeAccountId] : [changeAccountId, change.accountId];
  // The inventory line first, whichever side it is on.
  const booked = change.delta > 0 ? [{ account: debit, debit: amount }, { account: credit, credit: amount }] : [{ account: credit, credit: amount }, { account: debit, debit: amount }];
  return { lines: amount === 0 ? [] : booked, change };
}

const valueOf = (lines: readonly LineRow[]): number => lines.reduce((n, l) => n + l.value_rappen, 0);

/** Carries a structured A02 rejection out of a transaction so it rolls back and returns cleanly. */
class PostFailure {
  constructor(public readonly result: Result) {}
}

// --- post ---------------------------------------------------------------------------------------

export interface ValuationPostInput {
  runId?: string;
  changeAccountId?: string;
  idempotencyKey?: string;
}

/**
 * Post a reviewed draft (US-J06.2). In ONE transaction: re-check the period is open and the draft is
 * not stale, compute the change of the stock account against what TILL's own entries left there (`stockAccount.ts`, §12:
 * the first run on an account takes over what stands on it), post ONE balanced A02 entry
 * (`source='inventory_valuation'`) for it, and flip the run to `posted`. After this the OP11 identity
 * holds for the cut-off. Idempotent: a replay of a posted run returns it and posts nothing; the A02
 * post carries a derived key so a replay mints ONE journal.
 */
export function inventoryValuationPost(ctx: WorkspaceContext, input: ValuationPostInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.runId !== 'string' || input.runId.length === 0) return err('invalid_input', { field: 'runId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }

  const runId = input.runId;
  const named = readRun(ctx, runId);
  if (named === undefined) return err('not_found', { runId });
  // A posted run is final but for its reversal, so a replay is answered without the write lock.
  if (named.status === 'posted') return ok(fullPayload(ctx, named));

  try {
    // Everything the post decides on is read under the write lock (`SqliteStore.tx` begins IMMEDIATE), so no other
    // process on the file (D12) can book, move stock or lock the period between the decision and the entry.
    return ctx.store.tx(() => {
      const run = readRun(ctx, runId);
      if (run === undefined) return err('not_found', { runId });
      if (run.status === 'posted') return ok(fullPayload(ctx, run));
      if (run.status === 'reversed') return err('run_reversed', { runId: run.id });
      if (run.status === 'discarded') return err('run_discarded', { runId: run.id, discardedAt: run.discarded_at });

      // §H-PERIOD before any write; the A02 post re-checks the same lock.
      const periodOpen = ctx.periods.assertOpen(run.as_of);
      if (!periodOpen.ok) return periodOpen;

      // Stale-draft guard: if the ledger changed since the draft was calculated, the reviewed figure no
      // longer describes the books, so it is refused rather than posted (US-J06.7).
      if (isStaleDraft(ctx, run)) return err('stale_draft', { runId: run.id });
      const accounts = resolveControlAccounts(ctx, input);
      if (!accounts.ok) return accounts;
      const lines = readLines(ctx, run.id);
      const scope = scopeOfRun(ctx, run);
      if (scope === null) return err('needs_inventory_accounts', { accounts: [stockAccountNumber(ctx), DEFAULT_CHANGE_ACCOUNT], setting: INVENTORY_CONTROL_ACCOUNT_SETTING });
      const scoped: RunRow = { ...run, control_account_id: scope.controlAccountId };
      const several = refuseSeveralAccounts(ctx, scope.controlAccountId);
      if (several !== null) return several;
      const blocked = laterRunBooked(ctx, run.as_of, runsInTheWay(ctx, { post: run.as_of }));
      if (blocked !== null) return blocked;
      // Asked at the draft; again here, because an older version may have booked this day in between.
      const open = askOldWriteDowns(ctx, run.as_of);
      if (open !== null) return open;
      // Asked at the draft; again here, because an entry may have been made while the draft waited.
      const unsaid = askStockEntries(ctx, valueOf(lines), scope);
      if (unsaid !== null) return unsaid;
      const plan = buildJournalPlan(ctx, lines, scope, accounts.value.changeAccountId);
      const recorded = wordsToRecord(ctx, scope);

      let journalEntryId: string | null = null;
      if (plan.lines.length > 0) {
        const posted = postEventInternalChecked(ctx, 'inventory valuation posted', {
          date: run.as_of,
          source: RUN_SOURCE,
          description: entryText('Bestandesbewertung (Inventar -> Hauptbuch)', plan),
          lines: plan.lines,
          idempotencyKey: `${input.idempotencyKey}-post`,
        }, 'inventory_valuation_post_internal');
        if (!posted.ok) throw new PostFailure(posted);
        journalEntryId = posted.entryId;
      }
      const out = markPosted(ctx, scoped, plan, recorded, journalEntryId);
      // The run object carries journalEntryId and deltaRappen; no top-level duplicates, so the
      // idempotent replay (which returns runPayload alone) is byte-identical to this first post.
      return ok(fullPayload(ctx, out));
    });
  } catch (e) {
    if (e instanceof PostFailure) return e.result;
    throw e;
  }
}

// --- reverse ------------------------------------------------------------------------------------

export interface ValuationReverseInput {
  runId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/**
 * Reverse a posted run (US-J06 reverse path). Posts the exact A02 mirror of the run's journal via `reverseEntry`, which
 * moves the GL back by the change. Both entries are TILL's own, so together they leave nothing and the next run books the
 * whole difference again, whichever run was taken back (§12). What the first run took over, and what a person said about
 * an entry, stays recorded. The original run row is not deleted and the original journal is never mutated; the run is
 * marked `reversed` with the reversing journal recorded. While a run posted after it stands for the same or a later day, the
 * call is refused and names it (`later_run_booked`, §12.1). A run that posted no journal (zero delta) is marked reversed with
 * nothing to reverse.
 */
export function inventoryValuationReverse(ctx: WorkspaceContext, input: ValuationReverseInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.runId !== 'string' || input.runId.length === 0) return err('invalid_input', { field: 'runId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  // D204: the reverse needs no reason; the reversing entry and the audit row keep who and when.
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  const run = readRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  if (run.status === 'draft' || run.status === 'discarded') return err('run_not_posted', { runId: run.id, status: run.status });
  if (run.status === 'reversed') return ok(reversedPayload(ctx, run));

  // §H-PERIOD: the reversing entry lands at the run's cut-off, so the same lock must be open.
  const periodOpen = ctx.periods.assertOpen(run.as_of);
  if (!periodOpen.ok) return periodOpen;

  try {
    return ctx.store.tx(() => {
      const fresh = readRun(ctx, run.id) as RunRow;
      if (fresh.status === 'reversed') return ok(reversedPayload(ctx, fresh));
      const stillOpen = ctx.periods.assertOpen(fresh.as_of);
      if (!stillOpen.ok) return stillOpen;
      const blocked = laterRunBooked(ctx, fresh.as_of, runsInTheWay(ctx, { reverse: fresh.id }));
      if (blocked !== null) return blocked;

      let reversingId: string | null = null;
      if (fresh.journal_entry_id !== null) {
        const reversed = reverseOwnedEntry(ctx, {
          entryId: fresh.journal_entry_id,
          // Dated at the run's cut-off, not today: the delta of every later run is measured against
          // the entries UP TO a cut-off, so a future-dated reversal would leave the GL at that
          // cut-off unchanged and make a re-run see no gap to post. Same date nets the balance to its
          // prior baseline exactly where the identity is checked (the period is open, asserted above).
          date: fresh.as_of,
          idempotencyKey: `${input.idempotencyKey}-rev`,
          description: 'Bestandesbewertung Storno',
        }, INVENTORY_VALUATION_REVERSAL_OWNER);
        if (!reversed.ok) throw new PostFailure(reversed);
        reversingId = reversed.reversalId;
      }
      ctx.store.db
        .prepare(
          `UPDATE inventory_valuation_run SET status = 'reversed', reversing_journal_entry_id = ?, notes = ?, reversed_seq = ?,
                  reversed_after_entry_id = (SELECT id FROM journal_entry WHERE workspace_id = ? AND status = 'posted' ORDER BY rowid DESC LIMIT 1)
            WHERE workspace_id = ? AND id = ?`,
        )
        .run(reversingId, reason, nextRunAct(ctx), ctx.workspaceId, ctx.workspaceId, run.id);
      const out = readRun(ctx, run.id) as RunRow;
      return ok(reversedPayload(ctx, out));
    });
  } catch (e) {
    if (e instanceof PostFailure) return e.result;
    throw e;
  }
}

// --- discard ------------------------------------------------------------------------------------

export interface ValuationDiscardInput {
  runId?: string;
  reason?: string;
  idempotencyKey?: string;
}

/** Mark a draft as dropped and write its audit line. The caller holds the write lock and has read that it is a draft. */
function dropDraft(ctx: WorkspaceContext, runId: string, reason: string | null): void {
  const now = ctx.clock.now();
  ctx.store.db
    .prepare(
      `UPDATE inventory_valuation_run SET status = 'discarded', discarded_at = ?, discarded_by = ?, discard_reason = ?
        WHERE workspace_id = ? AND id = ? AND status = 'draft'`,
    )
    .run(now, ctx.actor, reason, ctx.workspaceId, runId);
  ctx.audit.record({ entityKind: 'inventory_valuation_run', entityId: runId, action: 'discard', actor: ctx.actor, at: now });
}

/**
 * Drop a DRAFT run (D334). Nothing was booked, so nothing is reversed: the run and its lines stay, marked with who, when
 * and the optional reason, and can never be posted again. Same right as creating one. A repeat answers the run as it is.
 */
export function inventoryValuationDiscard(ctx: WorkspaceContext, input: ValuationDiscardInput): Result {
  const capable = ctx.capabilities.assert('inventory.setup');
  if (!capable.ok) return capable;
  const runId = input.runId;
  if (typeof runId !== 'string' || runId.length === 0) return err('invalid_input', { field: 'runId' });
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const reason = typeof input.reason === 'string' && input.reason.trim().length > 0 ? input.reason.trim() : null;

  // Judged under the write lock, so a post in another process cannot slip in between.
  return ctx.store.tx(() => {
    const run = readRun(ctx, runId);
    if (run === undefined) return err('not_found', { runId });
    if (run.status !== 'draft' && run.status !== 'discarded') return err('run_not_draft', { runId: run.id, status: run.status });
    if (run.status === 'draft') dropDraft(ctx, run.id, reason);
    return ok(runPayload(ctx, readRun(ctx, run.id) as RunRow, readLines(ctx, run.id)));
  });
}

// --- opening ------------------------------------------------------------------------------------

export interface ValuationOpeningInput {
  asOf?: string;
  lines?: { itemId: string; locationId?: string; qty: number; valueRappen: number }[];
  inventoryAccountId?: string;
  changeAccountId?: string;
  notes?: string;
  stockEntries?: StockEntryWord[];
  idempotencyKey?: string;
}

/**
 * Record an OPENING valuation for a migration or a new workspace (US-J06.6). The caller states the
 * known item values directly (rather than deriving them from a movement ledger that does not yet
 * exist), and the verb posts the opening delta against the current GL exactly as an ordinary run does,
 * so the OP11 identity holds from day one. A `posted` run is written in one step (no draft review):
 * an opening baseline is the operator's stated figure, not a computed one to review.
 */
export function inventoryValuationOpening(ctx: WorkspaceContext, input: ValuationOpeningInput): Result {
  const capable = ctx.capabilities.assert('post');
  if (!capable.ok) return capable;
  if (typeof input.asOf !== 'string' || !DATE_RE.test(input.asOf.slice(0, 10))) return err('invalid_input', { field: 'asOf' });
  const asOf = input.asOf.slice(0, 10);
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  if (!Array.isArray(input.lines) || input.lines.length === 0) return err('invalid_input', { field: 'lines' });

  const replay = readRunByKey(ctx, input.idempotencyKey);
  if (replay !== undefined) return ok(fullPayload(ctx, replay));

  const accounts = resolveControlAccounts(ctx, input);
  if (!accounts.ok) return accounts;
  const inventoryAccountId = accounts.value.inventoryAccountId;
  const changeAccountId = accounts.value.changeAccountId;

  const periodOpen = ctx.periods.assertOpen(asOf);
  if (!periodOpen.ok) return periodOpen;

  const computed: ComputedLine[] = [];
  let total = 0;
  for (const raw of input.lines) {
    if (typeof raw.itemId !== 'string' || raw.itemId.length === 0) return err('invalid_input', { field: 'lines.itemId' });
    const item = ctx.store.db
      .prepare('SELECT id, name FROM item WHERE workspace_id = ? AND id = ?')
      .get(ctx.workspaceId, raw.itemId) as { id: string; name: string } | undefined;
    if (item === undefined) return err('not_found', { itemId: raw.itemId });
    if (!Number.isInteger(raw.qty)) return err('invalid_input', { field: 'lines.qty' });
    if (!Number.isInteger(raw.valueRappen) || raw.valueRappen < 0) return err('invalid_input', { field: 'lines.valueRappen' });
    let locationId: string | null = null;
    if (typeof raw.locationId === 'string' && raw.locationId.length > 0) {
      const loc = ctx.store.db
        .prepare('SELECT id FROM stock_location WHERE workspace_id = ? AND id = ?')
        .get(ctx.workspaceId, raw.locationId) as { id: string } | undefined;
      if (loc === undefined) return err('not_found', { locationId: raw.locationId });
      locationId = raw.locationId;
    }
    total += raw.valueRappen;
    computed.push({
      itemId: item.id,
      itemName: item.name,
      locationId,
      qty: raw.qty,
      unitCostRappen: raw.qty !== 0 ? Math.trunc(raw.valueRappen / raw.qty) : null,
      valueRappen: raw.valueRappen,
      marketValueRappen: null,
      isMarketWriteDown: false,
      writeDownRappen: 0,
      valuationBasis: 'direct',
      reason: null,
    });
  }

  const notes = typeof input.notes === 'string' && input.notes.trim().length > 0 ? input.notes.trim() : null;
  const words = readWords(input.stockEntries);
  if (words === null) return err('invalid_input', { field: 'stockEntries' });

  try {
    return ctx.store.tx(() => {
      const raced = readRunByKey(ctx, input.idempotencyKey as string);
      if (raced !== undefined) return ok(fullPayload(ctx, raced));
      // One step, so nobody has seen a draft: what earlier runs left wrong is named here and booked by the next run (§12).
      const scope: RunScope = { asOf, controlAccountId: inventoryAccountId, words, namesOnly: true };
      const several = refuseSeveralAccounts(ctx, inventoryAccountId);
      if (several !== null) return several;
      const blocked = laterRunBooked(ctx, asOf, runsInTheWay(ctx, { post: asOf }));
      if (blocked !== null) return blocked;
      // The caller states the values here, so an item nobody answered for would be booked at cost past the question.
      const open = askOldWriteDowns(ctx, asOf);
      if (open !== null) return open;
      const unsaid = askStockEntries(ctx, total, scope);
      if (unsaid !== null) return unsaid;

      const run = writeDraftRun(ctx, {
        asOf,
        words,
        period: asOf === periodEnd(periodOf(asOf)) ? periodOf(asOf) : null,
        method: resolveMethodAt(ctx, computed[0]?.itemId ?? '', asOf).method,
        totalValueRappen: total,
        lines: computed,
        controlAccountId: inventoryAccountId,
        fingerprint: ledgerFingerprint(ctx, asOf),
        notes,
        isOpening: true,
        idempotencyKey: input.idempotencyKey as string,
      });

      const runLines = readLines(ctx, run.id);
      const plan = buildJournalPlan(ctx, runLines, scope, changeAccountId);
      const recorded = wordsToRecord(ctx, scope);
      let journalEntryId: string | null = null;
      if (plan.lines.length > 0) {
        const posted = postEventInternalChecked(ctx, 'inventory valuation opening posted', {
          date: asOf,
          source: RUN_SOURCE,
          description: entryText('Eröffnungsbewertung Inventar', plan),
          lines: plan.lines,
          idempotencyKey: `${input.idempotencyKey}-post`,
        }, 'inventory_valuation_opening_internal');
        if (!posted.ok) throw new PostFailure(posted);
        journalEntryId = posted.entryId;
      }
      const out = markPosted(ctx, run, plan, recorded, journalEntryId);
      return ok(fullPayload(ctx, out));
    });
  } catch (e) {
    if (e instanceof PostFailure) return e.result;
    const winner = readRunByKey(ctx, input.idempotencyKey);
    if (winner !== undefined) return ok(fullPayload(ctx, winner));
    throw e;
  }
}

// --- reads: get / list --------------------------------------------------------------------------

export function inventoryValuationGet(ctx: WorkspaceContext, input: { runId?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (typeof input.runId !== 'string' || input.runId.length === 0) return err('invalid_input', { field: 'runId' });
  const run = readRun(ctx, input.runId);
  if (run === undefined) return err('not_found', { runId: input.runId });
  return ok(fullPayload(ctx, run));
}

export interface ValuationListInput {
  status?: string[];
  from?: string;
  to?: string;
  limit?: number;
}

export function inventoryValuationList(ctx: WorkspaceContext, input: ValuationListInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  const clauses = ['workspace_id = ?'];
  const params: unknown[] = [ctx.workspaceId];
  if (Array.isArray(input.status) && input.status.length > 0) {
    const valid = input.status.filter((s) => (VALUATION_RUN_STATUSES as readonly string[]).includes(s));
    if (valid.length === 0) return err('invalid_input', { field: 'status' });
    clauses.push(`status IN (${valid.map(() => '?').join(', ')})`);
    params.push(...valid);
  }
  if (typeof input.from === 'string' && input.from.length > 0) {
    if (!DATE_RE.test(input.from)) return err('invalid_input', { field: 'from' });
    clauses.push('as_of >= ?');
    params.push(input.from);
  }
  if (typeof input.to === 'string' && input.to.length > 0) {
    if (!DATE_RE.test(input.to)) return err('invalid_input', { field: 'to' });
    clauses.push('as_of <= ?');
    params.push(input.to);
  }
  const limit = Number.isInteger(input.limit) && (input.limit as number) > 0 ? Math.min(input.limit as number, 500) : 100;

  const rows = ctx.store.db
    .prepare(
      `SELECT ${RUN_COLUMNS} FROM inventory_valuation_run WHERE ${clauses.join(' AND ')}
        ORDER BY as_of DESC, created_at DESC LIMIT ?`,
    )
    .all(...params, limit) as RunRow[];

  const fingerprintAt = fingerprintsOnce(ctx);
  return ok({
    items: rows.map((r) => (runPayload(ctx, r, undefined, fingerprintAt) as { run: unknown }).run),
    total: rows.length,
  });
}

// --- reads: valuation report --------------------------------------------------------------------

export interface ValuationReportInput {
  asOf?: string;
  period?: string;
  runId?: string;
  method?: string;
  groupBy?: string[];
  accountIds?: string[];
  netRealisableValues?: Record<string, number>;
}

/**
 * The authoritative detailed valuation report (US-J06.3, US-J06.5). With `runId` it returns the FROZEN
 * lines of that run (what was posted). Without, it computes the LIVE valuation at the cut-off through
 * J03, groups by control account, and reports each account's total: this is the single source of truth
 * for "what is inventory worth at this cut-off". Optional `accountIds` narrows the account grouping.
 */
export function inventoryValuationReport(ctx: WorkspaceContext, input: ValuationReportInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  if (typeof input.runId === 'string' && input.runId.length > 0) {
    const run = readRun(ctx, input.runId);
    if (run === undefined) return err('not_found', { runId: input.runId });
    const lines = readLines(ctx, run.id);
    return ok({
      source: 'run',
      asOf: run.as_of,
      method: normaliseMethod(run.method) ?? run.method,
      totalValueRappen: run.total_value_rappen,
      byAccount: groupLinesByAccount(lines),
      lines: (runPayload(ctx, run, lines) as { lines: unknown }).lines,
    });
  }

  const resolved = resolveCutOff(input);
  if (!resolved.ok) return resolved;
  let methodOverride: ValuationMethod | undefined;
  if (input.method !== undefined) {
    const m = normaliseMethod(input.method);
    if (m === undefined) return err('unknown_method', { method: input.method, allowed: [...VALUATION_METHODS] });
    methodOverride = m;
  }
  const computed = computeValuation(ctx, resolved.asOf, methodOverride, input.netRealisableValues);
  if (!computed.ok) return computed;

  const accounts = resolveControlAccounts(ctx, {});
  if (!accounts.ok) return accounts;
  const controlAccountId = accounts.value.inventoryAccountId;

  const wanted = Array.isArray(input.accountIds) && input.accountIds.length > 0 ? new Set(input.accountIds) : null;
  const lines = computed.value.lines
    .map((l) => ({ ...l, controlAccountId }))
    .filter((l) => wanted === null || wanted.has(l.controlAccountId));
  const total = lines.reduce((s, l) => s + l.valueRappen, 0);

  return ok({
    source: 'live',
    asOf: resolved.asOf,
    method: computed.value.method,
    totalValueRappen: total,
    totalWriteDownRappen: computed.value.totalWriteDownRappen,
    byAccount: groupComputedByAccount(lines),
    lines,
    givenValues: computed.value.givenValues,
    openWriteDowns: computed.value.openWriteDowns,
  });
}

function groupLinesByAccount(lines: LineRow[]): { accountId: string; valueRappen: number; lineCount: number }[] {
  const map = new Map<string, { valueRappen: number; lineCount: number }>();
  for (const l of lines) {
    const cur = map.get(l.control_account_id) ?? { valueRappen: 0, lineCount: 0 };
    cur.valueRappen += l.value_rappen;
    cur.lineCount += 1;
    map.set(l.control_account_id, cur);
  }
  return [...map].map(([accountId, v]) => ({ accountId, ...v }));
}

function groupComputedByAccount(
  lines: { controlAccountId: string; valueRappen: number }[],
): { accountId: string; valueRappen: number; lineCount: number }[] {
  const map = new Map<string, { valueRappen: number; lineCount: number }>();
  for (const l of lines) {
    const cur = map.get(l.controlAccountId) ?? { valueRappen: 0, lineCount: 0 };
    cur.valueRappen += l.valueRappen;
    cur.lineCount += 1;
    map.set(l.controlAccountId, cur);
  }
  return [...map].map(([accountId, v]) => ({ accountId, ...v }));
}

// --- reads: reconciliation ----------------------------------------------------------------------

export interface ReconciliationReportInput {
  period?: string;
  asOf?: string;
  accountIds?: string[];
}

interface AccountRecon {
  accountId: string;
  subLedgerRappen: number;
  glBalanceRappen: number;
  deltaRappen: number;
  /** What entries made by hand put on the account and no run counts (§12): part of the difference, never booked away. */
  byHandRappen: number;
  /** How many entries made by hand up to the day nobody said a word about (§12). While there are any, it is not balanced. */
  openEntries: number;
  /** What the next run would book beside the goods, each part with its reason. */
  changeParts: ChangePart[];
  status: 'balanced' | 'drift' | 'unposted';
}

interface Reconciled {
  accounts: AccountRecon[];
  /** What a run for this day would book now, null while an old write-down waits for its answer: the run asks first. */
  nextRunRappen: number | null;
  /** How many items wait for the word about an old write-down (§11.12), and what the report says of them. */
  openWriteDowns: number;
  open: Record<string, unknown>;
}

/**
 * The reconciliation core (OP11), shared by the report, the hard check and the valuation status (J07) so they can never disagree.
 * For the control account it compares the LIVE sub-ledger valuation at the cut-off (J03) against the
 * GL balance, and reports the delta. `unposted` means the live valuation differs from what the GL
 * carries AND no posted run exists at the cut-off (a run would close the gap); `drift` means a delta
 * remains even though a run was posted at the cut-off (an external GL-only posting, US-J06.7).
 *
 * While an entry made by hand has no word (§12) the account is not balanced, whatever the amounts say. Nor is it while a run
 * would still book an amount: an entry left beside the stock can hide a change of the goods of the same size. A book with several
 * stock accounts gets the refusal of the gate instead of a status.
 */
function reconcile(ctx: WorkspaceContext, asOf: string, accountIds: string[] | null): Computed$<Reconciled> {
  const computed = computeValuation(ctx, asOf, undefined, undefined);
  if (!computed.ok) return computed;

  const accounts = resolveControlAccounts(ctx, {});
  if (!accounts.ok) return accounts;
  const controlAccountId = accounts.value.inventoryAccountId;
  // Nothing is balanced, and nothing drifts, where nobody can say what the account should hold.
  const several = refuseSeveralAccounts(ctx, controlAccountId);
  if (several !== null) return several;

  const total = computed.value.lines.reduce((n, l) => n + l.valueRappen, 0);
  return { ok: true, value: reconcileValue(ctx, asOf, total, computed.value.lines.length === 0, controlAccountId, accountIds) };
}

/** The same once the value of the goods is known and the gate let the book pass. */
function reconcileValue(ctx: WorkspaceContext, asOf: string, total: number, noStock: boolean, controlAccountId: string, accountIds: string[] | null): Reconciled {
  const scope: RunScope = { asOf, controlAccountId, words: [], noStock };
  const change = stockChange(ctx, total, scope);
  const openEntries = openStockEntries(ctx, null, scope).length;

  const postedAtCutOff = ctx.store.db
    .prepare(
      `SELECT COUNT(*) AS n FROM inventory_valuation_run
        WHERE workspace_id = ? AND status = 'posted' AND as_of = ?`,
    )
    .get(ctx.workspaceId, asOf) as { n: number };
  const hasPostedRun = postedAtCutOff.n > 0;

  // An item nobody answered for is read at cost, so the difference has a name (J06 §11.12). Without a difference it is no
  // less open: closed like that, the goods would stand at cost unasked.
  const openWriteDownItems = openWriteDowns(ctx, asOf);
  const wanted = accountIds !== null && accountIds.length > 0 ? new Set(accountIds) : null;
  const out: AccountRecon[] = [];
  const gl = glBalanceAt(ctx, controlAccountId, asOf);
  const own = booksHold(ctx, scope);
  if (wanted === null || wanted.has(controlAccountId)) {
    const deltaRappen = total - gl;
    const status: AccountRecon['status'] = deltaRappen === 0 && openEntries === 0 && change.delta === 0 && openWriteDownItems.length === 0 ? 'balanced' : hasPostedRun ? 'drift' : 'unposted';
    out.push({ accountId: controlAccountId, subLedgerRappen: total, glBalanceRappen: gl, deltaRappen, byHandRappen: gl - own, openEntries, changeParts: change.parts, status });
  }
  const open = openWriteDownItems.length === 0 ? {} : { openWriteDowns: openWriteDownItems, reason: OLD_WRITE_DOWNS_OPEN };
  return { accounts: out, nextRunRappen: openWriteDownItems.length === 0 ? change.delta : null, openWriteDowns: openWriteDownItems.length, open };
}

/** What the valuation status (J07), its alert and the figure of the menu area say: the value of the goods beside the reconciliation of that day. */
export interface ValuationStanding {
  method: string;
  valueRappen: number;
  lines: { itemId: string; valueRappen: number }[];
  /** Null in a book with several stock accounts, which `several` names: nobody can say it. */
  recon: { deltaRappen: number; booksRappen: number; nextRunRappen: number | null; openEntries: number; openWriteDowns: number; balanced: boolean } | null;
  several: StockAccountInUse[] | null;
}

export function valuationStanding(ctx: WorkspaceContext, asOf: string, methodName?: string): Computed$<ValuationStanding> {
  const method = methodName === undefined ? undefined : normaliseMethod(methodName);
  if (methodName !== undefined && method === undefined) return err('unknown_method', { method: methodName, allowed: [...VALUATION_METHODS] });
  const computed = computeValuation(ctx, asOf, method, undefined);
  if (!computed.ok) return computed;
  const accounts = resolveControlAccounts(ctx, {});
  const { alike } = stockAccountBySetting(ctx);
  if (!accounts.ok && alike === null) return accounts;
  const goods = { method: computed.value.method, valueRappen: computed.value.lines.reduce((n, l) => n + l.valueRappen, 0), lines: computed.value.lines };
  const several = accounts.ok ? severalStockAccounts(ctx, accounts.value.inventoryAccountId) : alike;
  if (!accounts.ok || several !== null) return { ok: true, value: { ...goods, recon: null, several } };
  const { accounts: [account], nextRunRappen, openWriteDowns: writeDowns } = reconcileValue(ctx, asOf, goods.valueRappen, goods.lines.length === 0, accounts.value.inventoryAccountId, null);
  const a = account as AccountRecon;
  return { ok: true, value: { ...goods, several, recon: { deltaRappen: a.deltaRappen, booksRappen: a.glBalanceRappen, nextRunRappen, openEntries: a.openEntries, openWriteDowns: writeDowns, balanced: a.status === 'balanced' } } };
}

export function inventoryReconciliationReport(ctx: WorkspaceContext, input: ReconciliationReportInput = {}): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;

  const resolved = resolveCutOff(input);
  if (!resolved.ok) return resolved;
  const accountIds = Array.isArray(input.accountIds) ? input.accountIds : null;
  const recon = reconcile(ctx, resolved.asOf, accountIds);
  if (!recon.ok) return recon;

  const accounts = recon.value.accounts;
  const balancedCount = accounts.filter((a) => a.status === 'balanced').length;
  const driftCount = accounts.filter((a) => a.status === 'drift').length;
  const unpostedCount = accounts.filter((a) => a.status === 'unposted').length;
  const unpostedDeltaRappen = accounts.filter((a) => a.status === 'unposted').reduce((s, a) => s + a.deltaRappen, 0);

  return ok({
    asOf: resolved.asOf,
    period: resolved.period,
    accounts,
    balancedCount,
    driftCount,
    unpostedCount,
    unpostedDeltaRappen,
    status: driftCount > 0 ? 'drift' : unpostedCount > 0 ? 'unposted' : 'balanced',
    ...recon.value.open,
  });
}

/**
 * The hard check period-close (and an agent) calls (US-J06.4). `balanced` lets the close proceed;
 * `drift` or `valuation_missing` is the structured refusal that blocks a hard lock until the gap is
 * explained or a corrective valuation is posted and re-checked. `valuation_missing` is returned when a
 * non-zero live valuation exists at the period end but no run was ever posted for it.
 */
export function inventoryReconciliationCheck(ctx: WorkspaceContext, input: { period?: string }): Result {
  const capable = ctx.capabilities.assert('read_master_data');
  if (!capable.ok) return capable;
  if (typeof input.period !== 'string' || !PERIOD_RE.test(input.period)) return err('invalid_input', { field: 'period' });

  const asOf = periodEnd(input.period);
  const recon = reconcile(ctx, asOf, null);
  if (!recon.ok) return recon;
  const accounts = recon.value.accounts;

  const hasValue = accounts.some((a) => a.subLedgerRappen !== 0);
  const posted = ctx.store.db
    .prepare(`SELECT COUNT(*) AS n FROM inventory_valuation_run WHERE workspace_id = ? AND status = 'posted' AND as_of = ?`)
    .get(ctx.workspaceId, asOf) as { n: number };

  if (hasValue && posted.n === 0) {
    return err('valuation_missing', { period: input.period, asOf, accounts, missing_run: true, ...recon.value.open });
  }
  const drift = accounts.filter((a) => a.status !== 'balanced');
  if (drift.length > 0) {
    return err('reconciliation_drift', { period: input.period, asOf, accounts: drift, ...recon.value.open });
  }
  return ok({ status: 'balanced', period: input.period, asOf, accounts });
}
