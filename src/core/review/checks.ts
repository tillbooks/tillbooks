/**
 * A25 §11 (D311): the page Prüfung's one read, `review_checks`. Every posted entry of a period with what a reviewer
 * must see before signing it off (accounts, VAT, receipt, notes) and the REASONS it stands out.
 *
 * A CHECK ONLY POINTS. Nothing here writes, approves or blocks: a reason sorts an entry in front of the reviewer, and
 * an entry without one is still approved by a person. The same facts answer the page, the agent and
 * `approve_entries`, which compares each entry's `seen` token against this read inside its own transaction.
 *
 * §H-TENANT: every statement below carries the workspace fence on every table that has the column.
 */

import { createHash } from 'node:crypto';
import { noteWithdrawnSql } from './notes.js';
import type { WorkspaceContext } from '../context.js';
import { entryTextHidden } from '../settlement/entryText.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { applySavedView } from '../customization/index.js';
import { receiptFilesOf } from '../files/entryReceipts.js';
import { sidesOfEntries } from '../ledger/reads.js';
import type { JournalListAccount } from '../ledger/reads.js';
import { resolveContactRef } from '../sales/contact.js';
import { getSetting } from '../settings/settings.js';
import { effectiveRateBp } from '../vat/applyVat.js';
import { supplierVatProfile } from '../purchase/poTaxCode.js';
import type { SupplierVatProfile } from '../purchase/poTaxCode.js';
import { vatRegisteredOn } from '../vat/needsTaxCode.js';
import { receiptStatesOf } from '../vat/dueExtension.js';
import { bankPayeeOf, codeQuestions, isOpenQuestion, payeeReader, standingNoCode, statedPayeeOf } from '../vat/missingCode.js';
import { reviewPeriodOf } from './shared.js';

/** The seven checks, in the order a row names its first reason. */
export const REVIEW_CHECKS = ['receipt', 'account', 'tax', 'foreign_supplier', 'no_code', 'round', 'duplicate'] as const;
export type ReviewCheck = (typeof REVIEW_CHECKS)[number];

/** How often a supplier must have been booked one way before another way stands out. */
export const USUAL_MIN_TIMES = 3;
/**
 * Where the Kontenrahmen KMU keeps the services a company buys from abroad most: software, licences and hosting, and
 * advertising. Goods, hotels, meals and travel are no Bezugsteuer (MWSTG Art. 45 with Art. 8 Abs. 2), so nothing wider
 * is asked about.
 */
const FOREIGN_SERVICE_ACCOUNTS: readonly string[] = ['657', '660', '661'];
/** How far apart two bookings of one supplier and amount still read as the same one, in days. */
export const DUPLICATE_WITHIN_DAYS = 7;

/**
 * The sources whose voucher comes from OUTSIDE, so an entry without a file lacks it. Every other source is written by
 * a TILL capability from its own record (an invoice, a payment, a depreciation run, a closing entry), and that record
 * is the voucher.
 */
const OUTSIDE_VOUCHER_SOURCES: ReadonlySet<string> = new Set(['manual', 'agent', 'camt', 'purchase', 'expense_claim', 'asset_acquisition']);
/** Booked by hand, by the agent or from the bank: the amounts somebody typed or took over. */
const ROUND_SOURCES: ReadonlySet<string> = new Set(['manual', 'agent', 'camt']);

export type ReviewReason =
  | { readonly check: 'receipt' }
  | { readonly check: 'account'; readonly usualAccount: { readonly id: string; readonly number: string; readonly name: string }; readonly times: number }
  | { readonly check: 'tax'; readonly usualTaxCode: string | null; readonly usualRateBp: number | null; readonly times: number }
  | { readonly check: 'foreign_supplier'; readonly country: string }
  | { readonly check: 'no_code' }
  | { readonly check: 'round'; readonly amountMinor: number }
  | { readonly check: 'duplicate'; readonly twin: { readonly entryId: string; readonly number: string | null; readonly date: string } };

export interface ReviewNote {
  /** Null with `textHidden` where the entry's own text is withheld from this seat: a note there can name the payer too. */
  readonly text: string | null;
  readonly textHidden?: true;
  readonly by: string | null;
  readonly at: string;
  /** `manual`, or `prepare` for the machine label `prepare_period` leaves. */
  readonly source: string;
}

