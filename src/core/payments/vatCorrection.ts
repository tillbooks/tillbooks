/**
 * D249 (D233 P0): the Entgeltskorrektur. One signed correction of one target's Entgelt on one date:
 * a write-off is a correction by minus W, a recovery (a written-off amount paid after all) by plus R.
 *
 * The design is `docs/planning/p0-writeoff-vat-design.md` (paper critic PASS). In one paragraph: the
 * correction is split into PIECES, one per invoice line still carrying gross (a write-off) or one per live
 * write-off piece still unrecovered (a recovery); each piece's VAT is the gross split at the piece's OWN code
 * and Leistungsdatum (MWSTG Art. 41 Abs. 1; MWST-Info 19 Ziff. 2.5.1: the supply's rate); each piece books one
 * tagged journal line on its account plus its share of the 2200 leg, dated the correction (Art. 41: "im
 * Zeitpunkt, in dem die Korrektur verbucht ... wird"). A piece is only tagged where TILL's answer is exact and
 * verified; every other case is a named `why` on the blocker `write_off_vat_needs_decision`, lifted by a
 * per-call override with an audited reason (D172).
 *
 * This file owns no posting and no write: `payment.ts` books the legs it returns and stores the pieces
 * inside its own transaction. It returns its refusals (P9) and never throws.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { computeLineTax } from '../vat/applyVat.js';
import { methodOn, generationsGoverning } from '../vat/saldoGenerations.js';
import type { SaldoGeneration } from '../vat/saldoGenerations.js';
import { vatRatesOn } from '../vat/rateEras.js';
import { getSetting } from '../settings/settings.js';
import { lineSupplyDate } from '../sales/supplyDate.js';
import { depositPositions } from '../sales/containerDeposits.js';
import { resolveRole, isRejection, vatRoleFor, ROLE_ACCOUNT_NUMBER } from './accounts.js';
import type { ResolvedAccount, AccountRole } from './accounts.js';
import { taxedByFlatRate } from '../vat/flatRate.js';

/** `allocations[].writeOffVat`: the default, or one of the two per-call overrides (D172). */
export const WRITE_OFF_VAT_MODES = ['auto', 'none', 'declare'] as const;
export type WriteOffVatMode = (typeof WRITE_OFF_VAT_MODES)[number];

/** One share of a correction. Every figure is a positive magnitude; the sign is the correction's kind. */
export interface CorrectionPiece {
  /** The write-off piece a recovery piece recovers (its row id), or null. */
  recoversPieceId: string | null;
  /** A recovery of a LEGACY write-off: the allocation that owns the synthesised legacy piece, inserted once. */
  legacyAllocationId: string | null;
  /** The legacy piece's own synthesised figures, when this recovery is the one that first writes it. */
  legacySource: { grossMinor: number; baseGrossMinor: number; accountId: string } | null;
  position: number | null;
  account: ResolvedAccount;
  taxCode: string | null;
  supplyDate: string | null;
  grossMinor: number;
  netMinor: number;
  taxMinor: number;
  baseGrossMinor: number;
  baseNetMinor: number;
  baseTaxMinor: number;
  /** True: the piece posts its tag and its VAT leg. False: one untagged line of its gross, no 2200 leg. */
  vatBooked: boolean;
  vatRole: AccountRole | null;
}

export interface CorrectionPlan {
  pieces: CorrectionPiece[];
  /** The reasons TILL computes no automatic figure (empty when the correction is automatic). */
  why: string[];
  /** Preview-only notes, never a blocker. */
  warnings: string[];
  /** Under Ist, a recovery's VAT for the allocation stamp (every piece, booked or not). 0 for a write-off. */
  stampTaxMinor: number;
}

/** The document fields a correction reads. A structural subset of payment.ts's `DocRow`. */
export interface CorrectionDoc {
  id: string;
  type: string;
  total_minor: number;
  tax_minor: number;
  issue_date: string | null;
  supply_date: string | null;
  posted_entry_id: string | null;
}

// --- Arithmetic --------------------------------------------------------------------------------------

