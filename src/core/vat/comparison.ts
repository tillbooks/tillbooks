/**
 * THE COMPARISON WITH THE LEDGER (A05 §2b.4, build 1): the return against what the VAT accounts were booked, both sides, and the
 * bookings behind a difference as `vat_period_checks` answers them (`difference`, `inputDifference`). Moved out of `computeVatReturn`
 * and `vatPeriodChecks` unchanged; US-A07.29 and US-A07.31 change this file and neither of the two.
 */

import type { WorkspaceContext } from '../context.js';
import { vatBridgeOf } from './bridge.js';
import { INPUT_VAT_ACCOUNTS, OUTPUT_VAT_ACCOUNT } from './abrechnung.js';

/** The base-currency movement of an entry on the output (2200, credit positive) and input tax accounts (1170, 1171, debit positive). */
export interface BookedVat {
  output: number;
  input: number;
}

export interface ComparisonInput {
  /** The method taxes by a flat rate: nothing to compare (MWSTG Art. 37). */
  readonly flatRate: boolean;
  /** Ziffer 399. */
  readonly totalTaxDueMinor: number;
  /** What each entry booked, less the tax of the lines outside the totals. */
  readonly booked: ReadonlyMap<string, BookedVat>;
  /** The output tax the form carries for each entry; asked for only with `perEntry`. */
  readonly formOutput: () => ReadonlyMap<string, number>;
  /** The input tax the form deducts for each entry, from tax-coded lines alone. */
  readonly formInput: ReadonlyMap<string, number>;
  /** Per entry, the Rappen the conversion of another currency may leave beside its coded input lines. */
  readonly roundingRoom: ReadonlyMap<string, number>;
  readonly perEntry: boolean;
}

export function compareWithLedger(input: ComparisonInput) {
  const { flatRate, totalTaxDueMinor, booked, formInput, roundingRoom, perEntry } = input;

  // The drift check. Under effektiv the return's owed total must equal the period movement on 2200;
  // under Saldo the flat-rate figure is unrelated to it by construction (Art. 37), so the comparison
  // is reported as not applicable rather than as a failure.
  let outputVatBookedMinor = 0;
  for (const v of booked.values()) outputVatBookedMinor += v.output;
  const driftMinor = totalTaxDueMinor - outputVatBookedMinor;

  // Only for the MWST screen's Differenz rows (`vat_period_checks`, round 4 of 12.12.2026), never on the
  // `vat_return` payload: each booking's share of `driftMinor`, the form's 2200 tax for it minus the 2200 it
  // booked. Both figures are the ones summed just above, so the shares sum to `driftMinor` exactly. A booking
  // whose tax-coded lines produced its 2200 movement has share 0 and is left out.
  let driftByEntry: Record<string, number> | undefined;
  if (perEntry && !flatRate) {
    const formTax = input.formOutput();
    driftByEntry = {};
    for (const id of new Set([...formTax.keys(), ...booked.keys()])) {
      const share = (formTax.get(id) ?? 0) - (booked.get(id)?.output ?? 0);
      if (share !== 0) driftByEntry[id] = share;
    }
  }

  // The same check for the input tax (V9 of the VAT benchmark, 26.12.2026). The deduction of the form comes from
  // tax-coded lines alone, so tax booked on 1170 or 1171 beside every code is in no Ziffer: a claim nobody files.
  // Compared are the code-borne deduction (Ziffer 400 to 420 without the boxes a person typed, which book nothing) and
  // the movement on the two accounts. It rides in a key of its own, `inputTaxCheck`, which `returnHashOf` leaves out
  // like `settlement`: no hash bound to a return moves. Under Saldo there is no input tax to compare (Art. 37).
  let inputReturnMinor = 0;
  for (const v of formInput.values()) inputReturnMinor += v;
  let inputVatBookedMinor = 0;
  for (const v of booked.values()) inputVatBookedMinor += v.input;
  // A booking's share: what the form deducts for it less what it booked. A share inside the rounding room of a
  // booking in another currency whose lines all carry their code is conversion rounding and no difference: the
  // form keeps the figure it had (no Ziffer moves with this check), and the Rappen are named as `roundingMinor`.
  let inputDriftMinor = 0;
  let inputRoundingMinor = 0;
  const inputDriftByEntry: Record<string, number> = {};
  if (!flatRate) {
    for (const id of new Set([...formInput.keys(), ...booked.keys()])) {
      const share = (formInput.get(id) ?? 0) - (booked.get(id)?.input ?? 0);
      if (share === 0) continue;
      if (Math.abs(share) <= (roundingRoom.get(id) ?? 0)) inputRoundingMinor += share;
      else {
        inputDriftMinor += share;
        inputDriftByEntry[id] = share;
      }
    }
  }

  const reconciliation = { applicable: !flatRate, outputVatAccount: OUTPUT_VAT_ACCOUNT, outputVatBookedMinor, driftMinor };
  return {
    // Both sides: the tax owed against 2200 and the input tax against 1170 and 1171.
    reconciled: flatRate ? null : driftMinor === 0 && inputDriftMinor === 0,
    reconciliation: { ...reconciliation, ...(driftByEntry !== undefined ? { driftByEntry } : {}) },
    // G22 (D127): the Abstimmung bridge, ONE derivation shared by the Studio strip and the
    // `abstimmung_resolved` checklist check. Pure over the two figures above (`bridge.ts`).
    bridge: vatBridgeOf({ totalTaxDueMinor, reconciliation }),
    inputTaxCheck: {
      applicable: !flatRate,
      kind: flatRate ? 'notApplicable' : inputDriftMinor === 0 ? 'match' : 'open',
      accounts: INPUT_VAT_ACCOUNTS,
      /** The deduction the tax codes carry (without typed boxes). */
      returnMinor: inputReturnMinor,
      bookedMinor: inputVatBookedMinor,
      /** Return minus books: negative when input tax was booked beside the codes and is in no Ziffer. */
      driftMinor: inputDriftMinor,
      /** Return minus books for conversion rounding in another currency: no difference, and in no `driftMinor`. */
      roundingMinor: inputRoundingMinor,
      ...(perEntry && !flatRate ? { driftByEntry: inputDriftByEntry } : {}),
    },
  };
}