/** What the books still ask of an entry with a line that lacks its MWST code, and what `vat_no_code_state` can answer. */
export interface ReviewCodeQuestion {
  /** An income line lacks its code: only a correction answers it. */
  readonly income: boolean;
  /** Whom the bank paid, as it printed it; null without one name, without the right to read the bank, and where the entry's own text is withheld. */
  readonly payee: string | null;
  /** Its cost accounts still waiting; `always`: scope `supplier` can answer for this payee on this account. */
  readonly costs: readonly { readonly accountId: string; readonly number: string; readonly name: string; readonly always: boolean }[];
}

/** One statement that a cost has no MWST, with the bookings of the period it answers for. */
export interface ReviewAnswered {
  readonly statementId: string;
  readonly scope: 'entry' | 'supplier';
  /** The booking it was said on. */
  readonly entryId: string;
  readonly supplier: string | null;
  /** Present (true) only when there is a name this reader may not see. */
  readonly supplierHidden?: true;
  readonly account: { readonly id: string; readonly number: string; readonly name: string } | null;
  readonly entryIds: readonly string[];
  /** What stands without a code on the accounts it answers for, in the book's own currency; money back counts against it. */
  readonly totalMinor: number;
  readonly by: string;
  readonly at: string;
}

export interface ReviewCheckedEntry {
  readonly entryId: string;
  readonly number: string | null;
  readonly date: string;
  readonly ref: string | null;
  readonly description: string | null;
  /** Present (true) only when the entry HAS a text this reader may not see (`settlement/entryText.ts`). */
  readonly descriptionHidden?: true;
  readonly source: string;
  readonly debitAccount: JournalListAccount | null;
  readonly creditAccount: JournalListAccount | null;
  /** The distinct tax codes on its lines with the rate each priced at, highest rate first. */
  readonly taxCodes: readonly { readonly code: string; readonly kind: string | null; readonly rateBp: number }[];
  /** The Soll total in the book's own currency. */
  readonly totalMinor: number;
  readonly receipt: { readonly count: number; readonly needed: boolean; readonly fileIds: readonly string[] };
  /** Whom it was booked for; a reversal carries the supplier of the entry it takes back. */
  readonly supplier: { readonly contactId: string | null; readonly name: string } | null;
  readonly status: 'open' | 'flagged' | 'approved';
  readonly reversed: boolean;
  readonly note: ReviewNote | null;
  readonly reasons: readonly ReviewReason[];
  /** While `review.check_no_code` is on and a line waits for its code; also where the reason `tax` stands in for `no_code`. */
  readonly codeQuestion: ReviewCodeQuestion | null;
  /** What the reader saw, as one token: hand it back to `approve_entries`. */
  readonly seen: string;
}

interface HeadRow {
  id: string;
  number: string | null;
  date: string;
  ref: string | null;
  description: string | null;
  source: string;
  reversed: number;
  reverses: string | null;
  total: number;
}

interface EventRow {
  id: string;
  entry_id: string;
  status: string;
  comment: string | null;
  reviewer: string | null;
  source: string;
  created_at: string;
}

/** How the page looks for whoever chose nothing of their own. */
export interface ReviewView {
  layout: 'odd' | 'list' | 'one_by_one';
  afterApprove: 'stay' | 'next';
  rowActs: 'hover' | 'always';
  vatColumn: 'hide' | 'show';
  reasonPlace: 'right' | 'front';
}

/** The checks that are on, the amount `round` counts in, and the workspace's defaults for the page. */
export function reviewCheckSettings(ctx: WorkspaceContext): { checks: Record<ReviewCheck, boolean>; roundFromMinor: number; view: ReviewView } {
  const checks = Object.fromEntries(REVIEW_CHECKS.map((c) => [c, getSetting<boolean>(ctx, `review.check_${c}`)])) as Record<ReviewCheck, boolean>;
  const view = {
    layout: getSetting<ReviewView['layout']>(ctx, 'review.default_view'),
    afterApprove: getSetting<ReviewView['afterApprove']>(ctx, 'review.default_after_approve'),
    rowActs: getSetting<ReviewView['rowActs']>(ctx, 'review.default_row_acts'),
    vatColumn: getSetting<ReviewView['vatColumn']>(ctx, 'review.default_vat_column'),
    reasonPlace: getSetting<ReviewView['reasonPlace']>(ctx, 'review.default_reason_place'),
  };
  return { checks, roundFromMinor: getSetting<number>(ctx, 'review.round_from_minor'), view };
}