/** Largest-remainder split of `total` over non-negative integer weights (P2: the parts sum exactly). */
export function splitLargestRemainder(total: number, weights: readonly number[]): number[] {
  const sum = weights.reduce((n, w) => n + w, 0);
  if (sum <= 0 || total === 0) return weights.map(() => 0);
  const big = BigInt(total);
  const bigSum = BigInt(sum);
  const parts = weights.map((w) => {
    const n = big * BigInt(w);
    return { floor: Number(n / bigSum), rem: n % bigSum };
  });
  let left = total - parts.reduce((n, p) => n + p.floor, 0);
  const order = parts.map((_p, i) => i).sort((a, b) => {
    const pa = parts[a] as { rem: bigint };
    const pb = parts[b] as { rem: bigint };
    return pa.rem === pb.rem ? a - b : pb.rem > pa.rem ? 1 : -1;
  });
  const out = parts.map((p) => p.floor);
  for (const i of order) {
    if (left <= 0) break;
    if ((parts[i] as { rem: bigint }).rem === 0n) continue;
    out[i] = (out[i] as number) + 1;
    left -= 1;
  }
  return out;
}

/** round(a * b / c), half away from zero, exact over BigInt (all inputs non-negative here). */
function mulDiv(a: number, b: number, c: number): number {
  if (c === 0) return 0;
  const n = BigInt(a) * BigInt(b);
  const d = BigInt(c);
  return Number((n * 2n + d) / (d * 2n));
}

interface Priced {
  taxMinor: number;
  kind: string;
  vatRole: AccountRole | null;
  error: string | null;
}

/** The gross split of one piece at its own code and Leistungsdatum, or the reason it cannot be priced. */
function priceGross(ctx: WorkspaceContext, grossMinor: number, taxCode: string | null, supplyDate: string | null): Priced {
  if (taxCode === null || grossMinor === 0) return { taxMinor: 0, kind: 'none', vatRole: null, error: null };
  const r = computeLineTax(ctx, { amountMinor: grossMinor, amountIsGross: true, taxCode, supplyDate });
  if (!r.ok) return { taxMinor: 0, kind: 'none', vatRole: null, error: String((r as { error?: unknown }).error ?? 'tax_unresolvable') };
  const kind = r.kind as string;
  const taxMinor = r.taxMinor as number;
  const role = vatRoleFor(kind, (r.formLine as string | null) ?? null, r.deductible as boolean);
  if (kind !== 'none' && kind !== 'output' && kind !== 'zero' && kind !== 'exempt') {
    return { taxMinor, kind, vatRole: null, error: 'tax_code_not_modelled' };
  }
  if (taxMinor !== 0 && role === null) return { taxMinor, kind, vatRole: null, error: 'tax_code_not_modelled' };
  return { taxMinor, kind, vatRole: taxMinor === 0 ? null : role, error: null };
}

/** The canonical net-forward gross of a net at a code and date (the way the invoice and A13 price a line). */
function grossOfNet(ctx: WorkspaceContext, netMinor: number, taxCode: string | null, supplyDate: string | null): number {
  if (taxCode === null || netMinor <= 0) return Math.max(0, netMinor);
  const r = computeLineTax(ctx, { amountMinor: netMinor, amountIsGross: false, taxCode, supplyDate });
  return r.ok ? netMinor + (r.taxMinor as number) : netMinor;
}

// --- Accounts -----------------------------------------------------------------------------------------

export function accountById(ctx: WorkspaceContext, id: string): (ResolvedAccount & { archived: number }) | undefined {
  const row = ctx.store.db
    .prepare('SELECT id, number, name, archived FROM account WHERE workspace_id = ? AND id = ?')
    .get(ctx.workspaceId, id) as { id: string; number: string; name: string; archived: number } | undefined;
  return row === undefined ? undefined : { id: row.id, number: row.number, label: row.name, archived: row.archived };
}

/** The Saldo generation whose Tätigkeiten A07 attributes by account at `day`, or null (A07 needs no mapping). */
export function perActivityGeneration(ctx: WorkspaceContext, day: string): SaldoGeneration | null {
  if (!taxedByFlatRate(methodOn(ctx, day).method)) return null;
  const gen = generationsGoverning(ctx, day, day)[0];
  if (gen === undefined) return null;
  // A07's branch order: one approved rate and no Tätigkeit recorded needs no attribution (abrechnung.ts).
  if (gen.rates.length === 1 && gen.activities.length === 0) return null;
  return gen;
}

function mappedAccountIds(gen: SaldoGeneration): Set<string> {
  const ids = new Set<string>();
  for (const a of gen.activities) for (const acc of a.accounts) ids.add(acc.accountId);
  return ids;
}

/**
 * Validate `writeOffNetAccountId`: a live class-3 account (A38's Umsatzabstimmung reads class 3), mapped to a
 * Tätigkeit when the Saldo generation in force at the correction date attributes by account.
 */
