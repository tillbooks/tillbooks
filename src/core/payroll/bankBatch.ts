/**
 * D296 (A24 US-A24.11, critic 18.12.2026 F1): A PAYROLL PAYMENT COMES BACK AS ONE BANK LINE under
 * `payroll.gl_detail = summary`.
 *
 * `claimPayrollBatch` is the ONE named handoff the bank import makes into the payroll module. The import calls it
 * once per statement, BEFORE any bank row is written. It claims the parsed lines of every payment order payroll
 * created:
 *  - a net-pay run's collective order: matched by the run's `PmtInfId` (`payroll_net_pay_runs.pmt_inf_id`, read from
 *    `Btch` or the transaction's own `Refs/PmtInfId`) or by the end-to-end ids the run minted
 *    (`payroll_net_pay_items.end_to_end_id`);
 *  - a returned payment of either (a reversal line, `RvslInd`), claimed under its own group and marked
 *    `Rückbuchung <marker>`;
 *  - an advance's single payment: matched by the end-to-end id (and the `PmtInfId`) the advance minted,
 *    `compactReference('E' | 'P', advanceId)` (`payout.ts`, `payrollAdvancePost`), recomputed here from
 *    `payroll_advances.id`.
 *  - Lohn US-Q02.9 (slice L1c, r5 critic N3): a person's REPAYMENT of a net-pay claim, an incoming line (not a
 *    reversal) whose structured reference is the claim's RF reference (`payroll_net_claims.rf_reference`). It arrives
 *    as one line «Lohnforderung beglichen MM/JJJJ» (`SUMMARY_MARKER.claimPaid` of the month it is booked in), owner
 *    `claim:<claimId>`, whose `reference_value` KEEPS the RF reference (so `payroll_claim_settle` kind `paid_in` ties
 *    the booked entry to the claim); the payer's name and IBAN never reach a bank table. Still a pure transform: it posts nothing and records no
 *    move; the bank inbox books the line like any other (dedupe first), and a person settles `paid_in` on that entry.
 * A claimed run becomes ONE line of the run's total whose only text is the neutral marker (`Nettolöhne MM/JJJJ`,
 * `Lohnvorschuss`, kept as the line's remittance text), with no counterparty, no reference, no end-to-end id and no
 * statement facts, so neither `bank_txn`, `bank_txn_detail` nor `bank_txn_fact` receives a name, an IBAN or a
 * person's text. The per-person detail stays where payroll keeps it (the run's items and
 * the advance record, behind `hr.payroll`).
 *
 * Under `per_person` (the default, today) it answers null and the import is unchanged (the D81 fan-out stands).
 */

import type { WorkspaceContext } from '../context.js';
import type { ParsedCamtEntry } from '../banking/camt.js';
import { compactReference } from '../banking/pain001Refs.js';
import { payrollGlDetail, SUMMARY_MARKER } from './glDetail.js';

export interface PayrollBatchClaim {
  /** The statement's lines with every claimed payroll payment collapsed into one line. */
  readonly entries: ParsedCamtEntry[];
  /** For each line of `entries`, the index of the (first) parsed line it came from. */
  readonly origin: number[];
  /** The collapsed lines (each carries only its marker and the total, no person). */
  readonly claimed: ReadonlySet<ParsedCamtEntry>;
}

/** `2026-06` as the marker's `06/2026`. */
function monthLabel(isoMonth: string): string {
  return `${isoMonth.slice(5, 7)}/${isoMonth.slice(0, 4)}`;
}

interface Owner {
  readonly key: string;
  readonly marker: string;
  /** A claim repayment keeps its RF reference on the collapsed line (US-Q02.9); every other owner keeps none. */
  readonly rfReference?: string;
}

/** An RF reference as compared: no spaces, upper case (the A11 spelling). */
function normalisedRf(value: string | null): string {
  return (value ?? '').replace(/\s+/g, '').toUpperCase();
}

interface Owners {
  readonly byPmtInf: ReadonlyMap<string, Owner>;
  readonly byE2e: ReadonlyMap<string, Owner>;
  readonly byRf: ReadonlyMap<string, Owner>;
}

/**
 * Every reference a payroll payment left in a file, with its payment. A run that wired nothing has none (R-L94) and is no
 * owner here: a bank line without a reference is never payroll's.
 */