// --- The supplier and what was booked for them before ----------------------------------------------

interface SupplierBooking {
  entryId: string;
  supplier: { key: string; contactId: string | null; name: string };
  date: string;
  number: string | null;
  /** Neither reversed nor a reversal: only these count as "booked before" and as a twin. */
  stands: boolean;
  currency: string | null;
  amountMinor: number;
  accounts: Map<string, { id: string; number: string; name: string }>;
  codes: Set<string | null>;
}

const nameKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLocaleLowerCase('de-CH');

/** Every booking of the workspace that has a supplier, dated up to `until`, oldest first, in the order booked. */
function supplierBookings(ctx: WorkspaceContext, until: string): SupplierBooking[] {
  const linked = `
    SELECT b.entry_id AS entry_id, b.contact_id AS contact_id, NULL AS name
      FROM vendor_bill b
     WHERE b.workspace_id = @ws AND b.entry_id IS NOT NULL
    UNION ALL
    SELECT d.entry_id, d.contact_id, COALESCE(NULLIF(TRIM(dt.counterparty_name), ''), NULLIF(TRIM(t.payer_name), ''))
      FROM bank_line_decision d
      JOIN bank_txn t ON t.id = d.bank_txn_id AND t.workspace_id = d.workspace_id
      LEFT JOIN bank_txn_detail dt ON dt.bank_txn_id = t.id AND dt.workspace_id = t.workspace_id
     WHERE d.workspace_id = @ws AND d.entry_id IS NOT NULL AND d.superseded_at IS NULL
       AND d.target_kind = 'accounts' AND t.credit_debit = 'DBIT'`;
  const args = { ws: ctx.workspaceId, until };
  const heads = ctx.store.db
    .prepare(
      `WITH linked AS (${linked})
       SELECT s.entry_id, s.contact_id, s.name, e.date,
              (SELECT n.display FROM journal_entry_number n WHERE n.entry_id = e.id AND n.workspace_id = e.workspace_id) AS number,
              (e.reverses_entry_id IS NULL AND NOT EXISTS (
                 SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id)) AS stands,
              (SELECT l.currency FROM journal_line l WHERE l.entry_id = e.id ORDER BY l.rowid LIMIT 1) AS currency,
              (SELECT COALESCE(SUM(l.debit_minor), 0) FROM journal_line l WHERE l.entry_id = e.id) AS amount
         FROM linked s
         JOIN journal_entry e ON e.id = s.entry_id AND e.workspace_id = @ws
        WHERE e.status = 'posted' AND e.date <= @until
        ORDER BY e.date, e.created_at, e.rowid`,
    )
    .all(args) as { entry_id: string; contact_id: string | null; name: string | null; date: string; number: string | null; stands: number; currency: string | null; amount: number }[];

  // A bank line knows only a name. When exactly one contact is called that, it is that contact.
  const byName = new Map<string, string | null>();
  if (heads.some((h) => h.contact_id === null && h.name !== null)) {
    const contacts = ctx.store.db.prepare('SELECT id, name FROM contact WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string; name: string | null }[];
    for (const c of contacts) {
      if (c.name === null || c.name.trim() === '') continue;
      const key = nameKey(c.name);
      const survivor = resolveContactRef(ctx, c.id)?.id ?? c.id;
      byName.set(key, byName.has(key) && byName.get(key) !== survivor ? null : survivor);
    }
  }
  const known = new Map<string, { key: string; contactId: string | null; name: string } | null>();
  const supplierOf = (contactId: string | null, name: string | null) => {
    const asked = contactId !== null ? `c:${contactId}` : name !== null ? `n:${nameKey(name)}` : null;
    if (asked === null) return null;
    const held = known.get(asked);
    if (held !== undefined) return held;
    const id = contactId ?? byName.get(nameKey(name as string)) ?? null;
    const contact = id === null ? null : resolveContactRef(ctx, id);
    const found =
      contact !== null && contact.name !== null
        ? { key: `c:${contact.id}`, contactId: contact.id, name: contact.name }
        : name !== null
          ? { key: `n:${nameKey(name)}`, contactId: null, name: name.trim() }
          : null;
    known.set(asked, found);
    return found;
  };

  const out = new Map<string, SupplierBooking>();
  for (const h of heads) {
    if (out.has(h.entry_id)) continue;
    const supplier = supplierOf(h.contact_id, h.name);
    if (supplier === null) continue;
    out.set(h.entry_id, {
      entryId: h.entry_id,
      supplier,
      date: h.date,
      number: h.number,
      stands: h.stands === 1,
      currency: h.currency,
      amountMinor: h.amount,
      accounts: new Map(),
      codes: new Set(),
    });
  }
  // What was chosen about the purchase: its expense accounts, and any debit line that carries a tax code. The VAT
  // account itself, the bank and Kreditoren follow from that choice and are no choice of their own.
  const lines = ctx.store.db
    .prepare(
      `WITH linked AS (${linked})
       SELECT l.entry_id, a.id, a.number, a.name, l.tax_code
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = @ws
         JOIN account a ON a.id = l.account_id AND a.workspace_id = @ws
        WHERE l.entry_id IN (SELECT entry_id FROM linked)
          AND e.status = 'posted' AND e.date <= @until
          AND (l.debit_minor > 0 OR l.base_debit_minor > 0)
          AND (a.type = 'expense' OR l.tax_code IS NOT NULL)`,
    )
    .all(args) as { entry_id: string; id: string; number: string; name: string; tax_code: string | null }[];
  for (const l of lines) {
    const booking = out.get(l.entry_id);
    if (booking === undefined) continue;
    booking.accounts.set(l.id, { id: l.id, number: l.number, name: l.name });
    booking.codes.add(l.tax_code);
  }
  return [...out.values()];
}

/** The value used most often, when none of `own` was ever used and it reached `USUAL_MIN_TIMES`. */
function usualOf<T>(own: ReadonlySet<T>, earlier: readonly ReadonlySet<T>[]): { value: T; times: number } | null {
  if (own.size === 0) return null;
  const times = new Map<T, number>();
  for (const one of earlier) for (const v of one) times.set(v, (times.get(v) ?? 0) + 1);
  for (const v of own) if (times.has(v)) return null;
  let best: { value: T; times: number } | null = null;
  // At equal counts the one used last leads: `>=` over insertion order, oldest first.
  for (const [value, n] of times) if (best === null || n >= best.times) best = { value, times: n };
  return best !== null && best.times >= USUAL_MIN_TIMES ? best : null;
}

const daysBetween = (a: string, b: string): number => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

// --- The read --------------------------------------------------------------------------------------

/**
 * The facts and reasons of the posted entries `where` selects (oldest first). `where` is written over the bare columns
 * of `journal_entry`; the workspace fence is this function's own.
 */
export function checkedEntries(ctx: WorkspaceContext, where: string, params: readonly (string | number)[]): ReviewCheckedEntry[] {
  const scope = `workspace_id = ? AND status = 'posted' AND ${where}`;
  const scopeParams = [ctx.workspaceId, ...params];
  const heads = ctx.store.db
    .prepare(
      `SELECT e.id, e.date, e.ref, e.description, e.source, e.reverses_entry_id AS reverses,
              (SELECT n.display FROM journal_entry_number n WHERE n.entry_id = e.id AND n.workspace_id = e.workspace_id) AS number,
              EXISTS (SELECT 1 FROM journal_entry r WHERE r.workspace_id = e.workspace_id AND r.reverses_entry_id = e.id) AS reversed,
              (SELECT COALESCE(SUM(l.base_debit_minor), 0) FROM journal_line l WHERE l.entry_id = e.id) AS total
         FROM journal_entry e
        WHERE e.workspace_id = ? AND e.id IN (SELECT id FROM journal_entry WHERE ${scope})
        ORDER BY e.date, e.created_at, e.rowid`,
    )
    .all(ctx.workspaceId, ...scopeParams) as HeadRow[];
  if (heads.length === 0) return [];
  const idList = heads.map((h) => h.id);
  const ids = JSON.stringify(idList);
  const { checks, roundFromMinor } = reviewCheckSettings(ctx);

  const sides = sidesOfEntries(ctx, scope, scopeParams);

  const codes = new Map<string, { code: string; kind: string | null; rateBp: number }[]>();
  const codeRows = ctx.store.db
    .prepare(
      `SELECT DISTINCT l.entry_id, l.tax_code AS code, c.kind, c.rate_bp, COALESCE(l.supply_date, e.reversed_day, e.date) AS day
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = @ws
         LEFT JOIN tax_code c ON c.workspace_id = @ws AND c.code = l.tax_code
        WHERE l.entry_id IN (SELECT value FROM json_each(@ids)) AND l.tax_code IS NOT NULL`,
    )
    .all({ ws: ctx.workspaceId, ids }) as { entry_id: string; code: string; kind: string | null; rate_bp: number | null; day: string }[];
  for (const r of codeRows) {
    const rateBp = r.kind === null || r.rate_bp === null ? 0 : effectiveRateBp(r.kind, r.rate_bp, r.day);
    const held = codes.get(r.entry_id) ?? [];
    if (!held.some((h) => h.code === r.code && h.rateBp === rateBp)) held.push({ code: r.code, kind: r.kind, rateBp });
    codes.set(r.entry_id, held);
  }

  const last = new Map<string, EventRow>();
  const note = new Map<string, ReviewNote>();
  const noteId = new Map<string, string>();
  const events = ctx.store.db
    .prepare(
      `SELECT r.id, r.entry_id, r.status, CASE WHEN ${noteWithdrawnSql('r')} THEN NULL ELSE r.comment END AS comment, r.reviewer, r.source, r.created_at
         FROM entry_review r
        WHERE r.workspace_id = @ws AND r.entry_id IN (SELECT value FROM json_each(@ids))
        ORDER BY r.created_at, r.rowid`,
    )
    .all({ ws: ctx.workspaceId, ids }) as EventRow[];
  for (const e of events) {
    last.set(e.entry_id, e);
    if (e.comment !== null && e.comment !== '') noteId.set(e.entry_id, e.id);
    if (e.comment !== null && e.comment !== '') note.set(e.entry_id, { text: e.comment, by: e.reviewer, at: e.created_at, source: e.source });
  }

  const states = receiptStatesOf(ctx, idList);
  const files = receiptFilesOf(ctx, idList);

  const until = heads[heads.length - 1]!.date;
  const bookings = supplierBookings(ctx, until);
  const place = new Map(bookings.map((b, i) => [b.entryId, i]));
  const bySupplier = new Map<string, number[]>();
  bookings.forEach((b, i) => {
    const held = bySupplier.get(b.supplier.key);
    if (held === undefined) bySupplier.set(b.supplier.key, [i]);
    else held.push(i);
  });
  // As the books stand now, so that what is asked together does not change what one entry says.
  const uncoded = new Map((checks.no_code ? codeQuestions(ctx, { start: heads[0]!.date, end: until, reversedLater: true }) : []).filter(isOpenQuestion).map((q) => [q.entryId, q]));
  const usualRate = ctx.store.db.prepare('SELECT kind, rate_bp FROM tax_code WHERE workspace_id = ? AND code = ?');

  const origins = new Map<string, SupplierVatProfile>();
  /** The supplier's country where a service from abroad was booked without Bezugsteuer in a registered company, else null. */
  const foreignServiceCountry = (booking: SupplierBooking, own: readonly { kind: string | null }[], day: string): string | null => {
    const id = booking.supplier.contactId;
    if (id === null || own.some((c) => c.kind === 'reverse_charge' || c.kind === 'import')) return null;
    if (![...booking.accounts.values()].some((a) => FOREIGN_SERVICE_ACCOUNTS.some((n) => a.number.startsWith(n)))) return null;
    let profile = origins.get(id);
    if (profile === undefined) origins.set(id, (profile = supplierVatProfile(ctx, id)));
    return profile.origin === 'foreign' && vatRegisteredOn(ctx, day) ? (profile.country as string).trim().toUpperCase() : null;
  };

  const hidden = entryTextHidden(ctx);
  const accountOf = ctx.store.db.prepare('SELECT number, name FROM account WHERE workspace_id = ? AND id = ?');
  const mayRead = payeeReader(ctx);
  const questionOf = (id: string): ReviewCodeQuestion | null => {
    const q = uncoded.get(id);
    if (q === undefined) return null;
    const open = q.costs.filter((c) => c.statementId === null);
    const payee = open.length === 0 || !mayRead(id) ? null : (bankPayeeOf(ctx, id)?.name ?? null);
    return { income: q.income, payee, costs: open.map((c) => ({ accountId: c.accountId, ...(accountOf.get(ctx.workspaceId, c.accountId) as { number: string; name: string }), always: payee !== null && c.onlyPaid })) };
  };
  // What TILL's own preparation wrote names a rule, never a person.
  const withheldNote = (n: ReviewNote | null, withheld: boolean): ReviewNote | null => (n === null || !withheld || n.source === 'prepare' ? n : { ...n, text: null, textHidden: true });

  return heads.map((h) => {
    const withheld = h.description !== null && hidden(h.id);
    const status = (last.get(h.id)?.status ?? 'open') as ReviewCheckedEntry['status'];
    const reversed = h.reversed === 1;
    const fileIds = files.get(h.id) ?? [];
    const count = fileIds.length;
    const needed = OUTSIDE_VOUCHER_SOURCES.has(h.source) && !reversed && (count > 0 || states.get(h.id)?.needsReceipt === true);
    const at = place.get(h.id);
    const booking = at === undefined ? undefined : bookings[at];

    const originalAt = h.reverses === null ? undefined : place.get(h.reverses);
    const supplier = (booking ?? (originalAt === undefined ? undefined : bookings[originalAt]))?.supplier;

    const reasons: ReviewReason[] = [];
    // The books already took a reversed entry back, and its reversal mirrors it: neither asks a question.
    // One exception: its reversal was taken back itself, so the booking without a code counts again.
    if (reversed && uncoded.has(h.id)) reasons.push({ check: 'no_code' });
    if (!reversed && h.reverses === null) {
      if (checks.receipt && needed && count === 0) reasons.push({ check: 'receipt' });
      if (booking !== undefined && at !== undefined) {
        const earlier = (bySupplier.get(booking.supplier.key) ?? []).filter((i) => i < at).map((i) => bookings[i]!).filter((b) => b.stands);
        if (checks.account) {
          const usual = usualOf(new Set(booking.accounts.keys()), earlier.map((b) => new Set(b.accounts.keys())));
          const account = usual === null ? undefined : earlier.map((b) => b.accounts.get(usual.value)).filter((a) => a !== undefined).at(-1);
          if (usual !== null && account !== undefined) reasons.push({ check: 'account', usualAccount: account, times: usual.times });
        }
        if (checks.tax) {
          const usual = usualOf(booking.codes, earlier.map((b) => b.codes));
          if (usual !== null) {
            const row = usual.value === null ? undefined : (usualRate.get(ctx.workspaceId, usual.value) as { kind: string; rate_bp: number } | undefined);
            reasons.push({ check: 'tax', usualTaxCode: usual.value, usualRateBp: row === undefined ? null : effectiveRateBp(row.kind, row.rate_bp, h.date), times: usual.times });
          }
        }
        const country = checks.foreign_supplier ? foreignServiceCountry(booking, codes.get(h.id) ?? [], h.date) : null;
        if (country !== null) reasons.push({ check: 'foreign_supplier', country });
        // «This supplier usually has a code» says it already, and says which one.
        if (uncoded.has(h.id) && !reasons.some((r) => r.check === 'tax')) reasons.push({ check: 'no_code' });
        if (checks.round && isRound(h, roundFromMinor)) reasons.push({ check: 'round', amountMinor: h.total });
        if (checks.duplicate && booking.amountMinor > 0) {
          const twin = earlier.filter((b) => b.amountMinor === booking.amountMinor && b.currency === booking.currency && daysBetween(b.date, booking.date) <= DUPLICATE_WITHIN_DAYS).at(-1);
          if (twin !== undefined) reasons.push({ check: 'duplicate', twin: { entryId: twin.entryId, number: twin.number, date: twin.date } });
        }
      } else {
        if (uncoded.has(h.id)) reasons.push({ check: 'no_code' });
        if (checks.round && isRound(h, roundFromMinor)) reasons.push({ check: 'round', amountMinor: h.total });
      }
    }

    return {
      entryId: h.id,
      number: h.number,
      date: h.date,
      ref: h.ref,
      description: withheld ? null : h.description,
      ...(withheld ? { descriptionHidden: true as const } : {}),
      source: h.source,
      debitAccount: sides.get(h.id)?.debit ?? null,
      creditAccount: sides.get(h.id)?.credit ?? null,
      taxCodes: (codes.get(h.id) ?? []).sort((a, b) => b.rateBp - a.rateBp || (a.code < b.code ? -1 : 1)),
      totalMinor: h.total,
      receipt: { count, needed, fileIds },
      supplier: supplier === undefined ? null : { contactId: supplier.contactId, name: supplier.name },
      status,
      reversed,
      note: withheldNote(note.get(h.id) ?? null, hidden(h.id)),
      reasons,
      codeQuestion: questionOf(h.id),
      // The note by its id: its words never change, and a token of them would confirm a guess at withheld ones.
      seen: createHash('sha256').update(JSON.stringify([status, last.get(h.id)?.id ?? null, noteId.get(h.id) ?? null, reasons, reversed, fileIds])).digest('hex').slice(0, 32),
    };
  });
}

/** The standing words that a cost has no MWST, as far as they answer for a booking of the period, the newest first. */
function answeredIn(ctx: WorkspaceContext, start: string, end: string): ReviewAnswered[] {
  const answers = new Map<string, { entryIds: Set<string>; totalMinor: number }>();
  const uncodedOn = ctx.store.db
    .prepare('SELECT COALESCE(SUM(l.base_debit_minor - l.base_credit_minor), 0) FROM journal_line l JOIN journal_entry e ON e.id = l.entry_id WHERE e.workspace_id = ? AND l.entry_id = ? AND l.account_id = ? AND l.tax_code IS NULL')
    .pluck();
  for (const q of codeQuestions(ctx, { start, end, reversedLater: true })) {
    for (const { accountId, statementId } of q.costs) {
      if (statementId === null) continue;
      const held = answers.get(statementId) ?? { entryIds: new Set<string>(), totalMinor: 0 };
      held.entryIds.add(q.entryId);
      held.totalMinor += uncodedOn.get(ctx.workspaceId, q.entryId, accountId) as number;
      answers.set(statementId, held);
    }
  }
  if (answers.size === 0) return [];
  const mayRead = payeeReader(ctx);
  const accountOf = ctx.store.db.prepare('SELECT id, number, name FROM account WHERE workspace_id = ? AND id = ?');
  return standingNoCode(ctx)
    .filter((s) => answers.has(s.id))
    .reverse()
    .map((s) => {
      const { entryIds, totalMinor } = answers.get(s.id) as { entryIds: Set<string>; totalMinor: number };
      const withheld = s.bankTxnId !== null && !mayRead(s.entryId);
      return {
        statementId: s.id,
        scope: s.scope,
        entryId: s.entryId,
        supplier: s.bankTxnId === null || withheld ? null : (statedPayeeOf(ctx, s.bankTxnId)?.name ?? null),
        ...(withheld ? { supplierHidden: true as const } : {}),
        account: s.accountId === null ? null : (accountOf.get(ctx.workspaceId, s.accountId) as { id: string; number: string; name: string }),
        entryIds: [...entryIds],
        totalMinor,
        by: s.by,
        at: s.at,
      };
    });
}

function isRound(h: HeadRow, fromMinor: number): boolean {
  return ROUND_SOURCES.has(h.source) && h.total > 0 && h.total % fromMinor === 0;
}

export interface ReviewChecksInput {
  period?: string;
  savedViewId?: string;
}

/** What `review_checks` answers: the period, its counts, the checks in force and every posted entry. */
export function reviewChecks(ctx: WorkspaceContext, input: ReviewChecksInput): Result {
  const viewed = applySavedView(ctx, 'entry_review', input);
  if (!viewed.ok) return viewed;
  const period = reviewPeriodOf(ctx, viewed.filter?.period);
  if (period === undefined) return err('invalid_period', { period: viewed.filter?.period, expected: 'YYYY-MM or YYYY' });

  const entries = checkedEntries(ctx, 'date >= ? AND date <= ?', [period.start, period.end]);
  const open = entries.filter((e) => e.status === 'open');
  return ok({
    period: period.period,
    periodStart: period.start,
    periodEnd: period.end,
    total: entries.length,
    approved: entries.filter((e) => e.status === 'approved').length,
    flagged: entries.filter((e) => e.status === 'flagged').length,
    open: open.length,
    withReason: open.filter((e) => e.reasons.length > 0).length,
    ...reviewCheckSettings(ctx),
    entries,
    answered: answeredIn(ctx, period.start, period.end),
  });
}