export function overrideAccount(ctx: WorkspaceContext, id: string, date: string, field: string): ResolvedAccount | Result {
  const acc = accountById(ctx, id);
  if (acc === undefined || acc.archived === 1) return err('invalid_input', { field, reason: 'account_not_found' });
  if (!acc.number.startsWith('3')) {
    return err('invalid_input', { field, reason: 'write_off_account_not_class_3', accountNumber: acc.number });
  }
  const gen = perActivityGeneration(ctx, date);
  if (gen !== null && !mappedAccountIds(gen).has(acc.id)) {
    return err('invalid_input', { field, reason: 'account_not_in_activity', accountNumber: acc.number });
  }
  return { id: acc.id, number: acc.number, label: acc.label };
}

/** Every account `overrideAccount` accepts at `date`, in chart order (for the blocker a surface renders). */
export function overrideAccountIds(ctx: WorkspaceContext, date: string): string[] {
  const rows = ctx.store.db
    .prepare("SELECT id FROM account WHERE workspace_id = ? AND archived = 0 AND number LIKE '3%' ORDER BY number")
    .all(ctx.workspaceId) as { id: string }[];
  const gen = perActivityGeneration(ctx, date);
  const mapped = gen === null ? null : mappedAccountIds(gen);
  return rows.map((r) => r.id).filter((id) => mapped === null || mapped.has(id));
}

/**
 * The revenue account an invoice position booked, for a line issued before the stamp existed (A13's
 * `bookedRevenueAccount` rule): the entry's one revenue account, else the one account whose revenue legs carry
 * exactly this line's net. Null when TILL cannot name it.
 */
export function bookedRevenueOf(ctx: WorkspaceContext, entryId: string | null, lineNet: number): string | null {
  if (entryId === null) return null;
  const rows = ctx.store.db
    .prepare(
      `SELECT l.account_id AS id, l.credit_minor AS credit, l.debit_minor AS debit
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE l.entry_id = ? AND a.number NOT IN (?, ?)`,
    )
    .all(ctx.workspaceId, entryId, ROLE_ACCOUNT_NUMBER.receivable, ROLE_ACCOUNT_NUMBER.outputVat) as { id: string; credit: number; debit: number }[];
  const accounts = [...new Set(rows.map((r) => r.id))];
  if (accounts.length === 1) return accounts[0] as string;
  const candidates = [...new Set(rows.filter((r) => r.debit === 0 && r.credit === lineNet).map((r) => r.id))];
  return candidates.length === 1 ? (candidates[0] as string) : null;
}

/** The single revenue account an entry credited (not the receivable, not output VAT), or null when not one. */
function singleRevenueAccountOf(ctx: WorkspaceContext, entryId: string | null): string | null {
  if (entryId === null) return null;
  const rows = ctx.store.db
    .prepare(
      `SELECT DISTINCT l.account_id AS id
         FROM journal_line l
         JOIN journal_entry e ON e.id = l.entry_id AND e.workspace_id = ?
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE l.entry_id = ? AND l.credit_minor > 0 AND a.number NOT IN (?, ?)`,
    )
    .all(ctx.workspaceId, entryId, ROLE_ACCOUNT_NUMBER.receivable, ROLE_ACCOUNT_NUMBER.outputVat) as { id: string }[];
  return rows.length === 1 ? (rows[0] as { id: string }).id : null;
}

/** `payments.write_off_account` resolved for one piece. `revenueId` null means TILL cannot name it. */
function settingAccount(
  ctx: WorkspaceContext,
  date: string,
  revenueId: string | null,
  loss: ResolvedAccount,
): { account: ResolvedAccount; unknown: boolean } {
  const mode = String(getSetting<string>(ctx, 'payments.write_off_account') ?? 'auto');
  const wantRevenue = mode === 'revenue_account' || (mode === 'auto' && perActivityGeneration(ctx, date) !== null);
  if (!wantRevenue) return { account: loss, unknown: false };
  const acc = revenueId === null ? undefined : accountById(ctx, revenueId);
  if (acc === undefined || acc.archived === 1) return { account: loss, unknown: true };
  return { account: { id: acc.id, number: acc.number, label: acc.label }, unknown: false };
}

// --- The checks (§2.2), one list for both signs --------------------------------------------------------