export function payrollOwners(ctx: WorkspaceContext): Owners {
  const db = ctx.store.db;
  const byPmtInf = new Map<string, Owner>();
  const byE2e = new Map<string, Owner>();
  const runs = db.prepare('SELECT id, run_month, pmt_inf_id FROM payroll_net_pay_runs WHERE workspace_id = ? AND pmt_inf_id IS NOT NULL').all(ctx.workspaceId) as {
    id: string;
    run_month: string;
    pmt_inf_id: string;
  }[];
  for (const r of runs) byPmtInf.set(r.pmt_inf_id, { key: `run:${r.id}`, marker: `Nettolöhne ${monthLabel(r.run_month)}` });
  const items = db.prepare('SELECT i.end_to_end_id, r.id AS run_id, r.run_month FROM payroll_net_pay_items i JOIN payroll_net_pay_runs r ON r.id = i.run_id AND r.workspace_id = i.workspace_id WHERE i.workspace_id = ?').all(ctx.workspaceId) as {
    end_to_end_id: string;
    run_id: string;
    run_month: string;
  }[];
  for (const i of items) byE2e.set(i.end_to_end_id, { key: `run:${i.run_id}`, marker: `Nettolöhne ${monthLabel(i.run_month)}` });
  const advances = db.prepare('SELECT id FROM payroll_advances WHERE workspace_id = ?').all(ctx.workspaceId) as { id: string }[];
  for (const a of advances) {
    const owner = { key: `advance:${a.id}`, marker: 'Lohnvorschuss' };
    byE2e.set(compactReference('E', a.id), owner);
    byPmtInf.set(compactReference('P', a.id), owner);
  }
  const byRf = new Map<string, Owner>();
  const claims = db.prepare('SELECT id, claim_month, rf_reference FROM payroll_net_claims WHERE workspace_id = ?').all(ctx.workspaceId) as {
    id: string;
    claim_month: string;
    rf_reference: string;
  }[];
  for (const c of claims) {
    const rf = normalisedRf(c.rf_reference);
    byRf.set(rf, { key: `claim:${c.id}`, marker: SUMMARY_MARKER.claimPaid(c.claim_month), rfReference: rf });
  }
  return { byPmtInf, byE2e, byRf };
}

/**
 * Claim the payroll payments among a statement's parsed lines (see the module header). Null when the workspace posts
 * per person or nothing in the statement is payroll's.
 */
export function claimPayrollBatch(ctx: WorkspaceContext, entries: readonly ParsedCamtEntry[]): PayrollBatchClaim | null {
  if (payrollGlDetail(ctx) !== 'summary' || entries.length === 0) return null;
  const { byPmtInf, byE2e, byRf } = payrollOwners(ctx);
  if (byPmtInf.size === 0 && byE2e.size === 0 && byRf.size === 0) return null;

  const ownerOf = (e: ParsedCamtEntry): Owner | undefined => {
    const pmtInf = e.batchPmtInfId ?? e.txPmtInfId;
    const paid = (pmtInf !== null ? byPmtInf.get(pmtInf) : undefined) ?? (e.endToEndId !== null ? byE2e.get(e.endToEndId) : undefined);
    if (paid !== undefined) return paid;
    // A claim repayment: an incoming, non-reversal line carrying a claim's structured RF reference.
    if (e.creditDebit === 'CRDT' && !e.reversalInd && e.referenceKind === 'scor') return byRf.get(normalisedRf(e.referenceValue));
    return undefined;
  };

  // A group is one owner's lines inside ONE booking (the same booking date and direction): a run paid in two
  // bookings comes back as two lines, never merged across days.
  const groups = new Map<string, number[]>();
  const groupOf: (string | null)[] = entries.map((e, i) => {
    const owner = ownerOf(e);
    if (owner === undefined) return null;
    // A returned salary payment (a reversal line) is claimed too, under its own group: it carries the same name and
    // IBAN, so it must never reach the bank tables unclaimed (security review, 18.12.2026).
    const g = `${owner.key}|${e.reversalInd ? 'rvsl' : 'book'}|${e.bookingDate ?? ''}|${e.creditDebit}|${e.entryRef ?? ''}`;
    const list = groups.get(g) ?? [];
    list.push(i);
    groups.set(g, list);
    return g;
  });
  if (groups.size === 0) return null;

  const out: ParsedCamtEntry[] = [];
  const origin: number[] = [];
  const claimed = new Set<ParsedCamtEntry>();
  const done = new Set<string>();
  entries.forEach((e, i) => {
    const g = groupOf[i] ?? null;
    if (g === null) {
      out.push(e);
      origin.push(i);
      return;
    }
    if (done.has(g)) return;
    done.add(g);
    const members = (groups.get(g) as number[]).map((m) => entries[m] as ParsedCamtEntry);
    const owner = ownerOf(e) as Owner;
    // A claim repayment is labelled with the month it is paid in (Q02 worked example: a March claim repaid on
    // 10.04. arrives as «Lohnforderung beglichen 04/…»); the claim month is the fallback when the line has no date.
    const marker = owner.rfReference !== undefined && e.bookingDate !== null ? SUMMARY_MARKER.claimPaid(e.bookingDate.slice(0, 7)) : owner.marker;
    const one: ParsedCamtEntry = {
      entryKey: e.entryKey,
      entryRef: e.entryRef,
      amountMinor: members.reduce((s, m) => s + m.amountMinor, 0),
      currency: e.currency,
      creditDebit: e.creditDebit,
      bookingDate: e.bookingDate,
      valueDate: e.valueDate,
      reversalInd: e.reversalInd,
      btcDomain: e.btcDomain,
      btcFamily: e.btcFamily,
      btcSubFamily: e.btcSubFamily,
      batchPmtInfId: owner.rfReference !== undefined ? null : (e.batchPmtInfId ?? e.txPmtInfId),
      txPmtInfId: null,
      referenceKind: owner.rfReference !== undefined ? 'scor' : 'none',
      referenceValue: owner.rfReference ?? null,
      payerName: null,
      counterpartyName: null,
      counterpartyIban: null,
      remittanceText: e.reversalInd ? `Rückbuchung ${marker}` : marker,
      endToEndId: null,
    };
    out.push(one);
    origin.push(i);
    claimed.add(one);
  });
  return { entries: out, origin, claimed };
}