// --- The bookings behind a difference -----------------------------------------------------------

export interface DifferenceRow {
  id: string;
  date: string;
  ref: string | null;
  description: string | null;
  amountMinor: number;
}

export interface LedgerDifference {
  differenceMinor: number;
  total: number;
  rows: DifferenceRow[];
  unattributedMinor: number;
  /** Only of a filed period whose kept tax differs from today's return: that difference, which no booking of the list carries. */
  keptDifferenceMinor?: number;
}

interface Drift {
  readonly applicable: boolean;
  readonly driftMinor: number;
  readonly driftByEntry?: Readonly<Record<string, number>>;
}

/**
 * The Differenz behind «Abstimmung offen» (round 4, the owner: "no dead ends"): the bookings whose movement on the VAT account the
 * form does not carry, each with its share. The shares come from the return itself (`driftByEntry`), so they sum to the difference;
 * any rest is `unattributedMinor`. Of a filed period the head figure is the KEPT form against the books; what it differs by from
 * today's return (`keptMinor`) is named of its own, before the rest is formed. Null when the two sides agree.
 */
function differenceOf(
  ctx: WorkspaceContext,
  drift: Drift | undefined,
  keptMinor: number,
  textFor: (id: string, description: string | null) => string | null,
  pageMax: number,
): LedgerDifference | null {
  if (drift === undefined || !drift.applicable || drift.driftMinor === 0) return null;
  const head = ctx.store.db.prepare('SELECT id, date, ref, description FROM journal_entry WHERE workspace_id = ? AND id = ?');
  const rows = Object.entries(drift.driftByEntry ?? {})
    .map(([id, amountMinor]) => {
      const h = head.get(ctx.workspaceId, id) as Omit<DifferenceRow, 'amountMinor'> | undefined;
      return h === undefined ? null : { ...h, description: textFor(h.id, h.description), amountMinor };
    })
    .filter((r): r is DifferenceRow => r !== null)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const attributed = rows.reduce((a, r) => a + r.amountMinor, 0);
  return {
    differenceMinor: drift.driftMinor,
    total: rows.length,
    rows: rows.slice(0, pageMax),
    unattributedMinor: drift.driftMinor - keptMinor - attributed,
    ...(keptMinor === 0 ? {} : { keptDifferenceMinor: keptMinor }),
  };
}

/** Both sides of `form`, the one that stands; `computed` is the return of today, the same object where nothing is kept. */
export function ledgerDifferences(
  ctx: WorkspaceContext,
  form: Readonly<Record<string, unknown>>,
  computed: Readonly<Record<string, unknown>>,
  textFor: (id: string, description: string | null) => string | null,
  pageMax: number,
): { difference: LedgerDifference | null; inputDifference: LedgerDifference | null } {
  const keptOver = (key: 'totalTaxDueMinor' | 'totalInputTaxMinor'): number => (form === computed ? 0 : (form[key] as number) - (computed[key] as number));
  return {
    difference: differenceOf(ctx, form['reconciliation'] as Drift | undefined, keptOver('totalTaxDueMinor'), textFor, pageMax),
    // The same rows for the input tax (V9): the bookings whose movement on 1170 or 1171 no Ziffer carries.
    inputDifference: differenceOf(ctx, form['inputTaxCheck'] as Drift | undefined, keptOver('totalInputTaxMinor'), textFor, pageMax),
  };
}