function archivedCode(ctx: WorkspaceContext, code: string): boolean {
  const row = ctx.store.db
    .prepare('SELECT active FROM tax_code WHERE workspace_id = ? AND code = ?')
    .get(ctx.workspaceId, code) as { active: number } | undefined;
  return row !== undefined && row.active !== 1;
}

/** The reasons a TAGGED piece cannot be booked automatically at `date`. */
export function regimeReasons(
  ctx: WorkspaceContext,
  piece: { taxCode: string; supplyDate: string | null; accountId: string },
  date: string,
): string[] {
  const why: string[] = [];
  const supply = piece.supplyDate ?? date;
  if (archivedCode(ctx, piece.taxCode)) why.push('archived_tax_code');
  const atSupply = methodOn(ctx, supply);
  const atDate = methodOn(ctx, date);
  if (atSupply.method !== atDate.method || atSupply.timing !== atDate.timing) why.push('regime_changed');
  if (taxedByFlatRate(atDate.method)) {
    const eraS = vatRatesOn(supply);
    const eraD = vatRatesOn(date);
    if ((eraS?.effectiveFrom ?? null) !== (eraD?.effectiveFrom ?? null)) why.push('saldo_rate_era_differs');
    const genS = generationsGoverning(ctx, supply, supply)[0];
    const genD = generationsGoverning(ctx, date, date)[0];
    if (genS === undefined || genD === undefined) why.push('saldo_generation_unknown');
    else if (genS.validFrom !== genD.validFrom) why.push('saldo_rate_changed');
  }
  const gen = perActivityGeneration(ctx, date);
  if (gen !== null && !mappedAccountIds(gen).has(piece.accountId)) why.push('account_not_in_activity');
  return why;
}

// --- Reads ----------------------------------------------------------------------------------------------

interface LineRow {
  position: number;
  line_total_minor: number;
  tax_code: string | null;
  supply_date: string | null;
  revenue_account_id: string | null;
}

function invoiceLines(ctx: WorkspaceContext, documentId: string): LineRow[] {
  return ctx.store.db
    .prepare(
      `SELECT position, line_total_minor, tax_code, supply_date, revenue_account_id
         FROM document_line WHERE workspace_id = ? AND document_id = ? AND COALESCE(optional, 0) = 0
        ORDER BY position`,
    )
    .all(ctx.workspaceId, documentId) as LineRow[];
}

/** The live write-off pieces of a target with what is still unrecovered on each (a recovery's weights). */
interface LivePiece {
  id: string;
  allocation_id: string;
  line_position: number | null;
  account_id: string;
  tax_code: string | null;
  supply_date: string | null;
  gross_minor: number;
  base_gross_minor: number;
  vat_booked: number;
  mode: string | null;
  recovered_gross: number;
  recovered_base: number;
}

export function liveWriteOffPieces(ctx: WorkspaceContext, targetKind: string, targetId: string): LivePiece[] {
  return ctx.store.db
    .prepare(
      `SELECT w.id, w.allocation_id, w.line_position, w.account_id, w.tax_code, w.supply_date, w.gross_minor,
              w.base_gross_minor, w.vat_booked, a.writeoff_vat_mode AS mode,
              COALESCE((SELECT SUM(r.gross_minor) FROM payment_vat_piece r
                          JOIN payment rp ON rp.id = r.payment_id AND rp.workspace_id = r.workspace_id
                         WHERE r.workspace_id = w.workspace_id AND r.recovers_piece_id = w.id AND rp.status = 'posted'), 0)
                AS recovered_gross,
              COALESCE((SELECT SUM(r.base_gross_minor) FROM payment_vat_piece r
                          JOIN payment rp ON rp.id = r.payment_id AND rp.workspace_id = r.workspace_id
                         WHERE r.workspace_id = w.workspace_id AND r.recovers_piece_id = w.id AND rp.status = 'posted'), 0)
                AS recovered_base
         FROM payment_vat_piece w
         JOIN payment p ON p.id = w.payment_id AND p.workspace_id = w.workspace_id
         JOIN payment_allocation a ON a.id = w.allocation_id AND a.workspace_id = w.workspace_id
        WHERE w.workspace_id = ? AND w.target_kind = ? AND w.target_id = ? AND w.kind = 'write_off'
          AND p.status = 'posted'
        ORDER BY w.rowid`,
    )
    .all(ctx.workspaceId, targetKind, targetId) as LivePiece[];
}

/** Live write-off allocations of a target written before D249 (no piece of their own yet): the legacy ones. */
function legacyWriteOffs(ctx: WorkspaceContext, targetKind: string, targetId: string): { id: string; writeoff_minor: number }[] {
  return ctx.store.db
    .prepare(
      `SELECT a.id, a.writeoff_minor
         FROM payment_allocation a
         JOIN payment p ON p.id = a.payment_id AND p.workspace_id = a.workspace_id
        WHERE a.workspace_id = ? AND a.target_kind = ? AND a.target_id = ? AND a.writeoff_minor > 0
          AND p.status = 'posted'
          AND NOT EXISTS (SELECT 1 FROM payment_vat_piece w WHERE w.workspace_id = a.workspace_id
                            AND w.allocation_id = a.id AND w.kind = 'write_off')
        ORDER BY a.rowid`,
    )
    .all(ctx.workspaceId, targetKind, targetId) as { id: string; writeoff_minor: number }[];
}

// --- The write-off --------------------------------------------------------------------------------------

export interface WriteOffInput {
  targetKind: 'document' | 'dunning_fee';
  targetId: string;
  /** The invoice: the document itself, or the invoice a Mahngebühr chases. */
  doc: CorrectionDoc;
  origin: string;
  grossMinor: number;
  baseMinor: number;
  date: string;
  mode: 'auto' | 'none';
  netAccount: ResolvedAccount | null;
}

/** The weights a write-off splits over, in the document's currency (§2.1). */
function writeOffWeights(
  ctx: WorkspaceContext,
  input: WriteOffInput,
): { weights: { position: number | null; taxCode: string | null; supplyDate: string | null; revenueId: string | null; gross: number }[]; capped: boolean; why: string[] } {
  const why: string[] = [];
  // J02 US-J02.10: a deposit is no Entgelt, so nothing lowers it (what is lost beyond the goods is the excess, a loss).
  const deposits = depositPositions(ctx, input.doc.id);
  const lines = invoiceLines(ctx, input.doc.id).filter((l) => !deposits.has(l.position));
  if (input.targetKind === 'dunning_fee') {
    // D69: the fee's VAT split over the chased invoice's line totals grouped by code, gross-entered, dated the
    // fee entry's date. The same weights the fee was booked with (`dunning/run.ts` feeVatWeights).
    const fee = ctx.store.db
      .prepare(
        `SELECT e.date AS date, r.fee_entry_id AS entryId
           FROM dunning_item i
           JOIN dunning_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
           LEFT JOIN journal_entry e ON e.id = r.fee_entry_id AND e.workspace_id = r.workspace_id
          WHERE i.workspace_id = ? AND i.id = ?`,
      )
      .get(ctx.workspaceId, input.targetId) as { date: string | null; entryId: string | null } | undefined;
    const byCode = new Map<string, { taxCode: string | null; net: number }>();
    for (const l of lines) {
      const key = l.tax_code ?? '';
      const g = byCode.get(key) ?? { taxCode: l.tax_code, net: 0 };
      g.net += l.line_total_minor;
      byCode.set(key, g);
    }
    const positive = [...byCode.entries()].sort((a, b) => a[0].localeCompare(b[0])).map((e) => e[1]).filter((g) => g.net > 0);
    const revenueId = singleRevenueAccountOf(ctx, fee?.entryId ?? null);
    const groups = positive.length === 0 ? [{ taxCode: null, net: 1 }] : positive;
    return {
      weights: groups.map((g) => ({ position: null, taxCode: g.taxCode, supplyDate: fee?.date ?? null, revenueId, gross: g.net })),
      capped: false,
      why,
    };
  }
  const left = remainingInvoiceWeights(ctx, input.targetKind, input.targetId, input.doc);
  return { weights: left.weights.map(({ position, taxCode, supplyDate, revenueId, gross }) => ({ position, taxCode, supplyDate, revenueId, gross })), capped: true, why: left.why };
}

/** What is left of one invoice line (`remainingInvoiceWeights`). */
export interface RemainingLineWeight {
  position: number;
  taxCode: string | null;
  supplyDate: string | null;
  /** The account the line was booked on. */
  revenueId: string | null;
  /** The gross still standing on the line. */
  gross: number;
  /** The line's gross as invoiced. */
  fullGross: number;
  /** The line's net as invoiced (negative for a rebate line). */
  netMinor: number;
}

/** The net still standing on a line, its share of the gross that is left. A rebate line keeps its (negative) net. */
export function remainingNet(l: RemainingLineWeight): number {
  return l.netMinor <= 0 || l.gross === l.fullGross ? l.netMinor : Math.round((l.netMinor * l.gross) / l.fullGross);
}

/**
 * What is left of each line of an invoice: its own net-forward gross, less what live credit notes and live unrecovered
 * write-off pieces already took on that position. ONE definition for the write-off and for a customer's Skonto
 * (US-A14.30): a line a credit note took back weighs nothing for either. `credit_unattributed` in `why` says a live
 * credit note names no line, so the weights cannot say what it took.
 */
export function remainingInvoiceWeights(
  ctx: WorkspaceContext,
  targetKind: string,
  targetId: string,
  doc: CorrectionDoc,
): { weights: RemainingLineWeight[]; why: string[] } {
  const why: string[] = [];
  // J02 US-J02.10: a deposit is no Entgelt, so neither a write-off nor a Skonto lowers it.
  const deposits = depositPositions(ctx, doc.id);
  const lines = invoiceLines(ctx, doc.id).filter((l) => !deposits.has(l.position));
  const input = { targetKind, targetId, doc };
  const credits = ctx.store.db
    .prepare(
      `SELECT dl.credited_line_position AS position, dl.line_total_minor AS net, dl.tax_code AS taxCode,
              dl.supply_date AS supplyDate
         FROM document_line dl
         JOIN document d ON d.id = dl.document_id AND d.workspace_id = dl.workspace_id
        WHERE dl.workspace_id = ? AND d.type = 'credit_note' AND d.credited_document_id = ?
          AND d.status NOT IN ('draft', 'cancelled')`,
    )
    .all(ctx.workspaceId, input.doc.id) as { position: number | null; net: number; taxCode: string | null; supplyDate: string | null }[];
  const creditedGross = new Map<number, number>();
  for (const c of credits) {
    if (c.position === null) {
      if (!why.includes('credit_unattributed')) why.push('credit_unattributed');
      continue;
    }
    creditedGross.set(c.position, (creditedGross.get(c.position) ?? 0) + grossOfNet(ctx, c.net, c.taxCode, c.supplyDate));
  }
  const writtenOff = new Map<number, number>();
  for (const p of liveWriteOffPieces(ctx, input.targetKind, input.targetId)) {
    if (p.line_position === null) continue;
    const left = p.gross_minor - p.recovered_gross;
    if (left > 0) writtenOff.set(p.line_position, (writtenOff.get(p.line_position) ?? 0) + left);
  }
  return {
    weights: lines.map((l) => {
      const supplyDate = lineSupplyDate(l, input.doc) ?? input.doc.issue_date ?? null;
      const gross = grossOfNet(ctx, l.line_total_minor, l.tax_code, supplyDate);
      return {
        position: l.position,
        taxCode: l.tax_code,
        supplyDate,
        revenueId: l.revenue_account_id ?? bookedRevenueOf(ctx, input.doc.posted_entry_id, l.line_total_minor),
        gross: Math.max(0, gross - (creditedGross.get(l.position) ?? 0) - (writtenOff.get(l.position) ?? 0)),
        fullGross: gross,
        netMinor: l.line_total_minor,
      };
    }),
    why,
  };
}

export function planWriteOff(ctx: WorkspaceContext, input: WriteOffInput): CorrectionPlan | Result {
  const loss = resolveRole(ctx, 'writeOff');
  if (isRejection(loss)) return loss;
  const { weights, capped, why } = writeOffWeights(ctx, input);
  const W = input.grossMinor;
  const sumW = weights.reduce((n, w) => n + w.gross, 0);
  let shares: number[];
  let excess = 0;
  if (!capped || W <= sumW) {
    shares = splitLargestRemainder(W, weights.map((w) => w.gross));
  } else {
    // No piece exceeds its weight (v2 V3): the excess is no Entgeltsminderung of any line.
    shares = weights.map((w) => w.gross);
    excess = W - sumW;
  }
  const baseShares =
    input.baseMinor === W ? [...shares, excess] : splitLargestRemainder(input.baseMinor, [...shares, excess]);
  const timingAtDate = methodOn(ctx, input.date).timing;
  // Ist, migrated: TILL never credited 2200 for the item (G21 posts no output VAT), so nothing is cleared.
  const istMigrated = timingAtDate === 'ist' && input.origin === 'migrated';
  const pieces: CorrectionPiece[] = [];
  weights.forEach((w, i) => {
    const gross = shares[i] as number;
    if (gross <= 0) return;
    const baseGross = baseShares[i] as number;
    const priced = priceGross(ctx, gross, w.taxCode, w.supplyDate);
    const basePriced = baseGross === gross ? priced : priceGross(ctx, baseGross, w.taxCode, w.supplyDate);
    const wantTag = input.mode === 'auto' && w.taxCode !== null && priced.kind !== 'none' && !istMigrated;
    const chosen = input.netAccount !== null ? { account: input.netAccount, unknown: false } : settingAccount(ctx, input.date, w.revenueId, loss);
    if (wantTag) {
      if (priced.error !== null && !why.includes(priced.error)) why.push(priced.error);
      if (chosen.unknown && !why.includes('revenue_account_unknown')) why.push('revenue_account_unknown');
      for (const r of regimeReasons(ctx, { taxCode: w.taxCode as string, supplyDate: w.supplyDate, accountId: chosen.account.id }, input.date)) {
        if (!why.includes(r)) why.push(r);
      }
    }
    const tax = priced.error === null ? priced.taxMinor : 0;
    const baseTax = basePriced.error === null ? basePriced.taxMinor : 0;
    pieces.push({
      recoversPieceId: null,
      legacyAllocationId: null,
      legacySource: null,
      position: w.position,
      account: wantTag ? chosen.account : chosen.unknown ? loss : chosen.account,
      taxCode: w.taxCode,
      supplyDate: w.supplyDate,
      grossMinor: gross,
      netMinor: gross - tax,
      taxMinor: tax,
      baseGrossMinor: baseGross,
      baseNetMinor: baseGross - baseTax,
      baseTaxMinor: baseTax,
      vatBooked: wantTag,
      vatRole: wantTag ? priced.vatRole : null,
    });
  });
  if (excess > 0) {
    const baseExcess = baseShares[baseShares.length - 1] as number;
    pieces.push({
      recoversPieceId: null,
      legacyAllocationId: null,
      legacySource: null,
      position: null,
      account: input.netAccount ?? loss,
      taxCode: null,
      supplyDate: null,
      grossMinor: excess,
      netMinor: excess,
      taxMinor: 0,
      baseGrossMinor: baseExcess,
      baseNetMinor: baseExcess,
      baseTaxMinor: 0,
      vatBooked: false,
      vatRole: null,
    });
  }
  return { pieces, why: input.mode === 'none' ? [] : why, warnings: [], stampTaxMinor: 0 };
}

// --- The recovery ----------------------------------------------------------------------------------------

export interface RecoveryInput {
  targetKind: 'document' | 'dunning_fee';
  targetId: string;
  /** The document target itself (null for a fee: a fee recovery writes no stamp). */
  doc: CorrectionDoc | null;
  grossMinor: number;
  date: string;
  mode: WriteOffVatMode;
  netAccount: ResolvedAccount | null;
  /** A legacy write-off's booked base (the plan's `baseShare`), so its synthesised piece matches its booking. */
  legacyBase: (writeOffMinor: number) => number;
}

export function planRecovery(ctx: WorkspaceContext, input: RecoveryInput): CorrectionPlan | Result {
  const loss = resolveRole(ctx, 'writeOff');
  if (isRejection(loss)) return loss;
  interface Source {
    id: string | null;
    legacyAllocationId: string | null;
    legacy: boolean;
    position: number | null;
    accountId: string;
    taxCode: string | null;
    supplyDate: string | null;
    vatBooked: boolean;
    noneWithCode: boolean;
    unrecoveredGross: number;
    unrecoveredBase: number;
    legacyGross: number;
    legacyBaseGross: number;
  }
  const sources: Source[] = [];
  for (const p of liveWriteOffPieces(ctx, input.targetKind, input.targetId)) {
    const u = p.gross_minor - p.recovered_gross;
    if (u <= 0) continue;
    sources.push({
      id: p.id,
      legacyAllocationId: null,
      legacy: false,
      position: p.line_position,
      accountId: p.account_id,
      taxCode: p.tax_code,
      supplyDate: p.supply_date,
      vatBooked: p.vat_booked === 1,
      noneWithCode: p.mode === 'none' && p.tax_code !== null,
      unrecoveredGross: u,
      unrecoveredBase: p.base_gross_minor - p.recovered_base,
      legacyGross: 0,
      legacyBaseGross: 0,
    });
  }
  for (const a of legacyWriteOffs(ctx, input.targetKind, input.targetId)) {
    const base = input.legacyBase(a.writeoff_minor);
    sources.push({
      id: null,
      legacyAllocationId: a.id,
      legacy: true,
      position: null,
      accountId: loss.id,
      taxCode: null,
      supplyDate: null,
      vatBooked: false,
      noneWithCode: false,
      unrecoveredGross: a.writeoff_minor,
      unrecoveredBase: base,
      legacyGross: a.writeoff_minor,
      legacyBaseGross: base,
    });
  }
  const available = sources.reduce((n, s) => n + s.unrecoveredGross, 0);
  if (input.grossMinor > available) {
    return err('recovery_exceeds_write_off', {
      targetId: input.targetId,
      recoveryMinor: input.grossMinor,
      writtenOffUnrecoveredMinor: available,
    });
  }
  const timingAtDate = methodOn(ctx, input.date).timing;
  if (input.mode === 'declare' && (timingAtDate === 'ist' || !sources.some((s) => s.noneWithCode))) {
    return err('invalid_input', {
      field: 'writeOffVat',
      reason: 'nothing_to_redeclare',
      hint: "'declare' re-declares only a write-off booked with 'none' that carries a tax code, under vereinbarte Entgelte",
    });
  }
  const shares = splitLargestRemainder(input.grossMinor, sources.map((s) => s.unrecoveredGross));
  const why: string[] = [];
  const warnings: string[] = [];
  const pieces: CorrectionPiece[] = [];
  let stampTaxMinor = 0;
  sources.forEach((s, i) => {
    const gross = shares[i] as number;
    if (gross <= 0) return;
    const baseGross = gross === s.unrecoveredGross ? s.unrecoveredBase : mulDiv(s.unrecoveredBase, gross, s.unrecoveredGross);
    const priced = priceGross(ctx, gross, s.taxCode, s.supplyDate);
    const basePriced = baseGross === gross ? priced : priceGross(ctx, baseGross, s.taxCode, s.supplyDate);
    // A recovery mirrors what its write-off piece BOOKED (v2 V1); `declare` re-declares a `none` piece.
    const wantTag =
      input.mode !== 'none' && s.taxCode !== null && priced.kind !== 'none' && (s.vatBooked || (input.mode === 'declare' && s.noneWithCode));
    if (input.mode === 'auto' && timingAtDate !== 'ist' && s.noneWithCode && !warnings.includes('recovery_vat_not_redeclared')) {
      warnings.push('recovery_vat_not_redeclared');
    }
    let account: ResolvedAccount = loss;
    if (input.netAccount !== null) account = input.netAccount;
    else {
      const acc = accountById(ctx, s.accountId);
      if (acc !== undefined) account = { id: acc.id, number: acc.number, label: acc.label };
    }
    if (wantTag) {
      if (priced.error !== null && !why.includes(priced.error)) why.push(priced.error);
      for (const r of regimeReasons(ctx, { taxCode: s.taxCode as string, supplyDate: s.supplyDate, accountId: account.id }, input.date)) {
        if (!why.includes(r)) why.push(r);
      }
    }
    const tax = priced.error === null ? priced.taxMinor : 0;
    const baseTax = basePriced.error === null ? basePriced.taxMinor : 0;
    // The Ist stamp: under Ist the receipt makes the tax owed, booked or not (L3). A legacy piece carries no
    // per-line VAT, so its share takes the document ratio every Ist payment of such an item uses today.
    if (s.legacy && input.doc !== null && input.doc.total_minor > 0) {
      stampTaxMinor += mulDiv(input.doc.tax_minor, gross, input.doc.total_minor);
    } else {
      stampTaxMinor += tax;
    }
    pieces.push({
      recoversPieceId: s.id,
      legacyAllocationId: s.legacyAllocationId,
      legacySource: s.legacy ? { grossMinor: s.legacyGross, baseGrossMinor: s.legacyBaseGross, accountId: s.accountId } : null,
      position: s.position,
      account,
      taxCode: s.taxCode,
      supplyDate: s.supplyDate,
      grossMinor: gross,
      netMinor: gross - tax,
      taxMinor: tax,
      baseGrossMinor: baseGross,
      baseNetMinor: baseGross - baseTax,
      baseTaxMinor: baseTax,
      vatBooked: wantTag,
      vatRole: wantTag ? priced.vatRole : null,
    });
  });
  return { pieces, why: input.mode === 'none' ? [] : why, warnings, stampTaxMinor: input.targetKind === 'dunning_fee' ? 0 : stampTaxMinor };
}
