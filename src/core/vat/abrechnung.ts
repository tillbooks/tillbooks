/**
 * A07, the MWST-Abrechnung: the ESTV VAT return as a pure read model over the journal.
 *
 * A07 NEVER POSTS (P3 by absence) and persists no return. The figures are recomputed from source on
 * every call, so they can never drift from the ledger; the only row this capability ever writes is
 * A03's `period_lock`, and it writes that through A03's own verb rather than with a statement of its
 * own.
 *
 * ## The internal model is rate-agnostic. Ziffern are a print concern.
 *
 * We read the eCH-0217 v2.0.0 XSD: `turnoverTaxRateType` is a bare `(taxRate, turnover)` pair and
 * THERE IS NO ZIFFER ANYWHERE IN THE SCHEMA. So the computation below groups by `(formLine, rate,
 * kind)` tuples and the Ziffer is a LABEL attached at the end. Two consequences worth stating: the
 * 2024 renumbering is a non-event for the XML path, and a future rate
 * needs no model change at all, only a new versioned rate row.
 *
 * ## Both Ziffer vintages stay live, and the form itself says so
 *
 * ESTV form DM_0550_03 / 01.24 prints the current AND the legacy tax-calculation block side by side,
 * as two columns headed "ab 01.01.2024" and "bis 31.12.2023":
 *
 *   Normal      303  8,1%   |  302  7,7%
 *   Reduziert   313  2,6%   |  312  2,5%
 *   Beherbergung 343 3,8%   |  342  3,7%
 *   Bezugsteuer 383         |  382
 *
 * and form DM_0536_04 / 01.24 does the same for Saldo (1. Satz 323 | 322, 2. Satz 333 | 332).
 *
 * PROVENANCE, CORRECTED against the primary source. `DM_0550_03` is NOT the periodic return, and an
 * earlier version of this docblock and of the test header said it was. Its own title line reads
 * `Jahresabstimmung (Berichtigungsabrechnung nach Art. 72 MWSTG, effektive Methode)`, under
 * `In dieser Abrechnung sind nur die Differenzen zu den bisher eingereichten Abrechnungen zu
 * deklarieren.`; the Saldo counterpart cited here is `Korrekturabrechnung (Saldosteuersatz /
 * Pauschalsteuersatz)`, `DM_0536_04 / 01.24`. (An earlier pass dismissed `DM_0553_03` as "a third
 * document again". It is not: its own PDF title is `Jahresabstimmung (Berichtigungsabrechnung nach
 * Art. 72 MWSTG, Saldosteuersatz / Pauschalsteuersatz)`, the exact Saldo counterpart of 0550_03, so
 * A05's `config.ts` citing it for 323/333 is sound. None of the three is the PERIODIC return, which
 * is the only claim that ever mattered here.) Nothing computes wrong from the mix-up, because these
 * forms carry the same Ziffern the
 * periodic return does, and that is exactly what let it survive: a citation that happens to give the
 * right answer is still one nobody can follow back.
 *
 * Fetched 2026-07-25 from `estv2.admin.ch/mwst/formulare/`, which serves the PDFs directly. The
 * `www.estv.admin.ch/dam/...` mirrors 502 and the fedlex form pages are JS-gated, which is where
 * earlier passes stalled.
 *
 * That the two vintages both stay live is not an inference from the form id: a Berichtigungsabrechnung
 * under Art. 72 for a closed pre-2024 period declares on the legacy numbers, so both sets must stay
 * addressable indefinitely. The vintage is chosen by the PERIOD BEING REPORTED and, per line, by the
 * SUPPLY DATE, never by today's date, and the selection itself is not reimplemented here: it is
 * `resolveTax`'s existing era mapping (P6, the single branch point).
 *
 * ## The franc figure is READ from the books, never recomputed by multiplication
 *
 * An MWST-Abrechnung is filed in francs (MWSTV Art. 45). The VAT trace on a journal line
 * (`tax_base_minor` / `tax_amount_minor`) stays in the TRANSACTION currency by design, while
 * `base_debit_minor` / `base_credit_minor` hold what the books are actually kept in. For a
 * base-currency entry the two are the same integer and the trace IS the franc figure. For a foreign
 * one they are not, and the franc tax is taken from the BOOKED movement on the VAT account rather
 * than from `taxAmount * rate`: `applyFx` rounds once per side on the side TOTAL and allocates back
 * by largest remainder, so a per-figure product is a second opinion about the ledger's rounding that
 * is free to disagree, and on a real two-rate EUR invoice it does, by a Rappen
 * (test/sales/document-base-vat.test.mjs posts the witness). A read model that disagrees with the
 * books is worse than one that stays silent.
 *
 * ## The 2200 reconciliation is a DRIFT CHECK on the TOTAL, and it proves less than it looks
 *
 * The 2200 rows carry no `tax_code`, deliberately: the tag rides the BASE line whose booked amount
 * is the tax base, because a tax amount is not recoverable back to a base (applyVat.ts states the
 * convention and A02's post-boundary gate enforces it). So 2200 cannot be attributed to a Ziffer and
 * cannot be the per-line source. It is still the right thing to compare the TOTAL against.
 *
 * WHAT IT CATCHES: a 2200 movement that no tagged line explains. A manual journal posted straight at
 * the liability account with no tax code moves the account without moving any Ziffer, and that is a
 * real and ordinary defect. Under Saldo the flat-rate figure is unrelated to 2200 by construction
 * (Art. 37), so the check reports itself not applicable rather than failing.
 *
 * WHAT IT CANNOT CATCH, stated plainly because this docblock used to oversell it. Under effektiv the
 * comparison is close to an arithmetic IDENTITY: the allocation below distributes each entry's own
 * booked 2200 movement over that entry's tagged lines, so the parts sum to the booked total BY
 * CONSTRUCTION. Everything internal to that distribution is invisible to it. All four of these were
 * real defects in this file, and every one of them returned `reconciled: true`:
 *
 *   - a Ziffer rendered TWICE, so a consumer keying by Ziffer saw half the Vorsteuer;
 *   - two rate VINTAGES merged into one line, so a Ziffer declared a turnover its own rate does not
 *     produce (ESTV cross-foots exactly that);
 *   - a SIGN inverted between two lines of one entry, tax declared positive on negative turnover;
 *   - a Saldosteuersatz applied to a period whose ESTV ladder never offered it.
 *
 * A green reconciliation is evidence about the total and about nothing else. The per-Ziffer
 * assertions in test/vat/abrechnung.test.mjs are what carry the rest, and they read the figures back
 * out of SQLite rather than comparing the return against the fixture that produced it.
 */

import type { WorkspaceContext } from '../context.js';
import { ok, err } from '../result.js';
import type { Result } from '../result.js';
import { formLineOn, resolveTax } from './resolveTax.js';
import { effectiveRateBp } from './applyVat.js';
import { isValidRateDate, saldoLadderOn, vatRatesOn } from './rateEras.js';
import {
  electedDeclarationBasis,
  generationsGoverning,
  methodOn,
  methodsGoverning,
  saldoDeclarationRegimeForPeriod,
  SALDO_PER_POSITION_LAST_DAY,
} from './saldoGenerations.js';
// A03's lock verb, imported from the LEAF module rather than from `../ledger/index.js`. The index
// re-exports `postEntry`, which imports `computeLineTax` from this package, so importing the index
// here would close a cycle. `ledger/periods.ts` imports nothing from `core/vat`, so this edge is
// one-directional and stays that way.
import { lockPeriodSealed } from '../ledger/periods.js';
import { compareWithLedger, type BookedVat } from './comparison.js';
import { countedIn, countingDayOf, listedPeriod, listedYear, returnOutsideDuty, type ListedPeriod } from './dutyWindow.js';
import { linesOutsideTotals } from './outsideTotals.js';
import { openLinesRefusal } from './across/frame.js';
import { MARK_GATES, stoppedBy } from './gates.js';
import { taxedByFlatRate } from './flatRate.js';
import { NO_ACTIVITY, generationOfPeriod, saldoPlaces, saldoTaxOf, type SaldoShare } from './saldoLine.js';
import { reversalMethodFindings, vatDays } from './reversalDay.js';
import { settlementVatFindings } from '../settlement/vatFindings.js';
import { bookDayOf, bookThisYear, bookToday } from '../time/day.js';
import { registrationQuestion } from './registration.js';
import { appendKeptReturn, keptOutcomeOf, keptRowsOf, outcomeOrFailed } from './keptReturn.js';
import type { KeptFigures, SealOrigin } from './keptReturn.js';
import { getSetting } from '../settings/settings.js';
import { vatDueState, vatFilingDueDate } from './dueDate.js';
import { vatDueDateFor } from './dueRule.js';
import type { VatDueState } from './dueDate.js';
import { currentExtensions } from './dueExtension.js';
import { returnHashOf } from '../checklists/hash.js';
import {
  isVatReductionsLine,
  keptReductionsLine,
  reductionLineIds,
  reductionsLineByMonth,
  VAT_REDUCTIONS_LINES,
  vatReductionsLineOf,
  type VatReductionsLine,
} from './reductionsLine.js';
import type { VatDueExtension } from './dueExtension.js';
import { vatPeriodRecordId } from './periodRecordSchema.js';
import { recordFilingRhythm } from './filingRhythm.js';
import {
  MWST_FIRST_YEAR,
  VAT_PERIOD_LABEL_EXPECTED,
  YEAR_RE,
  describeBoundaries,
  describeFilingPeriods,
  isMwstYear,
  monthsOfVatPeriod,
  stubsTouching,
} from './filingCalendar.js';
import type { VatPeriod } from './filingCalendar.js';
export { MWST_FIRST_YEAR, describeBoundaries, describeFilingPeriods, filingPeriodLabelOf, filingPeriodsOfYear, isMwstYear, listedPeriodOf, monthsOfVatPeriod, stubsTouching } from './filingCalendar.js';
export type { FilingPeriod, MethodBoundary, SwitchYearStub, VatPeriod } from './filingCalendar.js';
import type { VatFilingRhythmInput } from './filingRhythm.js';
import { BOXES_IN_200, VAT_ENTERED_BOXES_KEY, addVatBox, boxSign, boxSums, enterableBoxes, enteredBoxesOf, removeVatBox } from './boxEntries.js';
import type { BoxPeriod, VatBoxAddInput } from './boxEntries.js';
import { applySavedView } from '../customization/views.js';
import { IS_HEAD } from '../files/head.js';

/**
 * The output VAT account (Umsatzsteuer) and the two Vorsteuer accounts, by KMU number.
 * EXPORTED as A07's single source: G11's `vat_balance_at_cutover` control reads these rather than
 * restating the numbers, which is also what keeps G10's locale fence honest (no Swiss account
 * number may live under `src/core/migration/` outside the ch locale pack).
 */
export const OUTPUT_VAT_ACCOUNT = '2200';
export const INPUT_VAT_ACCOUNTS: readonly string[] = ['1170', '1171'];

const ISO_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The ESTV Ziffer labels, VERBATIM from the forms. de-CH: real umlauts, no sharp-s.
 *
 * SOURCES, fetched and text-extracted 2026-07-25:
 *   `DM_0550_03 / 01.24` (effektiv), estv2.admin.ch/mwst/formulare/mwst-form-0550-03-2024-de.pdf
 *   `DM_0536_04 / 01.24` (Saldo/Pauschal), estv2.admin.ch/mwst/formulare/mwst-form-0536-04-2024-de.pdf
 *
 * PROVENANCE, CORRECTED. These are NOT the periodic returns, and this file used to say they were.
 * 0550 is headed `Jahresabstimmung (Berichtigungsabrechnung nach Art. 72 MWSTG, effektive Methode)`
 * and carries `In dieser Abrechnung sind nur die Differenzen zu den bisher eingereichten
 * Abrechnungen zu deklarieren.`; 0536 is `Korrekturabrechnung (Saldosteuersatz /
 * Pauschalsteuersatz)`. The Ziffern are the same set the periodic return uses, so nothing computed
 * wrong, which is exactly what let the mis-citation survive. The `www.estv.admin.ch/dam/...` mirrors
 * of both 502, and the periodic-form pages are JS-gated; `estv2.admin.ch` serves them directly.
 *
 * THE TWO FORMS DO NOT AGREE ON EVERY LABEL, so there are two maps. Ziffer 200 gains `inkl. optierte
 * Leistungen` under effektiv, 280 gains `Ankaufspreise Margenbesteuerung`, 205 exists only under
 * effektiv, and 479 is a DIFFERENT FIGURE on each: `Total Ziff. 400 bis 420` (the Vorsteuer total)
 * under effektiv, `Total Ziff. 470 bis 471` (Steueranrechnung) under Saldo, where the form carries
 * no Vorsteuer total at all (Art. 37). Rendering one form's wording on the other is a small lie
 * printed beside a figure a person signs, so `formLineLabel` picks by method.
 *
 * The two exceptions to "verbatim", both stated rather than silently normalised:
 *   - 399 reads `Total geschuldete Steuer (Ziff. 302 bis 383)` on 0550 and `(Ziff. 322 bis 383)` on
 *     0536. The parenthetical is dropped, because it names the range of the form it came from.
 *   - the per-rate lines (302/303/312/313/342/343/322/323/332/333) carry no sentence on the form at
 *     all: the rate lives in a column header (`ab 01.01.2024` / `bis 31.12.2023`) and the row is
 *     labelled `Normal` / `Reduziert` / `Beherbergung` / `1. Satz` / `2. Satz`. The labels below
 *     fold the column into the row, which is what a single-column read model needs.
 *
 * THESE MAPS ARE THE FORM, NOT THE ENGINE'S OUTPUT, and the two are deliberately different sizes.
 * `computeVatReturn` can currently produce 200 / 220 / 221 / 230 / 235 / 289 / 299 (235 only under
 * `vat.reductions_line` = `own_line`, `reductionsLine.ts`), the per-rate output pairs, the Bezugsteuer
 * and Saldo pairs, 400 and 405. The rest are on the paper form and unreachable from a journal line;
 * since US-A07.17 a person enters them (`boxEntries.ts`): 205 needs an Art. 22 option flag no tax code carries (221 is reachable since
 * D232 S3a through `AUSLAND0`, a `zero` code on form line 221), 225 needs the Meldeverfahren, 280 needs
 * Margenbesteuerung, 410/415/420 are PERIOD-LEVEL Vorsteuer
 * corrections that no per-line P6 result can express (A05's own header says so), 470/471 are
 * Steueranrechnungen claimed on separate ESTV forms, and 900/910 are non-consideration cash flows
 * the ledger does not tag.
 *
 * They are KEPT rather than pruned, because a GUI rendering the real form needs every box labelled
 * even where TILL contributes nothing to it, and a filer looking at an empty 415 has learned
 * something true. Pruning would turn "TILL cannot compute this line" into "this line does not
 * exist". The distinction is documented here rather than encoded, since nothing branches on a label.
 */
export const ESTV_FORM_LINE_LABELS: Readonly<Record<string, string>> = {
  '200': 'Total der vereinbarten bzw. vereinnahmten Entgelte, inkl. optierte Leistungen, Entgelte aus Übertragungen im Meldeverfahren sowie aus Leistungen im Ausland (weltweiter Umsatz)',
  '205': 'In Ziffer 200 enthaltene Entgelte aus von der Steuer ausgenommenen Leistungen (Art. 21), für welche nach Art. 22 optiert wird',
  '220': 'Von der Steuer befreite Leistungen (u.a. Exporte, Art. 23), von der Steuer befreite Leistungen an begünstigte Einrichtungen und Personen (Art. 107 Abs. 1 Bst. a)',
  '221': 'Leistungen im Ausland (Ort der Leistung im Ausland)',
  '225': 'Übertragung im Meldeverfahren (Art. 38, bitte zusätzlich Form. 764 einreichen)',
  '230': 'Von der Steuer ausgenommene Inlandleistungen (Art. 21), für die nicht nach Art. 22 optiert wird',
  '235': 'Entgeltsminderungen wie Skonti, Rabatte usw.',
  '280': 'Diverses (z.B. Wert des Bodens, Ankaufspreise Margenbesteuerung)',
  '289': 'Total Ziff. 220 bis 280',
  '299': 'Steuerbarer Gesamtumsatz (Ziff. 200 abzüglich Ziff. 289)',
  '302': 'Normal 7,7% (bis 31.12.2023)',
  '303': 'Normal 8,1% (ab 01.01.2024)',
  '312': 'Reduziert 2,5% (bis 31.12.2023)',
  '313': 'Reduziert 2,6% (ab 01.01.2024)',
  '342': 'Beherbergung 3,7% (bis 31.12.2023)',
  '343': 'Beherbergung 3,8% (ab 01.01.2024)',
  '382': 'Bezugsteuer (bis 31.12.2023)',
  '383': 'Bezugsteuer (ab 01.01.2024)',
  // The Saldo Ziffern. 322/323 are the two rate ERAS and, from 01.01.2025, the only two the form has:
  // MWST-Info 12 Ziff. 18.1.4 labels them "Leistungen bis 31.12.2023" and "Leistungen ab 01.01.2024"
  // with no "(1. Satz)" qualifier, because every approved Saldosteuersatz declares on them and the
  // split lives in the Beiblatt. 332/333 are the abolished 2. Satz rows of the pre-2025 form, kept
  // addressable because a Berichtigungsabrechnung for such a period still declares on them (A07 §3.1a).
  '322': 'Saldosteuersatz Leistungen bis 31.12.2023',
  '323': 'Saldosteuersatz Leistungen ab 01.01.2024',
  '332': 'Saldosteuersatz 2. Satz, Leistungen bis 31.12.2023 (Formular bis 31.12.2024)',
  '333': 'Saldosteuersatz 2. Satz, Leistungen ab 01.01.2024 (Formular bis 31.12.2024)',
  '399': 'Total geschuldete Steuer',
  '400': 'Vorsteuer auf Material- und Dienstleistungsaufwand',
  '405': 'Vorsteuer auf Investitionen und übrigem Betriebsaufwand',
  '410': 'Einlageentsteuerung (Art. 32, bitte detaillierte Aufstellung beilegen)',
  '415': 'Vorsteuerkorrekturen: gemischte Verwendung (Art. 30), Eigenverbrauch (Art. 31)',
  '420': 'Vorsteuerkürzungen: Nicht-Entgelte wie Subventionen, Tourismusabgaben (Art. 33 Abs. 2)',
  '479': 'Total Ziff. 400 bis 420',
  '500': 'Zu bezahlender Betrag',
  '510': 'Guthaben der steuerpflichtigen Person',
  '900': 'Andere Mittelflüsse (Art. 18 Abs. 2): Subventionen, durch Kurvereine eingenommene Tourismusabgaben, Entsorgungs- und Wasserwerkbeiträge (Bst. a-c)',
  '910': 'Andere Mittelflüsse (Art. 18 Abs. 2): Spenden, Dividenden, Schadenersatz usw. (Bst. d-l)',
};

/**
 * The lines the SALDO form words differently, or carries and the effektiv form does not. Everything
 * absent here is identical on both, so this is an override layer rather than a second full copy: a
 * second copy would drift, and a drifted label on a tax form is exactly what F8 was about.
 */
export const ESTV_FORM_LINE_LABELS_SALDO: Readonly<Record<string, string>> = {
  '200': 'Total der vereinbarten bzw. vereinnahmten Entgelte, inkl. Entgelte aus Übertragungen im Meldeverfahren sowie aus Leistungen im Ausland (weltweiter Umsatz)',
  '280': 'Diverses (z.B. Wert des Bodens)',
  '470': 'Steueranrechnung gemäss Formular Nr. 1050',
  '471': 'Steueranrechnung gemäss Formular Nr. 1055, 1056',
  // NOT the Vorsteuer total. The Saldo form has none (Art. 37); this 479 is the Steueranrechnung.
  // From 01.01.2025 (MWST-Info 12 Ziff. 18.1.4): no input tax, a tax charged on top.
  '415': 'Korrekturen bei der Übernahme im Meldeverfahren (Art. 38) und beim Wechsel der Abrechnungsmethode (Art. 81 Abs. 5 Bst. a)',
  '479': 'Total Ziff. 470 bis 471',
};

/** The label for a Ziffer under the method being filed, or the bare code when the form has none. */
export function formLineLabel(code: string, saldo: boolean): string {
  if (saldo) {
    const override = ESTV_FORM_LINE_LABELS_SALDO[code];
    if (override !== undefined) return override;
  }
  return ESTV_FORM_LINE_LABELS[code] ?? code;
}

/** One line of the rendered return. `entryIds` is the drill-down (P5). */
export interface VatReturnLine {
  /** The ESTV Ziffer. */
  code: string;
  label: string;
  /** The Leistungen / Umsatz column, integer Rappen in the BASE currency. */
  baseMinor: number;
  /** The Steuer column, integer Rappen in the BASE currency. */
  taxMinor: number;
  /** The statutory rate in basis points, or null for a turnover-only line. */
  rateBp: number | null;
  /** The `tax_code.kind` the line aggregates, or null for a derived total. */
  kind: string | null;
  entryIds: string[];
  /**
   * Only when asked (`perEntry`, the MWST screen's drill, 12.12.2026): each booking's own share of the line, the
   * same figures `accumulate` summed. The turnover lines (200 to 299) carry each booking's turnover share with
   * tax 0, summed by the same additions as their totals (round 4, 12.12.2026: a total Ziffer's drill summed to
   * 0.00). A booking the line carries without a share of its own (the Saldo Abs. 6 line) is absent. Never on the
   * `vat_return` payload, so its hash is unchanged.
   */
  entryFigures?: Record<string, { baseMinor: number; taxMinor: number }>;
}

export interface ComputeVatReturnInput {
  periodStart: string;
  periodEnd: string;
  /** Internal: attach `entryFigures` to each line (the drill of `vat_period_checks`). Not a verb input. */
  perEntry?: boolean;
  /** Internal: return `bookingLines`, every booked line with its Ziffer (`vat_bookings_export`). Not a verb input. */
  perLine?: boolean;
  /** Internal: the return as it would read with its reductions shown this way, whatever the setting or a filing says. Not a verb input. */
  reductionsLine?: VatReductionsLine;
}

/**
 * One booked line's share of one Ziffer (`perLine`, A07 US-A07.14), noted by the pass that sums the Ziffer, so the shares
 * of a Ziffer add up to it. A line stands once per Ziffer it reports on (200 and 303; the Bezugsteuer in 383 and 400).
 */
export interface VatBookingLine {
  code: string;
  entryId: string;
  accountNumber: string;
  accountName: string;
  taxCode: string;
  supplyDate: string;
  /** Null on a line without a rate of its own (200, 220, 221, 230). */
  rateBp: number | null;
  baseMinor: number;
  /** Null where the form knows no tax per booking: the turnover Ziffern, and the Saldo Ziffern (one rounding per period). */
  taxMinor: number | null;
}

interface TaggedRow {
  entry_id: string;
  line_id: string;
  /**
   * The account the tagged line books to: under Saldo, the ERTRAGSKONTO that carries the turnover.
   *
   * It is on the tagged line and not somewhere else because of a convention A02's post-boundary gate
   * already enforces: the tax code rides the BASE line whose booked amount is the tax base, never the
   * 2200 line, since a tax amount is not recoverable back to a base. So the line that says how much
   * turnover there was is also the line that says which account it landed on, and MWSTV Art. 84
   * Abs. 3's "separat verbuchen" is discharged by the chart rather than by a second tag.
   */
  account_id: string;
  account_number: string;
  account_name: string;
  date: string;
  /** The Leistungsdatum stamped on the line, or null when the entry date governs. */
  supply_date: string | null;
  /** The day a reversal undoes (`journal_entry.reversed_day`), and the entry it undoes: `reversalDay.ts`. */
  reversed_day: string | null;
  reverses_entry_id: string | null;
  currency: string;
  /** The rate the entry was converted with, null in the book's own currency. */
  fx_rate: string | null;
  tax_code: string;
  tax_base_minor: number | null;
  tax_amount_minor: number | null;
  base_debit_minor: number;
  base_credit_minor: number;
  debit_minor: number;
  credit_minor: number;
}

/**
 * An accumulator for ONE Ziffer.
 *
 * THE ZIFFER IS THE KEY, and nothing else may join it. A form line is a BOX on a paper return: the
 * ESTV receives one figure per Ziffer, so a return that renders the same Ziffer twice is not a
 * detailed return, it is an ambiguous one. Every consumer resolves a Ziffer by `.find()` (the GUI
 * form-line table, the drill-down, this repo's own `ziff()` test helper), so the second occurrence
 * is simply invisible and its money silently leaves the form.
 *
 * The bucket used to key on `(code, rate, kind)`, which reads like extra fidelity and is actually
 * the defect: two different kinds legitimately report on ONE Ziffer. Ordinary Vorsteuer (`input`,
 * stored rate 0) and the deduction leg of Bezugsteuer (`reverse_charge`, rate 810) both claim on
 * Ziffer 400, because the form gives the Bezugsteuer deduction no line of its own. They landed in
 * separate buckets, both rendered, and a consumer keying by Ziffer under-reported Vorsteuer by the
 * whole Bezugsteuer leg while Ziffer 479 (the total) still read correctly: a return whose parts do
 * not add up to its own total.
 *
 * `rateBp` and `kind` survive as REPORTED METADATA rather than as identity: a single contributing
 * value is reported, a mixture reports null. Null is the honest answer for a box that aggregates
 * two rates, and it is the same null the derived turnover lines already carry.
 */
interface Bucket {
  code: string;
  baseMinor: number;
  taxMinor: number;
  /** Every rate that contributed, so the rendered line names one only when it is unambiguous. */
  rateBps: Set<number>;
  /** Every `tax_code.kind` that contributed, same rule. */
  kinds: Set<string>;
  entryIds: Set<string>;
  /** Each booking's share of the box (the drill's Betrag and Steuer per booking). */
  perEntry: Map<string, { baseMinor: number; taxMinor: number }>;
}

function bucketOf(map: Map<string, Bucket>, code: string): Bucket {
  let b = map.get(code);
  if (b === undefined) {
    b = { code, baseMinor: 0, taxMinor: 0, rateBps: new Set(), kinds: new Set(), entryIds: new Set(), perEntry: new Map() };
    map.set(code, b);
  }
  return b;
}

/** Add one resolved line's figures to its Ziffer. */
function accumulate(b: Bucket, rateBp: number, kind: string, baseMinor: number, taxMinor: number, entryId: string): void {
  b.baseMinor += baseMinor;
  b.taxMinor += taxMinor;
  b.rateBps.add(rateBp);
  b.kinds.add(kind);
  b.entryIds.add(entryId);
  const own = b.perEntry.get(entryId) ?? { baseMinor: 0, taxMinor: 0 };
  b.perEntry.set(entryId, { baseMinor: own.baseMinor + baseMinor, taxMinor: own.taxMinor + taxMinor });
}

/** The single contributing value, or null when the box aggregates more than one. */
function soleOf<T>(values: Set<T>): T | null {
  return values.size === 1 ? ([...values][0] as T) : null;
}

/**
 * The base-currency VAT movement each entry actually booked, keyed by entry id.
 *
 * Output side is the net CREDIT on 2200; input side is the net DEBIT on 1170/1171. Both are read as
 * credits-net-of-debits (output) and debits-net-of-credits (input) so a reversal, which mirrors the
 * entry with every leg flipped, subtracts rather than adding a second time with the wrong sign.
 *
 * A38 (D129 leg 2): `source='vat_settlement'` entries and their reversals are EXCLUDED BY NAME. The
 * year-end MWST-Saldierung transfers a filed period's 2200 / 1170 / 1171 balances to 2201, dated the
 * period end, and it is admitted over the filing lock precisely because it cannot move a filed figure:
 * this read is what makes that a fact rather than a promise. Without the exclusion a settled quarter's
 * booked 2200 movement would read zero, `driftMinor` would equal the whole Ziffer 399, and the bridge
 * (`bridge.ts`, fed from the same figure) would flip from "stimmt überein" to "ungeklärt" on a period
 * a human already filed. `test/accruals/a38-vat-settlement.test.mjs` computes the return before and
 * after four settlements and asserts byte equality. The reversal clause is one subquery rather than a
 * join on the target's source so an unrelated reversal keeps subtracting as before.
 */
function bookedVatByEntry(
  ctx: WorkspaceContext,
  periodStart: string,
  periodEnd: string,
): Map<string, BookedVat> {
  const counted = countedIn(ctx, 'e', periodStart, periodEnd);
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id AS entry_id,
              COALESCE(SUM(CASE WHEN a.number = ?
                                THEN l.base_credit_minor - l.base_debit_minor ELSE 0 END), 0) AS output_minor,
              COALESCE(SUM(CASE WHEN a.number IN (?, ?)
                                THEN l.base_debit_minor - l.base_credit_minor ELSE 0 END), 0) AS input_minor
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id
        WHERE e.workspace_id = ? AND e.status = 'posted' AND ${counted.sql}
          AND e.source <> 'vat_settlement'
          AND NOT (e.source = 'reversal' AND e.reverses_entry_id IN
                   (SELECT id FROM journal_entry WHERE workspace_id = ? AND source = 'vat_settlement'))
        GROUP BY e.id`,
    )
    .all(
      OUTPUT_VAT_ACCOUNT,
      INPUT_VAT_ACCOUNTS[0],
      INPUT_VAT_ACCOUNTS[1],
      ctx.workspaceId,
      ...counted.params,
      ctx.workspaceId,
    ) as { entry_id: string; output_minor: number; input_minor: number }[];

  const map = new Map<string, BookedVat>();
  for (const r of rows) map.set(r.entry_id, { output: r.output_minor, input: r.input_minor });
  return map;
}

/**
 * Split `total` over `weights` by LARGEST REMAINDER, so the parts sum to `total` exactly.
 *
 * This is the same allocation `applyFx` uses when it pushes a once-rounded side total back over the
 * lines, and it is used for the same reason: the whole must equal the booked figure, and the only
 * question is which line absorbs the odd Rappen. With a single weight it is the identity, which is
 * the overwhelmingly common case (one tagged line per side per entry).
 *
 * THE WEIGHTS ARE SIGNED, and that is load-bearing rather than incidental. The call sites used to
 * pass `Math.abs(txTax)`, which is total-preserving (the parts still sum to `total`) and therefore
 * invisible to every total-level check, including the 2200 reconciliation. On an entry carrying tax
 * of BOTH signs, a sale beside a rebate line at another rate, it splits the NET booked total over
 * ABSOLUTE weights: measured, a CHF 10'000 sale at 8.1% next to a CHF -3'000 rebate at 2.6% put
 * 66'770 on Ziffer 303 instead of 81'000, and put +6'430 of tax on Ziffer 313 against NEGATIVE
 * turnover. Two wrong signable figures whose sum is right.
 *
 * With signed weights the exact parts are `total * w_i / sum(w)`, which for a base-currency entry
 * (where the booked total IS the trace total) is the identity per line, sign included, and for a
 * foreign one is the ledger's own once-rounded figure spread the same way `applyFx` spread it.
 * `Math.floor` on a negative exact still yields a fraction in [0, 1), so the remainder stays
 * non-negative and the distribution loop is unchanged.
 *
 * When the weights cancel exactly (`sum === 0`) there is no proportion to allocate by, and every part here is zero:
 * `francTaxPerLine` catches that case, and one that nearly cancels.
 */
function allocateByLargestRemainder(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (sum === 0) return weights.map(() => 0);
  const exact = weights.map((w) => (total * w) / sum);
  const floors = exact.map((x) => Math.floor(x));
  let remainder = total - floors.reduce((a, b) => a + b, 0);
  const order = exact
    .map((x, i) => ({ i, frac: x - Math.floor(x) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);
  const out = floors.slice();
  for (const { i } of order) {
    if (remainder <= 0) break;
    out[i] = (out[i] as number) + 1;
    remainder -= 1;
  }
  return out;
}

/**
 * The franc tax of one side of an entry, line by line: `lines` are its tagged lines on that side, `total` what it booked, and
 * `placeOf` the place on the return where a line's figure ends up.
 *
 * Lines of both signs need a look of their own. A correction that moves a bill from one code to another holds -81.00 and +81.00:
 * the two cancel, so a share of their sum says nothing, and Ziffer 400 kept what belongs on 405. Each line's own tax at the rate
 * of the entry is known without that sum. The shares stand wherever they agree with it, place by place (in another currency to
 * the Rappen of rounding), so an entry that was right keeps its figures and the bookings behind them.
 */
function francTaxPerLine(total: number, lines: readonly { row: TaggedRow; txTax: number }[], placeOf: (line: number) => string): number[] {
  const weights = lines.map((l) => l.txTax);
  const shared = allocateByLargestRemainder(total, weights);
  if (!weights.some((w) => w < 0) || !weights.some((w) => w > 0)) return shared;

  // The rate on the row, never base over amount of the line: on a line of 0.01 that quotient is 1 in every currency.
  const own = lines.map(({ row, txTax }) => txTax * Number(row.fx_rate ?? 1));
  const slack = own.some((x, i) => x !== weights[i]) ? 1 : 0;
  const off = new Map<string, number>();
  shared.forEach((part, i) => off.set(placeOf(i), (off.get(placeOf(i)) ?? 0) + part - (own[i] as number)));
  if ([...off.values()].every((d) => Math.abs(d) <= slack)) return shared;

  // Half a Rappen goes away from zero on both signs, as the ledger rounds a debit and a credit alike.
  const parts = own.map((x) => Math.sign(x) * Math.round(Math.abs(x)));
  const rest = total - parts.reduce((x, y) => x + y, 0);
  // In the book's own currency nothing is rounded; in another one each line can be off by a Rappen. A larger rest is VAT booked
  // beside the codes: then the shares stand as they did.
  if (Math.abs(rest) > slack * parts.length) return shared;
  const step = Math.sign(rest);
  const closest = own.map((x, i) => ({ i, away: (parts[i] as number) + step - x })).sort((x, y) => step * (x.away - y.away) || x.i - y.i);
  for (const { i } of closest.slice(0, Math.abs(rest))) parts[i] = (parts[i] as number) + step;
  return parts;
}

/**
 * The MWST-Abrechnung for a period. Pure: reads the journal, writes nothing.
 *
 * `periodStart`/`periodEnd` are inclusive ISO days. The method (effektiv/saldo) and timing
 * (ist/soll) come from A05 config and are never parameters here: MWSTG Art. 37/39 make them a
 * property of the taxable person, not of the return.
 */
export function computeVatReturn(ctx: WorkspaceContext, input: ComputeVatReturnInput): Result {
  const { periodStart, periodEnd } = input ?? ({} as ComputeVatReturnInput);
  // A malformed date is a structured rejection, never a silently coerced range: a coerced period
  // picks the wrong Ziffer vintage and the wrong set of entries without telling anyone.
  if (typeof periodStart !== 'string' || !ISO_DAY_RE.test(periodStart) || !isValidRateDate(periodStart)) {
    return err('invalid_input', { field: 'periodStart', expected: 'YYYY-MM-DD' });
  }
  if (typeof periodEnd !== 'string' || !ISO_DAY_RE.test(periodEnd) || !isValidRateDate(periodEnd)) {
    return err('invalid_input', { field: 'periodEnd', expected: 'YYYY-MM-DD' });
  }
  if (periodEnd < periodStart) {
    return err('invalid_period', { periodStart, periodEnd, reason: 'periodEnd precedes periodStart' });
  }

  // THE METHOD THAT GOVERNED THE PERIOD, not the one configured today.
  //
  // MWSTG Art. 37 Abs. 4 lets a filer leave the Saldosteuersatzmethode at the start of a
  // Steuerperiode ("Wechsel sind jeweils auf Beginn einer Steuerperiode möglich"). Read off the
  // workspace row, as this did until F11, every earlier Saldo period silently recomputed under the
  // new regime: measured on a one-supply book, a filed CHF 67.02 became CHF 81.00, on a different
  // Ziffer, with nothing refusing, warning or recording which figure had been filed. On a real book
  // the error runs the other way and is unbounded, because effektiv deducts input tax and Saldo does
  // not.
  //
  // It also decides which of the two branches below runs at all, which is why versioning the RATES
  // and leaving the method undated preserved the approval history and made it unreachable.
  const eras = methodsGoverning(ctx, periodStart, periodEnd);
  if (eras.length > 1) {
    // No single figure is correct for a period spanning two tax regimes, and picking an end would
    // produce a signable one. The two halves are each filable on their own.
    return err('period_straddles_method_change', {
      periodStart,
      periodEnd,
      methods: eras.map((e) => ({
        method: e.method,
        timing: e.timing,
        validFrom: e.validFrom,
        validTo: e.validTo,
      })),
      reason:
        'The Abrechnungsmethode changed inside this period, and the two halves are computed under different tax regimes (MWSTG Art. 36/37).',
      hint: `File the part up to ${eras[0]!.validTo ?? periodEnd} and the part from the day after as separate periods. An ordinary method change takes effect at the start of a Steuerperiode (MWSTG Art. 37 Abs. 4); a switch from Saldo to effektiv on the day the ESTV adjusts a Saldosteuersatz (MWSTV Art. 81 Abs. 2) can fall inside a quarter or half-year, and vat_periods then lists that year's filing periods and stubs.`,
    });
  }
  const era = eras[0]!;
  const method = era.method;
  const timing = era.timing;
  // P9: an unconfigured workspace gets the SAME code the GUI's banner-CTA and `resolveTax` branch
  // on, so the agent and the human share one code path into A05's setup.
  if (method !== 'effektiv' && !taxedByFlatRate(method)) {
    return returnOutsideDuty(ctx, periodStart, periodEnd) ?? err('needs_vat_config', { method });
  }

  // IST TIMING IS NOT IMPLEMENTED, AND SAYS SO.
  //
  // Under vereinnahmte Entgelte (MWSTG Art. 39 Abs. 2) a supply enters the period it was PAID in,
  // not the period it was invoiced in, so the selection below (which keys on the entry date) is the
  // Soll rule and computes a figure an Ist filer must not file. A14 stores the seam this needs,
  // `payment_allocation.recognized_at` with its own `tax_base_minor` / `tax_amount_minor`, but the
  // allocation names a DOCUMENT rather than a tax code, so attributing it to a Ziffer still needs a
  // per-code split for documents carrying more than one rate.
  //
  // Returning the Soll figures here would hand an Ist filer a wrong return that looks right, which
  // on this path is the worst available outcome: it is a number they would sign. So the verb
  // refuses and names what is missing.
  if (timing === 'ist') {
    return err('unsupported', {
      timing: 'ist',
      reason: 'ist_timing_not_implemented',
      hint: 'Vereinnahmte Entgelte (MWSTG Art. 39 Abs. 2) recognise VAT on payment. A07 currently computes the vereinbarte (Soll) basis only.',
    });
  }

  const saldo = taxedByFlatRate(method);

  // The Ziffer vintage of the period being reported, used for the report-level label and for the
  // Saldo lines (whose Ziffer comes from A05 config rather than from a per-line tax code).
  const periodEra = vatRatesOn(periodStart);
  const vintage = periodEra !== null && periodEra.effectiveFrom >= '2024-01-01' ? 'current' : 'legacy';
  const eraDigit = vintage === 'current' ? '3' : '2';

  // §H-TENANT on every read: the workspace is on the ENTRY, which is the row that carries it.
  const counted = countedIn(ctx, 'e', periodStart, periodEnd);
  const rows = ctx.store.db
    .prepare(
      `SELECT e.id AS entry_id, l.id AS line_id, e.date AS date, l.supply_date AS supply_date, e.reversed_day, e.reverses_entry_id,
              l.currency AS currency, l.fx_rate, l.tax_code AS tax_code,
              l.account_id AS account_id, a.number AS account_number, a.name AS account_name,
              l.tax_base_minor, l.tax_amount_minor, l.base_debit_minor, l.base_credit_minor,
              l.debit_minor, l.credit_minor
         FROM journal_entry e
         JOIN journal_line l ON l.entry_id = e.id
         JOIN account a ON a.id = l.account_id AND a.workspace_id = e.workspace_id
        WHERE e.workspace_id = ? AND e.status = 'posted'
          AND ${counted.sql} AND l.tax_code IS NOT NULL
        ORDER BY e.date, e.id`,
    )
    .all(ctx.workspaceId, ...counted.params) as TaggedRow[];

  const booked = bookedVatByEntry(ctx, periodStart, periodEnd);

  // --- Franc tax per tagged line -------------------------------------------------------------
  //
  // Group the tagged lines by entry and side, then hand each side the base-currency figure the
  // entry actually booked on its VAT account. For a base-currency entry that figure equals the sum
  // of the transaction traces and the allocation is the identity; for a foreign one it is the
  // ledger's own converted, once-rounded number, which is the figure a return is filed on.
  interface Resolved {
    row: TaggedRow;
    /** The day it reports on (`vatDays`). */
    day: string;
    kind: string;
    formLine: string | null;
    rateBp: number;
    deductible: boolean;
    /** Signed transaction tax on the line's natural side. */
    txTax: number;
    /** Signed base-currency turnover (the Leistungen column) for this line. */
    baseTurnover: number;
    /** Signed base-currency tax, filled by the allocation below. */
    francTax: number;
  }

  const everyRow: Resolved[] = [];
  const days = vatDays(ctx);
  for (const row of rows) {
    // THE SUPPLY DATE GOVERNS THE ZIFFER VINTAGE, and it is READ, not assumed.
    //
    // A06 §3 prices a line at the rate in force on the LEISTUNGSDATUM, and `journal_line.supply_date`
    // now stores the date it priced at. A07 resolves the Ziffer from that same date, so the two
    // halves of a straddle agree: a supply dated 20.12.2023 invoiced 15.01.2024 carries tax computed
    // at 7.7% and reports on the legacy Ziffer 302, inside a 2024 return, which is exactly what the
    // ESTV form's two side-by-side columns ("ab 01.01.2024" / "bis 31.12.2023") are FOR.
    //
    // Read off the entry date instead, as this did until the column existed, the line was not merely
    // mislabelled: it was ABSORBED. It resolved to 303, merged with the genuine 8.1% turnover, and
    // Ziffer 302 never appeared at all, leaving 303 declaring a turnover its own rate does not
    // produce. ESTV cross-foots that. Measured on the fixture below: a CHF 40.00 unexplained gap,
    // reported as `reconciled: true`, because the 2200 total was right the whole time.
    //
    // NULL means the entry date governs, which is the ordinary same-period booking and every row
    // written before the column existed; for a reversal across a change of the rates it means the day
    // it undoes (`reversalDay.ts`, §3.1b). It is a FALLBACK, never a guess: those rows genuinely
    // carry no other date, and using the entry date reproduces exactly the figure they were filed
    // with.
    const { day: supplyDate, regime } = days.of(row);
    const r = resolveTax(ctx, { taxCode: row.tax_code, supplyDate: regime });
    if (!r.ok) return r;
    const kind = r.kind as string;
    if (kind === 'none') continue;

    const txTax = row.tax_amount_minor ?? 0;
    // The Leistungen column is the line's own BASE movement, signed on its natural side. Output and
    // the zero/exempt turnover kinds are credit-natural; input, import and Bezugsteuer are
    // debit-natural (the expense they sit on is a debit).
    const creditNatural = kind === 'output' || kind === 'zero' || kind === 'exempt';
    const baseTurnover = creditNatural
      ? row.base_credit_minor - row.base_debit_minor
      : row.base_debit_minor - row.base_credit_minor;

    everyRow.push({
      row,
      day: supplyDate,
      kind,
      formLine: formLineOn((r.formLine as string | null) ?? null, supplyDate),
      // The rate the line was PRICED at, not the one its code stores. On a straddle those differ:
      // the stored 810 prices a 2023 supply at 770, and a Ziffer 302 line headed "Normal 7,7%"
      // reporting a rateBp of 810 is a return arguing with itself.
      rateBp: effectiveRateBp(kind, r.rateBp as number, supplyDate),
      deductible: r.deductible as boolean,
      txTax,
      baseTurnover,
      francTax: 0,
    });
  }

  /** The Vorsteuer Ziffer a line is deducted on. */
  const inputZiffer = (r: Resolved): string => (r.kind === 'reverse_charge' ? '400' : (r.formLine ?? '400'));

  // Allocate the booked franc VAT over each entry's tagged lines, per side.
  const OUTPUT_KINDS = new Set(['output', 'reverse_charge']);
  const INPUT_KINDS = new Set(['input', 'import', 'reverse_charge']);
  const byEntry = new Map<string, Resolved[]>();
  for (const r of everyRow) {
    const list = byEntry.get(r.row.entry_id);
    if (list === undefined) byEntry.set(r.row.entry_id, [r]);
    else list.push(r);
  }
  /** The deducted franc input tax per resolved row, parallel to `francTax` on the output side. */
  const francInput = new Map<Resolved, number>();
  /**
   * Per entry, the Rappen the conversion of another currency may leave on 1170 or 1171 beside its coded input lines:
   * one per line, as `francTaxPerLine` allows. The input check (V9) reads it, so that rounding is not called a difference.
   */
  const inputRoundingRoom = new Map<string, number>();
  for (const [entryId, list] of byEntry) {
    const bookedEntry = booked.get(entryId) ?? { output: 0, input: 0 };

    // SIGNED weights, never absolute ones: a credit-note or rebate leg inside the same entry carries
    // negative tax, and its sign has to survive into the Ziffer it reports on.
    const outs = list.filter((r) => OUTPUT_KINDS.has(r.kind));
    const outAlloc = francTaxPerLine(bookedEntry.output, outs, String);
    outs.forEach((r, i) => {
      r.francTax = outAlloc[i] as number;
    });

    // Only the DEDUCTIBLE input kinds book to 1170/1171 (Art. 37 folds the rest into the expense),
    // so only those share the booked input movement.
    //
    // `r.deductible` is REDUNDANT today and stays as a statement of intent, which is worth saying
    // out loud because a mutation test will find it unfalsifiable. Under effektiv `deductible` is
    // true for every one of INPUT_KINDS, so it selects nothing extra; under Saldo it is false for
    // all of them, but the result is never read (the bucket loop returns at the saldo branch) and
    // the booked input movement is zero regardless, because no 1170/1171 leg is written. Removing it
    // would be behaviour-identical and would leave the deduction rule expressed nowhere.
    const ins = list.filter((r) => INPUT_KINDS.has(r.kind) && r.deductible);
    const inAlloc = francTaxPerLine(bookedEntry.input, ins, (i) => inputZiffer(ins[i] as Resolved));
    ins.forEach((r, i) => {
      francInput.set(r, inAlloc[i] as number);
    });
    if (ins.some((r) => Number(r.row.fx_rate ?? 1) !== 1)) inputRoundingRoom.set(entryId, ins.length);
  }

  // --- Lines outside the totals (`outsideTotals.ts`) --------------------------------------------
  // They leave every Ziffer below, and their booked tax leaves the ledger side of the comparison with them.
  const outside = linesOutsideTotals(ctx, periodStart, periodEnd);
  const resolvedRows = outside.size === 0 ? everyRow : everyRow.filter((r) => !outside.has(r.row.line_id));
  const outsideLines: Record<string, unknown>[] = [];
  if (outside.size > 0) {
    for (const r of everyRow) {
      const shown = outside.get(r.row.line_id);
      if (shown === undefined) continue;
      const inputTax = francInput.get(r) ?? 0;
      francInput.delete(r);
      const entry = booked.get(r.row.entry_id);
      if (entry !== undefined) booked.set(r.row.entry_id, { output: entry.output - r.francTax, input: entry.input - inputTax });
      outsideLines.push({
        ...shown.facts,
        block: shown.block,
        entryId: r.row.entry_id,
        lineId: r.row.line_id,
        date: r.row.date,
        taxCode: r.row.tax_code,
        baseMinor: r.baseTurnover,
        outputTaxMinor: r.francTax,
        inputTaxMinor: inputTax,
      });
    }
  }
  if (!saldo) {
    // Under a flat rate the refusals of the approval come first (below).
    const open = openLinesRefusal(ctx, periodStart, periodEnd);
    if (open !== undefined) return open;
  }

  // --- Bucket into Ziffern ---------------------------------------------------------------------
  const outputBuckets = new Map<string, Bucket>();
  const inputBuckets = new Map<string, Bucket>();
  let worldwideTurnover = 0; // Ziffer 200
  let exemptTurnover = 0; //    Ziffer 230
  let zeroTurnover = 0; //      Ziffer 220
  let foreignTurnover = 0; //   Ziffer 221 (D232 S3a: a `zero` line whose form line is 221, AUSLAND0)
  let reductions = 0; //        Ziffer 235 (`vat.reductions_line` = own_line; always 0 under in_200)
  const turnoverEntries = new Set<string>();
  // Which lines leave Ziffer 200 for 235: a reduction the book records, dated in a month that shows them on their
  // own line (the filing's way for a filed month, else the setting). Not asked at all while no month does.
  const asked = input.reductionsLine;
  const wayOf = asked === undefined ? reductionsLineByMonth(ctx) : () => asked;
  const ownLine = resolvedRows.some((r) => r.kind === 'output' && wayOf(countingDayOf(ctx, r.row)) === 'own_line');
  const reductionIds = ownLine ? reductionLineIds(ctx, periodStart, periodEnd) : new Set<string>();
  const reductionEntries = new Set<string>();
  // Each booking's share of the turnover Ziffern, summed by the same additions as the four totals above, so a
  // turnover line's per-booking figures add up to it exactly. Read only for `perEntry` (the MWST drill).
  type TurnoverShare = { worldwide: number; zero: number; foreign: number; exempt: number; reductions: number };
  const turnoverByEntry = new Map<string, TurnoverShare>();

  const bookingLines: VatBookingLine[] = [];
  const note = (r: Resolved, code: string, rateBp: number | null, baseMinor: number, taxMinor: number | null): void => {
    if (input.perLine !== true) return;
    bookingLines.push({
      code,
      entryId: r.row.entry_id,
      accountNumber: r.row.account_number,
      accountName: r.row.account_name,
      taxCode: r.row.tax_code,
      // The day of the Leistung, also where the line reports on another one (§3.1b).
      supplyDate: r.row.supply_date ?? r.row.reversed_day ?? r.row.date,
      rateBp,
      baseMinor,
      taxMinor,
    });
  };

  for (const r of resolvedRows) {
    const { kind, formLine } = r;

    // Ziffer 200 is the worldwide turnover: every supply, taxable or not. Under Saldo the ESTV
    // declares the GROSS (the flat rate is applied to the consideration including VAT); under
    // effektiv the Entgelt is exclusive of the tax (MWSTG Art. 24).
    if (kind === 'output' || kind === 'zero' || kind === 'exempt') {
      const entgelt = r.baseTurnover + (saldo ? r.francTax : 0);
      // A taxable supply only: the reduction of an exempt or zero-rated one stays net in 200 and in its own Ziffer.
      const reduces = kind === 'output' && reductionIds.has(r.row.line_id) && wayOf(countingDayOf(ctx, r.row)) === 'own_line';
      if (reduces) {
        // Taken out of 200 and deducted on 235 by the same figure, so 299 cannot move.
        reductions -= entgelt;
        reductionEntries.add(r.row.entry_id);
      } else worldwideTurnover += entgelt;
      turnoverEntries.add(r.row.entry_id);
      if (kind === 'zero' && formLine === '221') foreignTurnover += r.baseTurnover;
      else if (kind === 'zero') zeroTurnover += r.baseTurnover;
      if (kind === 'exempt') exemptTurnover += r.baseTurnover;
      const own = turnoverByEntry.get(r.row.entry_id) ?? { worldwide: 0, zero: 0, foreign: 0, exempt: 0, reductions: 0 };
      if (reduces) own.reductions -= entgelt;
      else own.worldwide += entgelt;
      if (kind === 'zero' && formLine === '221') own.foreign += r.baseTurnover;
      else if (kind === 'zero') own.zero += r.baseTurnover;
      if (kind === 'exempt') own.exempt += r.baseTurnover;
      turnoverByEntry.set(r.row.entry_id, own);
      if (reduces) note(r, '235', null, -entgelt, null);
      else note(r, '200', null, entgelt, null);
      if (kind === 'zero') note(r, formLine === '221' ? '221' : '220', null, r.baseTurnover, null);
      if (kind === 'exempt') note(r, '230', null, r.baseTurnover, null);
    }

    if (saldo) {
      // Art. 37: no per-rate output Ziffer and no input deduction. The whole taxable turnover is
      // taxed at the workspace's Saldosteuersatz below, so nothing accumulates here except
      // Bezugsteuer, which stays owed under Saldo (MWSTV Art. 91: the flat rate imputes the input
      // tax, so it is owed but not reclaimable).
      if (kind === 'reverse_charge' && formLine !== null) {
        accumulate(bucketOf(outputBuckets, formLine), r.rateBp, kind, r.baseTurnover, r.francTax, r.row.entry_id);
        note(r, formLine, r.rateBp, r.baseTurnover, r.francTax);
      }
      continue;
    }

    // Effektiv. An output line reports its tax on its per-rate Ziffer (303/313/343, or the legacy
    // 302/312/342 for a pre-2024 period). Bezugsteuer reports OWED on 383/382 and, when deductible,
    // its matching deduction on the Vorsteuer Ziffer: `sign:'both'` in P6 means exactly this pair.
    if (OUTPUT_KINDS.has(kind) && formLine !== null) {
      accumulate(bucketOf(outputBuckets, formLine), r.rateBp, kind, r.baseTurnover, r.francTax, r.row.entry_id);
      note(r, formLine, r.rateBp, r.baseTurnover, r.francTax);
    }

    const deducted = francInput.get(r);
    if (deducted !== undefined && deducted !== 0) {
      // Bezugsteuer's deduction leg has no Ziffer of its own on the form: it is claimed with the
      // ordinary Vorsteuer. 400 is the default; a code that reports on 405 (Investitionen) keeps it.
      // It therefore SHARES Ziffer 400 with ordinary Vorsteuer, which is why the bucket keys on the
      // Ziffer alone (see `Bucket`): keyed any wider, 400 renders twice and the first one wins.
      const inputLine = inputZiffer(r);
      accumulate(bucketOf(inputBuckets, inputLine), r.rateBp, kind, r.baseTurnover, deducted, r.row.entry_id);
      note(r, inputLine, r.rateBp, r.baseTurnover, deducted);
    }
  }

  // --- Saldo: gross turnover per Tätigkeit, times the Saldosteuersatz approved for it ------------
  //
  // MWSTV Art. 88 Abs. 1: "Die Umsätze aus Tätigkeiten der steuerpflichtigen Person, der mehr als ein
  // Saldosteuersatz bewilligt worden ist, sind zum bewilligten Saldosteuersatz zu versteuern, der für
  // die betreffende Tätigkeit festgelegt ist." Art. 84 Abs. 3 obliges the filer to book the Erträge
  // separately per RATE, which is the accumulation below: several Tätigkeiten may share one rate
  // (Art. 86 Abs. 3 and Abs. 4 both say so), and they report on one Ziffer as one figure.
  //
  // NEVER PER TÄTIGKEIT, and since the F11 critic pass, not per rate either: ONE round over the
  // whole Saldo tax, at the single point the rates are applied (P2). The three differ. On the
  // fixture in test/vat/saldo-multirate.test.mjs, two Tätigkeiten at 6.2% carrying 1'340'440 and
  // 216'200 Rappen give round(1'556'640 * 620 / 10'000) = 96'512 accumulated, against
  // 83'107 + 13'404 = 96'511 rounded separately.
  //
  // Art. 84 Abs. 3 is why the per-TÄTIGKEIT figure is wrong: it obliges the filer to book the
  // Erträge separately per RATE, so the accumulation is per rate. It is NOT why the per-rate
  // ROUNDING would be right, and it used to be cited for that too. It is a bookkeeping rule about
  // the Erträge and it is silent on rounding the tax. eCH-0217 Kap. 6.2.1 is the rule that speaks,
  // and it forbids rounding in the intermediate steps. See the allocation below.
  const saldoActivityLines: {
    activityId: string;
    name: string;
    activityCode: string | null;
    position: number;
    rateBp: number;
    formLine: string | null;
    baseMinor: number;
  }[] = [];
  let saldoDeclarationBasis: string | null = null;

  if (saldo) {
    const generations = generationsGoverning(ctx, periodStart, periodEnd);
    if (generations.length === 0) {
      return err('needs_vat_config', { method, reason: 'saldo method with no Saldosteuersatz configured' });
    }
    const generation = generationOfPeriod(ctx, generations);
    if (generation === null) {
      // Two ESTV approvals govern parts of this period, so there is no single set of rates to file
      // it under. The previous engine could not see this at all: the rates were current config with
      // no date, so a mid-year Neuzuteilung left nothing behind saying the first half was different.
      return err('saldo_rates_changed_within_period', {
        periodStart,
        periodEnd,
        generations: generations.map((g) => ({
          validFrom: g.validFrom,
          validTo: g.validTo,
          ratesBp: g.rates.map((r) => r.rateBp),
        })),
        reason:
          'The ESTV approved different Saldosteuersätze inside this period, so no single set of rates governs it.',
        hint: `File the part up to ${generations[0]!.validTo ?? periodEnd} and the part from the day after as separate periods, which is what the Abrechnung the ESTV expects looks like after a Neuzuteilung (MWSTV Art. 84 Abs. 2).`,
      });
    }
    const rates = generation.rates.map((r) => ({
      position: r.position,
      rate_bp: r.rateBp,
      form_line: r.formLine,
    }));
    if (rates.length === 0) {
      return err('needs_vat_config', { method, reason: 'saldo method with no Saldosteuersatz configured' });
    }

    // The ESTV ladder (SR 641.202.62) was rebased with effect 1.1.2024 and differs from the 2018 one
    // on six of its ten rungs, so a rate that is lawful today is frequently not one that existed for
    // a pre-2024 period. Checked against the period being reported, for every approved rate, before
    // anything is attributed: filing 6.2% on a 2023 correction return is not an approximation, it is
    // a rate the law did not offer.
    const ladder = saldoLadderOn(periodStart);
    if (ladder !== null) {
      const offLadder = rates.filter((r) => !ladder.has(r.rate_bp));
      if (offLadder.length > 0) {
        return err('saldo_rate_not_valid_for_period', {
          rateBp: offLadder[0]!.rate_bp,
          ratesBp: offLadder.map((r) => r.rate_bp),
          periodStart,
          periodEnd,
          validFrom: generation.validFrom,
          ladderBp: [...ladder].sort((a, b) => a - b),
          reason:
            'An approved Saldosteuersatz is not on the ESTV ladder (SR 641.202.62) in force for the period being reported.',
          hint: 'Record what the ESTV granted for THIS period with `vat_configure`, passing `saldoRates` and an `asOf` inside it, or file the period from the rate the ESTV granted for it.',
        });
      }
    }

    // --- Which Ziffer model the REPORTED PERIOD files under (A07 §3.1a) --------------------------
    //
    // Up to 31.12.2024 the ESTV form numbered a Saldo row per (rate position x rate era) and stopped
    // at two positions. From 01.01.2025 the position dimension is gone: MWST-Info 12 Ziff. 18.1.4
    // defines only "Ziffer 322: Leistungen bis 31.12.2023 / Ziffer 323: Leistungen ab 01.01.2024",
    // and "Die Deklaration erfolgt über das Beiblatt zu den Ziffern 322 und 323, in welchem das
    // Entgelt - sofern die ESTV mehrere SSS bewilligt hat - auf die verschiedenen SSS aufzuteilen
    // ist." Ziffern 332 and 333 appear nowhere in that edition, and the publication's own Beispiel 2
    // is a two-rate filer (4,5% and 1,3%) declaring under Ziffer 323 alone.
    //
    // So this is chosen by the period and never by today, exactly like the rate-era vintage above: a
    // Berichtigungsabrechnung for S2/2024 filed in 2027 still declares on the 2024 form.
    const regime = saldoDeclarationRegimeForPeriod(periodStart, periodEnd);
    if (regime === null) {
      // The period crosses 31.12.2024, so half of it files on a form with a Ziffer per rate position
      // and half on a form without one. There is no single answer and picking either silently prints
      // one half under the other's rules. `methodElementForPeriod` already refuses the same span at
      // the export; this is the return agreeing with it instead of showing a figure nothing can file.
      return err('saldo_period_straddles_form_change', {
        periodStart,
        periodEnd,
        boundary: SALDO_PER_POSITION_LAST_DAY,
        reason:
          'This period spans 31.12.2024, and the ESTV changed the Saldo part of the MWST form on 01.01.2025: up to that day it numbers a Ziffer per approved rate, from it a single Ziffer per rate era with the split carried in the Beiblatt. A period lying across the change has no one form to report on.',
        hint: 'Report the statutory half-years either side of the change separately (`vat_periods` gives their exact boundaries). eCH-0217 Kap. 7.3 fixes the Saldo Abrechnungsperiode at six whole months, so a span across 31.12.2024 is not a filable period in any case.',
      });
    }

    // The Ziffer a rate declares on. Under `beiblatt` every approved rate shares one, so the buckets
    // below collapse into it by construction and the per-rate split lives in `saldoActivityLines`,
    // which IS the Beiblatt. `32` is the only Saldo prefix the current form has; the stored `33`
    // prefix is the abolished 2. Satz row and is read only for a pre-2025 period.
    //
    // THE LAST DIGIT IS THE PERIOD'S RATE ERA, NOT THE LINE'S, and the guard directly below is what
    // stops that being a silent wrong answer. See `saldo_turnover_spans_rate_eras`.
    const saldoZiffer = (storedFormLine: string | null): string | null => {
      if (regime === 'beiblatt') return '32' + eraDigit;
      return storedFormLine === null ? null : storedFormLine.slice(0, 2) + eraDigit;
    };

    // --- The Saldo Ziffer follows the LEISTUNGSDATUM, so cross-era turnover cannot be accumulated --
    //
    // MWST-Info 12 Ziff. 18.1.4 is explicit that the era is chosen by the supply, not the invoice:
    // "Bei einer Anpassung der gesetzlichen Steuersätze sind weder das Datum der Rechnungsstellung
    // noch der Zahlung für die Beurteilung relevant, welcher Steuersatz zur Anwendung gelangt,
    // sondern der Zeitpunkt respektive der Zeitraum der Leistungserbringung." The effektiv path
    // already honours that, per LINE, and says so where it reads `supply_date`.
    //
    // The Saldo path cannot, because its taxable base is a PERIOD-LEVEL aggregate: the flat rate is
    // applied to the whole gross turnover, not to individual lines, so there is one `eraDigit` for
    // the period and one Ziffer for all of it. Measured by the critic: a supply dated 15.12.2023
    // posted into a 2026 period declared on 323 rather than 322.
    //
    // AND UNDER SALDO THAT IS A FIGURE ERROR, not only a label one. The Saldosteuersatz LADDER was
    // rebased with effect 01.01.2024 (SR 641.202.62) and six of its ten rungs moved, so a supply from
    // the older era is owed at the rate the ESTV approved for THAT era. Accumulating it with current
    // turnover taxes it at the wrong rate as well as printing it in the wrong box.
    //
    // Refusing is this engine's established answer to exactly this shape: `saldo_rates_changed_within_period`
    // already refuses a period two approvals govern rather than picking one of them. Computing the
    // split properly needs per-era accumulation of the taxable base AND a decision about how one
    // Tätigkeit spanning two eras appears in the Beiblatt, where eCH-0217 Kap. 5.3.6 admits a
    // repeated rate only across DIFFERENT Tätigkeiten. That is a design change, not a patch, so what
    // ships here is the refusal that makes the wrong figure unreachable.
    const open = openLinesRefusal(ctx, periodStart, periodEnd);
    if (open !== undefined) return open;

    // MWSTV Art. 88 Abs. 6, the voluntary simplification, elected per Steuerperiode. It is read here
    // and never assumed: an engine that applied it on its own would be raising a person's tax bill.
    const basis = electedDeclarationBasis(ctx, periodStart.slice(0, 4));
    // Lines that belong to an earlier rate era or approval have a place of their own (`saldoLine.ts`); none today.
    const { places, refusal: noPlace } = saldoPlaces(ctx, resolvedRows.filter((r) => r.kind === 'output'), { periodStart, periodEnd, regime, generation, basis });

    if (regime === 'beiblatt') {
      const eras = new Set<string>();
      for (const r of resolvedRows) {
        if (places.has(r.row.line_id)) continue;
        if (r.kind !== 'output' && r.kind !== 'zero' && r.kind !== 'exempt') continue;
        const era = vatRatesOn(r.day);
        if (era !== null) eras.add(era.effectiveFrom);
      }
      const periodFrom = periodEra?.effectiveFrom ?? null;
      const foreign = [...eras].filter((e) => e !== periodFrom).sort();
      if (foreign.length > 0) {
        // Only those whose turnover lies in a foreign era: one stated to report on its own day no longer does.
        const causes = new Set(resolvedRows.filter((r) => !places.has(r.row.line_id) && foreign.includes(vatRatesOn(r.day)?.effectiveFrom ?? '')).map((r) => r.row.entry_id));
        const reversals = reversalMethodFindings(ctx, periodStart, periodEnd).filter((f) => causes.has(f.entryId));
        return err('saldo_turnover_spans_rate_eras', {
          periodStart,
          periodEnd,
          periodRateEraFrom: periodFrom,
          turnoverRateErasFrom: [...eras].sort(),
          foreignRateErasFrom: foreign,
          // The reversals among them: a person may state that they report on their own day (`state_reversal_method`).
          ...(reversals.length > 0 ? { reversals } : {}),
          reason:
            'This period carries turnover whose Leistungsdatum falls in a different statutory rate era than the period itself, and under the Saldosteuersatzmethode the flat rate is applied to the whole gross turnover at once, so TILL cannot split it onto the era Ziffern (322 and 323) or tax each part at the Saldosteuersatz its own era carried.',
          hint: 'Report the period that the turnover belongs to, or correct the Leistungsdatum on the entries the drill-down names when it was recorded wrongly. A Saldo return that mixes rate eras has to be filed in the ESTV ePortal by hand, where the Beiblatt to Ziffern 322 und 323 takes the split.',
        });
      }
    }

    saldoDeclarationBasis = basis ?? 'per_activity';

    // The taxable turnover is the worldwide turnover less the exempt and zero-rated supplies. Under
    // Saldo the flat rate applies to the consideration INCLUDING tax (MWSTG Art. 37 Abs. 2), which is
    // why `worldwideTurnover` already carries the franc tax on this branch.
    // D232 S3a: a supply abroad (Ziffer 221) is no taxable turnover either, so it leaves the Saldo base too.
    const placedRows = places.size === 0 ? [] : resolvedRows.filter((r) => places.has(r.row.line_id));
    const placedGross = placedRows.reduce((n, r) => n + r.baseTurnover + r.francTax, 0);
    /** What the approval of the period governs: everything, less the lines with a place of their own. */
    const taxableGross = worldwideTurnover - exemptTurnover - zeroTurnover - foreignTurnover - reductions - placedGross;
    /** The turnover per Ziffer and rate, in the order the tax of the period is shared out over (`saldoTaxOf`). */
    const shares: SaldoShare[] = [];
    let placedShares = 0;
    /** `perLine`: each taxable line on the Ziffer its branch below declares it on. */
    const noteTaxable = (at: (r: Resolved) => { code: string | null; rateBp: number }): void => {
      for (const r of resolvedRows) {
        if (r.kind !== 'output') continue;
        const { code, rateBp } = places.get(r.row.line_id) ?? at(r);
        // No Ziffer: a third rate before 2025 whose turnover nets to zero, so the return declares nothing for it.
        if (code !== null) note(r, code, rateBp, r.baseTurnover + r.francTax, null);
      }
    };

    if (basis === 'highest_rate') {
      // "Die steuerpflichtige Person kann den gesamten Umsatz aus steuerbaren Leistungen freiwillig
      // zum höchsten bewilligten Saldosteuersatz abrechnen." Everything on one Ziffer, and no
      // attribution is needed at all: the whole point of the election is that the split stops
      // mattering. That also makes it the lawful way out of a third approved rate the current ESTV
      // form has no Ziffer for.
      const highest = rates.reduce((a, b) => (b.rate_bp > a.rate_bp ? b : a));
      // Under `beiblatt` this is '32' + era whichever position the highest rate sits at, which is the
      // point: electing Abs. 6 never needed a second Ziffer, and before this it borrowed 333 from the
      // highest rate's position whenever that position was 2.
      const code = saldoZiffer(highest.form_line) ?? '32' + eraDigit;
      noteTaxable(() => ({ code, rateBp: highest.rate_bp }));
      shares.push({ code, rateBp: highest.rate_bp, gross: taxableGross });

      // THE ELECTION STILL HAS TO BE FILEABLE, and it was not. Leaving `saldoActivityLines` empty
      // here made `ech0217.ts` fall back to the accumulated Ziffer line, which carries no
      // `activityId`, so from 01.01.2025 the export refused every Abs. 6 period with
      // `saldo_activity_id_required` even when the ESTV Tätigkeitscodes were all on file. The engine
      // was recommending Abs. 6 as the way out of `saldo_form_line_missing` and then refusing to
      // export the result: one refusal traded for another, with a higher tax bill in between.
      //
      // ONE ROW, because that is what the election means: "den gesamten Umsatz aus steuerbaren
      // Leistungen freiwillig zum höchsten bewilligten Saldosteuersatz abrechnen" (MWSTV Art. 88
      // Abs. 6). The whole taxable turnover, one rate, and no attribution at all, which is the point
      // of electing it. Declared under a Tätigkeit the ESTV approved AT that highest rate, because
      // eCH-0217 Kap. 5.3.11 admits only approved codes.
      //
      // Where several Tätigkeiten share the highest rate the first one approved at it carries the
      // row. That is a choice, and it is safe to make because it moves no money: the rate and the
      // turnover on the wire are identical whichever of them is named, and each is equally
      // `bewilligt`. A workspace with NO Tätigkeit recorded still has no code TILL may invent, so it
      // still refuses at the export, which is the honest answer rather than a schema-valid lie.
      const declaring = generation.activities.find((a) => a.position === highest.position);
      if (declaring !== undefined) {
        saldoActivityLines.push({
          activityId: declaring.activityId,
          name: declaring.name,
          activityCode: declaring.activityCode,
          position: declaring.position,
          rateBp: highest.rate_bp,
          formLine: code,
          baseMinor: taxableGross,
        });
      }
    } else if (rates.length === 1 && generation.activities.length === 0) {
      // ONE approved rate and no Tätigkeit recorded. Art. 84 Abs. 3 obliges separate bookkeeping only
      // for a person "denen mehrere Saldosteuersätze bewilligt wurden", so a single-rate filer owes no
      // mapping and must not be refused for want of one. This is the shape every Saldo workspace had
      // before F11 and it keeps computing exactly as it did.
      const rate = rates[0]!;
      // Position 1 gives the `32` prefix under both regimes, so this branch is unchanged by the
      // remodelling. It is routed through the helper anyway so there is ONE place the Ziffer is minted.
      const code = saldoZiffer(rate.form_line) ?? '32' + eraDigit;
      noteTaxable(() => ({ code, rateBp: rate.rate_bp }));
      shares.push({ code, rateBp: rate.rate_bp, gross: taxableGross });
    } else {
      // --- Art. 84 Abs. 3, discharged through the chart ------------------------------------------
      const activityOfAccount = new Map<string, string>();
      for (const a of generation.activities) {
        for (const account of a.accounts) activityOfAccount.set(account.accountId, a.activityId);
      }

      const grossByActivity = new Map<string, number>();
      const unmapped = new Map<string, { accountId: string; number: string; name: string; grossMinor: number }>();
      for (const r of resolvedRows) {
        if (r.kind !== 'output' || places.has(r.row.line_id)) continue;
        const gross = r.baseTurnover + r.francTax;
        const activityId = activityOfAccount.get(r.row.account_id);
        if (activityId === undefined) {
          const seen = unmapped.get(r.row.account_id);
          if (seen === undefined) {
            unmapped.set(r.row.account_id, {
              accountId: r.row.account_id,
              number: r.row.account_number,
              name: r.row.account_name,
              grossMinor: gross,
            });
          } else {
            seen.grossMinor += gross;
          }
          continue;
        }
        grossByActivity.set(activityId, (grossByActivity.get(activityId) ?? 0) + gross);
      }

      if (unmapped.size > 0) {
        // NO GUESS IS AVAILABLE HERE, and every plausible one is worse than the refusal. Attributing
        // the turnover to the first rate, the highest rate, or the largest activity all put taxable
        // turnover on a Saldosteuersatz the ESTV never granted for it, which is precisely what
        // Art. 88 Abs. 1 forbids. The refusal names the accounts, so the remedy is one edit away.
        //
        // AND ART. 88 ABS. 2 IS NOT THE ANSWER TO IT, though it looks like one. Fetched: "Wurde für
        // eine Tätigkeit der dafür festgelegte Saldosteuersatz nicht bewilligt, so sind die damit
        // erzielten Umsätze wie folgt zu versteuern: a. zum nächsttieferen bewilligten
        // Saldosteuersatz, wenn kein höherer Satz bewilligt ist; b. zum nächsthöheren bewilligten
        // Saldosteuersatz in den übrigen Fällen." That is mandatory and it is addressed to the
        // steuerpflichtige Person, not to the ESTV. It just answers a DIFFERENT question. Abs. 2
        // presupposes a known Tätigkeit whose proper rate was refused; an unmapped Ertragskonto is
        // the case where TILL does not know which Tätigkeit the turnover belongs to, so there is no
        // "nächsttiefer" or "nächsthöher" to be next to. Applying the ladder here would be inventing
        // the premise, not following the rule.
        const accounts = [...unmapped.values()].sort((a, b) => a.number.localeCompare(b.number));
        return err('saldo_activity_split_required', {
          periodStart,
          periodEnd,
          validFrom: generation.validFrom,
          unmappedAccounts: accounts,
          unmappedGrossMinor: accounts.reduce((n, a) => n + a.grossMinor, 0),
          // THE APPROVED RATES STAY ON THIS REFUSAL, and dropping them was a regression this rebuild
          // introduced against the shape already shipped. A workspace with rates but no Tätigkeit yet
          // reports `activities: []`, so without this the refusal names accounts to map and nothing
          // to map them ONTO.
          //
          // `formLine` is the Ziffer for THE PERIOD BEING REPORTED, not the stored per-position one.
          // It used to be the stored value, which on a 2026 period told the operator that their
          // second rate declares on Ziffer 333: a box that form does not have. Under `beiblatt` every
          // entry here reads 323, which is the honest answer and also the one the return will render.
          // It is null only for a third rate on a pre-2025 period, and this refusal is then the one
          // place that null is visible before it would have reached a signed form.
          rates: rates.map((r) => ({
            position: r.position,
            rateBp: r.rate_bp,
            formLine: saldoZiffer(r.form_line),
          })),
          activities: generation.activities.map((a) => ({
            activityId: a.activityId,
            name: a.name,
            rateBp: a.rateBp,
          })),
          reason:
            'Turnover was booked on an Ertragskonto that belongs to no approved Tätigkeit, and MWSTV Art. 88 Abs. 1 taxes each Tätigkeit at the rate approved for it.',
          hint: 'Assign each account above to a Tätigkeit with `vat_configure` (Studio: Einstellungen, MWST, Tätigkeiten). Or elect MWSTV Art. 88 Abs. 6 for this Steuerperiode with `vat_saldo_declaration_basis`, which declares the whole turnover at the highest approved Saldosteuersatz and needs no split.',
        });
      }

      const grossByPosition = new Map<number, number>();
      for (const a of generation.activities) {
        const gross = grossByActivity.get(a.activityId) ?? 0;
        saldoActivityLines.push({
          activityId: a.activityId,
          name: a.name,
          activityCode: a.activityCode,
          position: a.position,
          rateBp: a.rateBp,
          formLine: saldoZiffer(a.formLine),
          baseMinor: gross,
        });
        grossByPosition.set(a.position, (grossByPosition.get(a.position) ?? 0) + gross);
      }

      // One share per rate; the tax is rounded once over all of them (`saldoTaxOf`).
      //
      // Under the `beiblatt` regime every share resolves to the SAME Ziffer, so the allocation is
      // invisible in the rendered lines: the parts land in one bucket and sum to the whole exactly.
      for (const rate of rates) {
        const gross = grossByPosition.get(rate.position) ?? 0;
        if (gross === 0) continue;
        const stored = saldoZiffer(rate.form_line);
        if (stored === null) {
          // A third or later approved rate on a PRE-2025 period, and this is now the only way to get
          // here: `saldoZiffer` returns null only under the `per_position` regime, so from
          // 01.01.2025 this branch is unreachable and a tenth approved rate files without complaint.
          //
          // For a period up to 31.12.2024 the refusal is not a TILL limitation, it is the form. That
          // form's Steuerberechnung block defines a row per rate position and stops at two:
          // MWST-Info 12 (edition 30.08.2024, the one that GOVERNED 2024) Ziff. 20.1.4, "Ziffer 322:
          // Leistungen bis 31.12.2023 (1. Satz) / Ziffer 323: Leistungen ab 01.01.2024 (1. Satz) /
          // Ziffer 332: ... (2. Satz) / Ziffer 333: ... (2. Satz)", splitting the Entgelt "sofern die
          // ESTV ZWEI SSS bewilligt hat ... auf die BEIDEN SSS". There is no third box to render into
          // and none may be invented, because a return whose Ziffer lines do not sum to its own
          // payable is worse than one that stops.
          //
          // The remedy is therefore about the PERIOD, not about the configuration: nothing needs
          // changing to file 2025 onward, and only a correction return reaching back past 31.12.2024
          // is affected. Art. 88 Abs. 6 is still offered, still last, and still labelled as the
          // voluntary tax increase it is rather than as a repair.
          return err('saldo_form_line_missing', {
            position: rate.position,
            rateBp: rate.rate_bp,
            grossMinor: gross,
            periodStart,
            periodEnd,
            regime,
            reason:
              'The ESTV form for a period up to 31.12.2024 numbers its Saldosteuersatz rows per rate position (Ziff. 322/332 and 323/333) and defines only two, so a third approved rate has no box on that form. From 01.01.2025 the position dimension no longer exists and this rate declares on the same Ziffer as the first (MWST-Info 12 Ziff. 18.1.4, the Beiblatt to Ziffern 322 und 323).',
            hint: 'A period from 01.01.2025 files normally: no configuration change is needed, because every approved Saldosteuersatz declares on one Ziffer with the split carried in `saldoActivities`. Only this pre-2025 correction return is affected, and it is filed in the ESTV ePortal by hand. Electing MWSTV Art. 88 Abs. 6 with `vat_saldo_declaration_basis` also computes it here, but only by declaring the WHOLE taxable turnover at the HIGHEST approved Saldosteuersatz, which usually raises the tax owed: it is a voluntary simplification, not a repair.',
          });
        }
        shares.push({ code: stored, rateBp: rate.rate_bp, gross });
      }

      // Every taxable line has a Tätigkeit here: `saldo_activity_split_required` refused above otherwise.
      const activityById = new Map(generation.activities.map((a) => [a.activityId, a] as const));
      noteTaxable((r) => {
        const a = activityById.get(activityOfAccount.get(r.row.account_id) as string)!;
        return { code: saldoZiffer(a.formLine), rateBp: a.rateBp };
      });

      // The parts must equal the whole, checked rather than assumed. Both sides are integer Rappen
      // sums over the same rows, so a difference means the attribution dropped or double-counted a
      // line, and a return whose per-Tätigkeit rows do not foot to its own Ziffer 299 is one the ESTV
      // cross-foots and rejects (eCH-0217 rejection rule MWST-0006).
      const attributed = saldoActivityLines.reduce((n, a) => n + a.baseMinor, 0);
      if (attributed !== taxableGross) {
        return err('turnover_cross_foot_failed', {
          periodStart,
          periodEnd,
          attributedMinor: attributed,
          taxableGrossMinor: taxableGross,
          reason:
            'The turnover attributed to the approved Tätigkeiten does not equal the taxable turnover on Ziffer 299.',
        });
      }
    }

    if (noPlace !== undefined) return noPlace;
    // The lines with a place of their own: a share per Ziffer and rate, and a row of the split per Tätigkeit of their approval
    // (`NO_ACTIVITY` where none is recorded, so the split foots and the ESTV file refuses it: it has no code).
    const ownRows = saldoActivityLines.length;
    for (const r of placedRows) {
      const { code, rateBp, activity } = places.get(r.row.line_id)!;
      const gross = r.baseTurnover + r.francTax;
      const share = shares.findIndex((s, i) => i >= shares.length - placedShares && s.code === code && s.rateBp === rateBp);
      if (share >= 0) shares[share] = { code, rateBp, gross: shares[share]!.gross + gross };
      else {
        shares.push({ code, rateBp, gross });
        placedShares += 1;
      }
      const of = activity ?? NO_ACTIVITY;
      const row = saldoActivityLines.find((a) => a.activityId === of.activityId && a.formLine === code && a.rateBp === rateBp);
      if (row !== undefined) row.baseMinor += gross;
      else saldoActivityLines.push({ ...of, rateBp, formLine: code, baseMinor: gross });
    }

    // Placed lines that cancel leave no Ziffer and no row, as a rate of the period that nets to zero leaves none.
    const firstPlaced = shares.length - placedShares;
    shares.push(...shares.splice(firstPlaced).filter((s) => s.gross !== 0));
    const placedSplit = saldoActivityLines.splice(ownRows).filter((a) => a.baseMinor !== 0);
    // A split without a single Tätigkeit says nothing the Ziffern do not say.
    if (ownRows > 0 || placedSplit.some((a) => a.activityId !== NO_ACTIVITY.activityId)) saldoActivityLines.push(...placedSplit);

    const taxOfShare = saldoTaxOf(shares);
    shares.forEach((s, i) => {
      const b = bucketOf(outputBuckets, s.code);
      b.baseMinor += s.gross;
      b.taxMinor += taxOfShare[i]!;
      b.rateBps.add(s.rateBp);
      b.kinds.add('output');
      for (const id of turnoverEntries) b.entryIds.add(id);
    });
  }


  // --- The boxes a person filled (US-A07.17, `boxEntries.ts`) ------------------------------------
  const entered = enteredBoxesOf(ctx, periodStart, periodEnd);
  const boxes = enterableBoxes(method, periodStart);
  const stray = entered.filter((e) => !boxes.includes(e.code));
  if (stray.length > 0) {
    // The method changed after the figure was entered. Dropping it would file a return without it, unsaid.
    return err('box_not_on_form', {
      periodStart,
      periodEnd,
      method,
      boxes: [...boxes],
      entries: stray.map((e) => ({ id: e.id, period: e.period, code: e.code, amountMinor: e.amountMinor, note: e.note })),
      hint: 'A figure was entered for a box this method does not have. Remove it with vat_box_remove and compute again. If that answers vat_return_ready, a checklist of the old period still counts its return as ready: reopen its export step first.',
    });
  }
  const inBox = boxSums(entered);
  const box = (code: string): number => inBox.get(code) ?? 0;

  // --- Render ----------------------------------------------------------------------------------
  const toLine = (b: Bucket): VatReturnLine => ({
    code: b.code,
    label: formLineLabel(b.code, saldo),
    baseMinor: b.baseMinor,
    taxMinor: b.taxMinor,
    rateBp: soleOf(b.rateBps),
    kind: soleOf(b.kinds),
    entryIds: [...b.entryIds].sort(),
    ...(input?.perEntry === true ? { entryFigures: Object.fromEntries(b.perEntry) } : {}),
  });

  const turnoverLines: VatReturnLine[] = [];
  const pushTurnover = (code: string, baseMinor: number, share: (f: TurnoverShare) => number, entries: ReadonlySet<string> = turnoverEntries): void => {
    if (baseMinor === 0 && code !== '200' && code !== '299') return;
    // `perEntry` only (the drill of `vat_period_checks`): each booking's share, no tax on a turnover line.
    let entryFigures: Record<string, { baseMinor: number; taxMinor: number }> | undefined;
    if (input?.perEntry === true) {
      entryFigures = {};
      for (const [id, f] of turnoverByEntry) {
        const own = share(f);
        if (own !== 0) entryFigures[id] = { baseMinor: own, taxMinor: 0 };
      }
    }
    turnoverLines.push({
      code,
      label: formLineLabel(code, saldo),
      baseMinor,
      taxMinor: 0,
      rateBp: null,
      kind: null,
      entryIds: [...entries].sort(),
      ...(entryFigures !== undefined ? { entryFigures } : {}),
    });
  };
  /** The lines only a person's figure stands behind (no booking to drill into), among `codes`, as the form shows them. */
  const boxLines = (...codes: string[]): VatReturnLine[] =>
    codes.filter((code) => inBox.has(code)).map((code) => {
      const sign = boxSign(code, saldo);
      return {
        code, label: formLineLabel(code, saldo), baseMinor: sign.base * box(code), taxMinor: sign.tax * box(code), rateBp: null, kind: null, entryIds: [],
        ...(input?.perEntry === true ? { entryFigures: {} } : {}),
      };
    });
  // What a person declares on 225 and 280 is part of Ziffer 200 too (MWST-Info 15 Ziff. 1.3), and no booking put it there.
  const enteredDeductions = BOXES_IN_200.reduce((n, code) => n + box(code), 0);
  const deductions = zeroTurnover + foreignTurnover + exemptTurnover + reductions + enteredDeductions;
  worldwideTurnover += enteredDeductions;
  pushTurnover('200', worldwideTurnover, (f) => f.worldwide);
  turnoverLines.push(...boxLines('205'));
  if (zeroTurnover !== 0) pushTurnover('220', zeroTurnover, (f) => f.zero);
  if (foreignTurnover !== 0) pushTurnover('221', foreignTurnover, (f) => f.foreign);
  turnoverLines.push(...boxLines('225'));
  if (exemptTurnover !== 0) pushTurnover('230', exemptTurnover, (f) => f.exempt);
  // Negative when a period only takes reductions back (a cancelled credit note of an earlier one).
  if (reductions !== 0) pushTurnover('235', reductions, (f) => f.reductions, reductionEntries);
  turnoverLines.push(...boxLines('280'));
  if (deductions !== 0) pushTurnover('289', deductions, (f) => f.zero + f.foreign + f.exempt + f.reductions);
  pushTurnover('299', worldwideTurnover - deductions, (f) => f.worldwide - f.zero - f.foreign - f.exempt - f.reductions);

  const outputLines = [...outputBuckets.values()].map(toLine).sort((a, b) => a.code.localeCompare(b.code));
  const inputLines = [...inputBuckets.values()].map(toLine).sort((a, b) => a.code.localeCompare(b.code));
  // The form shows 415 and 420 with a minus, because 479 is the sum of 400 to 420 (MWST-Info 12 Ziff. 2.2.4).
  // One line per Ziffer: a figure a person entered joins what is booked with a code of that Ziffer, or the readers that look a
  // Ziffer up by its number (the eCH-0217 file, the drill, the parallel run) see one of the two.
  if (!saldo) {
    for (const typed of boxLines('410', '415', '420')) {
      const bookedLine = inputLines.find((l) => l.code === typed.code);
      if (bookedLine === undefined) inputLines.push(typed);
      else Object.assign(bookedLine, { baseMinor: bookedLine.baseMinor + typed.baseMinor, taxMinor: bookedLine.taxMinor + typed.taxMinor, rateBp: null });
    }
  }
  // The Saldo form's 415 is no input tax: it raises what is owed (MWST-Info 12 Ziff. 18.1.4, eCH-0217 Kap. 6.2.5).
  const saldoCorrectionMinor = saldo ? box('415') : 0;
  const closingLines = [...(saldo ? boxLines('415') : []), ...boxLines('900', '910')];

  const totalTaxDueMinor = outputLines.reduce((a, l) => a + l.taxMinor, 0); //  Ziffer 399
  // Ziffer 479 UNDER EFFEKTIV ONLY (`Total Ziff. 400 bis 420`). Under Saldo there is no Vorsteuer
  // total on the form at all (Art. 37) and this is structurally 0; the Saldo form's own 479 is
  // `Total Ziff. 470 bis 471`, the Steueranrechnung, which is a different figure this engine does
  // not compute. Right number, wrong heading, until now.
  const totalInputTaxMinor = inputLines.reduce((a, l) => a + l.taxMinor, 0);
  const net = totalTaxDueMinor + saldoCorrectionMinor - totalInputTaxMinor;

  const formInputByEntry = new Map<string, number>();
  if (!saldo) for (const [r, deducted] of francInput) formInputByEntry.set(r.row.entry_id, (formInputByEntry.get(r.row.entry_id) ?? 0) + deducted);
  const comparison = compareWithLedger({
    flatRate: saldo,
    totalTaxDueMinor,
    booked,
    formOutput: () => {
      const formTax = new Map<string, number>();
      for (const bucket of outputBuckets.values()) {
        for (const [id, f] of bucket.perEntry) formTax.set(id, (formTax.get(id) ?? 0) + f.taxMinor);
      }
      return formTax;
    },
    formInput: formInputByEntry,
    roundingRoom: inputRoundingRoom,
    perEntry: input?.perEntry === true,
  });

  return ok({
    method,
    timing,
    vintage,
    periodStart,
    periodEnd,
    /**
     * The per-Tätigkeit turnover, present only on a multi-rate Saldo return computed on the Art. 88
     * Abs. 1 basis.
     *
     * TURNOVER ONLY, AND NO TAX FIGURE. eCH-0217 carries no per-rate tax element at all: `payableTax`
     * is the only tax element in the document and the ESTV derives the rest from the rates and
     * turnovers TILL supplies. A per-Tätigkeit tax would therefore be a number with nowhere to go
     * AND a second opinion about the rounding, since the tax is rounded ONCE over the accumulated
     * turnover of every rate (eCH-0217 Kap. 6.2.1, no rounding in the intermediate steps) and
     * per-activity rounding disagrees by a Rappen.
     *
     * The Ziffer lines above carry the tax; these carry the identity the 2025 eCH-0217 Saldo element
     * requires on every row (Kap. 3.2, and Kap. 5.3.6 permits the same rate to repeat across rows,
     * which is what several Tätigkeiten at one Saldosteuersatz look like on the wire).
     */
    saldoActivities: saldoActivityLines,
    /** `per_activity` (Art. 88 Abs. 1, the default) or `highest_rate` (Abs. 6, elected). Null under effektiv. */
    saldoDeclarationBasis,
    lines: [...turnoverLines, ...outputLines, ...inputLines, ...closingLines],
    totalTaxDueMinor,
    totalInputTaxMinor,
    // US-A07.17, only when a person filled a box, so the payload (and its hash) of every other return is what it was.
    ...(saldo && inBox.has('415') ? { saldoCorrectionMinor } : {}),
    ...(entered.length > 0 ? { entered } : {}),
    payableMinor: net > 0 ? net : 0, //  Ziffer 500
    creditMinor: net < 0 ? -net : 0, // Ziffer 510
    empty: everyRow.length === 0 && entered.length === 0,
    ...(outsideLines.length > 0 ? { outsideTotals: outsideLines } : {}),
    reconciled: comparison.reconciled,
    reconciliation: comparison.reconciliation,
    bridge: comparison.bridge,
    // D198 point 7: the settlement feed's pre-filing findings (processor sales whose payout never reached
    // a bank line, sources whose pulls do not cover the period). A finding, never a block.
    settlement: settlementVatFindings(ctx, periodStart, periodEnd),
    inputTaxCheck: comparison.inputTaxCheck,
    ...(input.perLine === true ? { bookingLines } : {}),
  });
}

// --- Periods -----------------------------------------------------------------------------------

/**
 * r-due-date (12.12.2026): what `vat_periods` adds to each period about its due date. `statutoryDueDate` is
 * `vatStatutoryDueDate` (the one source); `extension` the current per-period extension (`vat_due_extend`);
 * `filingDueDate` the FILING date in force (the extension when one is set and later, else the statutory date;
 * the payment is never extended); `dueState` against the engine clock; `interestFrom` the day default interest
 * runs from (always the statutory date, Art. 87 Abs. 1 MWSTG). All derived at READ time from the current
 * `vat.due_rule`: a rule change applies to every open period at once.
 */
export interface VatPeriodDue {
  statutoryDueDate: string;
  extension: VatDueExtension | null;
  filingDueDate: string;
  dueState: VatDueState;
  interestFrom: string;
}

/** The extension in force for the state: only while it lies after the statutory date under the current rule. */
function filingOf(statutoryDueDate: string, extension: VatDueExtension | null): string | null {
  const filing = vatFilingDueDate(statutoryDueDate, extension?.extendedUntil ?? null);
  return filing === statutoryDueDate ? null : filing;
}

/** The workspace setting whose window `due_soon` uses: the same look-ahead as the checklist steps (D172). */
const DUE_WINDOW_SETTING = 'checklists.attention_window_days';

/**
 * The reporting periods of a year, derived from the configured method.
 *
 * MWSTG Art. 35 Abs. 1, verbatim from the consolidated version in force since 1.1.2025 (fedlex
 * SR 641.20, verified 2026-07-25):
 *
 *   "Innerhalb der Steuerperiode erfolgt die Abrechnung der Steuer vierteljährlich. Bei der
 *    Abrechnung nach Saldosteuersätzen (Art. 37 Abs. 1 und 2) erfolgt die Abrechnung halbjährlich."
 *
 * So quarterly is the unqualified default and the Saldosteuersatz carve-out is the only exception,
 * which is exactly the split below. The Steuerperiode itself is the CALENDAR year (Art. 34 Abs. 2),
 * and A00's fiscal-year setting does not move it: Art. 34 Abs. 3, which would let a taxable person
 * elect the Geschäftsjahr instead, is marked "Noch nicht in Kraft (AS 2009 5203)" and has never
 * entered into force. A fiscal-year MWST Steuerperiode is therefore not a thing to model.
 *
 * Art. 35 Abs. 1bis (in force since 1.1.2025) adds two frequencies ON APPLICATION to the ESTV: monthly and
 * annual. A person records the grant with its first day (`vat_filing_rhythm_set`, US-A07.18), and the periods
 * follow it from there; without a record this is the statutory default for the method and nothing else.
 */
export function listVatPeriods(ctx: WorkspaceContext, input?: { year?: string; filed?: boolean; savedViewId?: string }): Result {
  const viewed = applySavedView(ctx, 'vat_period', input ?? {});
  if (!viewed.ok) return viewed;
  const asked = viewed.filter;
  if (asked.filed !== undefined && typeof asked.filed !== 'boolean') return err('invalid_input', { field: 'filed' });
  const year = asked.year ?? bookThisYear(ctx);
  if (!YEAR_RE.test(year)) return err('invalid_input', { field: 'year', expected: 'YYYY' });
  if (!isMwstYear(year)) {
    return err('invalid_input', { field: 'year', expected: `YYYY from ${MWST_FIRST_YEAR}`, earliestYear: MWST_FIRST_YEAR });
  }

  const filing = listedYear(ctx, year);
  if ('needsConfig' in filing) return err('needs_vat_config', { method: filing.needsConfig });
  const { method, stubs } = filing;

  // "Filed" means every month of the period carries a hard lock applied by a filing (A03's
  // `vat_filed` reason). Reading the locks is what makes the flag true rather than claimed.
  const locked = new Map(
    (
      ctx.store.db
        .prepare("SELECT period, locked_at AS at FROM period_lock WHERE workspace_id = ? AND kind = 'hard' AND reason = 'vat_filed'")
        .all(ctx.workspaceId) as { period: string; at: string }[]
    ).map((r) => [r.period, r.at] as const),
  );

  const extensions = currentExtensions(ctx);
  const asOf = bookToday(ctx);
  const windowDays = getSetting<number>(ctx, DUE_WINDOW_SETTING);
  // US-A07.16: how many files (the ESTV's receipt) hang on each period.
  const fileCounts = new Map(
    (
      ctx.store.db
        .prepare(`SELECT f.entity_id AS id, COUNT(*) AS n FROM stored_file f WHERE f.workspace_id = ? AND f.entity_kind = 'vat_period' AND ${IS_HEAD('f')} GROUP BY f.entity_id`)
        .all(ctx.workspaceId) as { id: string; n: number }[]
    ).map((r) => [r.id, r.n] as const),
  );
  const boxesOn = getSetting<boolean>(ctx, VAT_ENTERED_BOXES_KEY);
  const periods = filing.periods.map(({ label, method: periodMethod }) => {
    const { keys, ...span } = listedPeriod(ctx, label)!;
    const p: VatPeriod = { label, periodStart: span.periodStart, periodEnd: span.periodEnd, months: [...span.months], filed: false };
    const filed = p.months.every((m) => locked.has(m));
    const statutoryDueDate = vatDueDateFor(ctx, p.periodEnd);
    const extension = extensions.get(label) ?? null;
    const due: VatPeriodDue = {
      statutoryDueDate,
      extension,
      filingDueDate: vatFilingDueDate(statutoryDueDate, extension?.extendedUntil ?? null),
      dueState: vatDueState({ statutoryDueDate, extendedUntil: filingOf(statutoryDueDate, extension), filed, asOf, windowDays }),
      interestFrom: statutoryDueDate,
    };
    const recordId = vatPeriodRecordId(ctx.workspaceId, label);
    // The day somebody marked it as filed, on the book's calendar: TILL never learns when the ESTV got it.
    const filedOn = filed ? bookDayOf(ctx, p.months.map((m) => locked.get(m) as string).sort().at(-1) as string) : null;
    return { ...p, ...keys, method: periodMethod, filed, filedOn, ...due, recordId, fileCount: fileCounts.get(recordId) ?? 0, ...(boxesOn && !filed ? { boxes: enterableBoxes(periodMethod, p.periodStart) } : {}) };
  }).filter((p) => asked.filed === undefined || p.filed === asked.filed);

  // `stubs`: the parts of a MWSTV Art. 81 Abs. 2 switch year no filing period covers (see
  // `filingPeriodsOfYear`); empty in every other year.
  return ok({ method, year, periods, stubs, ...registrationQuestion(ctx) });
}

/** The filing period `label` names, as `vat_periods` lists it, for the figures a person enters (US-A07.17). */
function boxPeriodOf(ctx: WorkspaceContext, label: string): Result<{ period: BoxPeriod }> {
  if (monthsOfVatPeriod(label) === null) return err('invalid_period', { period: label, expected: VAT_PERIOD_LABEL_EXPECTED, earliestYear: MWST_FIRST_YEAR });
  const listed = listVatPeriods(ctx, { year: label.slice(0, 4) });
  if (!listed.ok) return listed;
  const found = (listed.periods as (BoxPeriod & VatPeriod)[]).find((p) => p.label === label);
  if (found === undefined) return err('not_a_filing_period', { period: label, filingPeriods: (listed.periods as VatPeriod[]).map((p) => p.label) });
  return ok({ period: { label, method: found.method, periodStart: found.periodStart, periodEnd: found.periodEnd, filed: found.filed } });
}

export const enterVatBox = (ctx: WorkspaceContext, input: VatBoxAddInput): Result => addVatBox(ctx, input, (label) => boxPeriodOf(ctx, label));
export const takeBackVatBox = (ctx: WorkspaceContext, input: { id: unknown; idempotencyKey: unknown }): Result =>
  removeVatBox(ctx, input);

export const setVatFilingRhythm = (ctx: WorkspaceContext, input: VatFilingRhythmInput): Result => recordFilingRhythm(ctx, input);

// --- Filing --------------------------------------------------------------------------------------

/**
 * The way the last export of exactly this period showed its reductions, or undefined when the books do not know it.
 *
 * `vat_export_ech0217` is a read and stores nothing. What it leaves is the evidence of the period's checklist run:
 * the export row binds the hash of the return the file carried, and that hash differs between the two ways. So the way
 * is found by computing the return both ways and asking which one was bound. Bookings changed since then, or a period
 * without a reduction, match neither or both: then the books do not know, and nobody guesses.
 */
function exportedReductionsLine(ctx: WorkspaceContext, periodStart: string, periodEnd: string): VatReductionsLine | undefined {
  const row = ctx.store.db
    .prepare(
      `SELECT i.evidence_hash AS hash
         FROM checklist_run_item i JOIN checklist_run r ON r.id = i.run_id AND r.workspace_id = i.workspace_id
        WHERE i.workspace_id = ? AND r.template_id = 'vat_period' AND r.period_start = ? AND r.period_end = ?
          AND i.item_id = 'ech0217_exported' AND i.status = 'done' AND i.evidence_hash IS NOT NULL
        ORDER BY i.completed_at DESC, i.rowid DESC LIMIT 1`,
    )
    .get(ctx.workspaceId, periodStart, periodEnd) as { hash: string } | undefined;
  if (row === undefined) return undefined;
  const matching = VAT_REDUCTIONS_LINES.filter((reductionsLine) => {
    const ret = computeVatReturn(ctx, { periodStart, periodEnd, reductionsLine });
    return ret.ok && returnHashOf(ret as unknown as Record<string, unknown>) === row.hash;
  });
  return matching.length === 1 ? matching[0] : undefined;
}

/** One way with the two Ziffern that differ between the ways, in minor units. */
export interface ReductionsWay {
  reductionsLine: VatReductionsLine;
  ziffer200Minor: number;
  ziffer235Minor: number;
}

function reductionsWay(ctx: WorkspaceContext, periodStart: string, periodEnd: string, reductionsLine: VatReductionsLine): ReductionsWay {
  const ret = computeVatReturn(ctx, { periodStart, periodEnd, reductionsLine });
  const lines = ret.ok ? (ret as unknown as { lines: { code: string; baseMinor: number }[] }).lines : [];
  const base = (code: string): number => lines.find((l) => l.code === code)?.baseMinor ?? 0;
  return { reductionsLine, ziffer200Minor: base('200'), ziffer235Minor: base('235') };
}

/** What Ziffer 235 would show for the span on its own line; 0 when it holds no reduction or takes them all back. */
export function reductionsBaseMinor(ctx: WorkspaceContext, periodStart: string, periodEnd: string): number {
  if (reductionLineIds(ctx, periodStart, periodEnd).size === 0) return 0;
  return reductionsWay(ctx, periodStart, periodEnd, 'own_line').ziffer235Minor;
}

/** What a kept row holds of a span: the return as it stands now, and its Ziffer 235 base. An exception is the caller's. */
export function outcomeToKeep(ctx: WorkspaceContext, periodStart: string, periodEnd: string): KeptFigures {
  const answer = computeVatReturn(ctx, { periodStart, periodEnd });
  return { outcome: keptOutcomeOf(answer), baseMinor: answer.ok ? reductionsBaseMinor(ctx, periodStart, periodEnd) : null };
}

/** The way `vat_mark_filed` keeps when nobody states one, or null where the books cannot tell. */
export interface ReductionsChoice {
  baseMinor: number;
  reductionsLine: VatReductionsLine | null;
  /** Only beside a null: the way of the last recorded export, and the way of the setting today. */
  recorded?: VatReductionsLine;
  setting?: VatReductionsLine;
}

/**
 * The way an unstated filing keeps, or null when the period holds no reduction (then both ways are the same return).
 *
 * The last recorded export and the setting agree, or there is no such record: that way. They differ: NOBODY GUESSES.
 * An export after the setting changed may have left no record (its row waits for the Abstimmung a person signs again), so
 * the books cannot tell "not exported again" from "exported again".
 */
export function reductionsChoice(ctx: WorkspaceContext, periodStart: string, periodEnd: string): ReductionsChoice | null {
  const baseMinor = reductionsBaseMinor(ctx, periodStart, periodEnd);
  if (baseMinor === 0) return null;
  const setting = vatReductionsLineOf(ctx);
  const recorded = exportedReductionsLine(ctx, periodStart, periodEnd) ?? setting;
  return recorded === setting ? { baseMinor, reductionsLine: setting } : { baseMinor, reductionsLine: null, recorded, setting };
}

function reductionsLineNeeded(ctx: WorkspaceContext, period: string, choice: ReductionsChoice): Result {
  const { periodStart: start, periodEnd: end } = listedPeriod(ctx, period)!;
  const way = (line: VatReductionsLine) => reductionsWay(ctx, start, end, line);
  return err('reductions_line_needed', {
    field: 'reductionsLine',
    period,
    recorded: way(choice.recorded!),
    setting: way(choice.setting!),
    hint: 'The last recorded export of this period shows its credit notes, cash discounts and losses one way, the setting vat.reductions_line says the other, and a filing keeps its way for good. Look at the file that was sent: Ziffer 235 filled means own_line, no Ziffer 235 means in_200. State that as reductionsLine. A person in the Studio changes vat.reductions_line when the recorded export is right, or completes vat_return_computed, abstimmung_reviewed and ech0217_exported again when the setting is.',
  });
}

function reductionsLineRefusal(input: MarkVatPeriodFiledInput): Result | undefined {
  const stated = input?.reductionsLine;
  return stated === undefined || isVatReductionsLine(stated) ? undefined : err('invalid_input', { field: 'reductionsLine', expected: [...VAT_REDUCTIONS_LINES] });
}

export interface MarkVatPeriodFiledInput {
  period: string;
  /** How the return that was sent showed its Entgeltsminderungen (A07 §15). Left out: `reductionsChoice`. */
  reductionsLine?: VatReductionsLine;
  idempotencyKey: string;
}

function everyMonthFiled(ctx: WorkspaceContext, months: readonly string[]): boolean {
  const filed = ctx.store.db.prepare("SELECT 1 FROM period_lock WHERE workspace_id = ? AND period = ? AND kind = 'hard' AND reason = 'vat_filed'");
  return months.every((month) => filed.get(ctx.workspaceId, month) !== undefined);
}

/** D328: the refusal of a period that is still running. One filed already (by an older version, too early) is none: it replays. */
function periodNotEnded(ctx: WorkspaceContext, period: string, { periodEnd: end, months }: ListedPeriod): Result | undefined {
  const today = bookToday(ctx);
  if (end < today) return undefined;
  if (everyMonthFiled(ctx, months)) return undefined;
  return err('period_not_ended', {
    period,
    periodEnd: end,
    today,
    // A return can go out earlier when the liability ends inside the period (MWSTG Art. 71 Abs. 2). The book holds no
    // end of liability, and the seal would shut the days after it too, so the mark still waits.
    hint: `Mark ${period} once ${end} has passed. A final return that went to the ESTV earlier, because the tax liability ended inside the period, is marked here then too: the seal covers every month of the period.`,
  });
}

/** The refusal of a label that is no filing period of this book, or undefined. A year without a method gives no basis to judge. */
function notAFilingPeriod(ctx: WorkspaceContext, period: string): Result | undefined {
  const filing = listedYear(ctx, period.slice(0, 4));
  if (!('needsConfig' in filing) && !filing.labels.includes(period)) {
    const year = period.slice(0, 4);
    const touching = stubsTouching(filing.stubs, period);
    if (touching.length > 0) {
      // A method boundary inside the year cut a statutory period (today only a MWSTV Art. 81 Abs. 2
      // switch is written; a pre-O1 book can hold others), and this label touches the cut part.
      // TILL computes the stub correctly but has no label that covers exactly its days, so it seals
      // nothing rather than a month of a period that is not filed whole (critic R3-M1).
      const stub = touching[0]!;
      return err('switch_year_stub_not_modelled', {
        period,
        stub,
        stubs: touching,
        filingPeriods: filing.labels,
        reason: `In ${year} ${describeBoundaries(filing.boundaries)}, inside a statutory period, so ${stub.periodStart} to ${stub.periodEnd} is a ${stub.method} stub that no filing period covers. TILL computes it correctly (vat_return with periodStart ${stub.periodStart} and periodEnd ${stub.periodEnd}) but does not seal it: a seal claims a whole filed period, and no label names exactly these days. The filing periods of ${year} are ${describeFilingPeriods(filing.periods)}.`,
        hint: `File the stub in the ESTV ePortal (export it with vat_export_ech0217 for ${stub.periodStart} to ${stub.periodEnd} and periodDeviationApproved: true, the deviation such a stub needs), and mark the filing periods of ${year} here as they are filed.`,
      });
    }
    return err('not_a_filing_period', {
      period,
      method: methodOn(ctx, listedPeriod(ctx, period)!.periodStart).method,
      filingPeriods: filing.labels,
      reason: `The ${year} returns of this book are ${describeFilingPeriods(filing.periods)} (MWSTG Art. 35: quarterly, half-yearly under Saldosteuersätze, monthly or annual where the ESTV granted it${filing.boundaries.length > 0 ? `; ${describeBoundaries(filing.boundaries)}` : ''}), so ${period} is not one of them.`,
      hint: 'Mark the filing period the return covered, as vat_periods lists it for that year.',
    });
  }
  return undefined;
}

/** A gate before the mark (`gates.ts`) that refuses; a period filed already is not asked. */
function markStopped(ctx: WorkspaceContext, input: MarkVatPeriodFiledInput, listed: ListedPeriod): Result | undefined {
  return everyMonthFiled(ctx, listed.months) ? undefined : stoppedBy(MARK_GATES, ctx, listed, input);
}

/** Before an agent's filing waits for a person: an unknown way, a label the book never files and a running period are refused now, not at the approval (D158, D328). */
export function prevalidateMarkVatPeriodFiled(ctx: WorkspaceContext, input: MarkVatPeriodFiledInput): Result | undefined {
  const wrongWay = reductionsLineRefusal(input);
  if (wrongWay !== undefined) return wrongWay;
  const listed = listedPeriod(ctx, input?.period);
  return listed === null ? undefined : (notAFilingPeriod(ctx, input.period) ?? periodNotEnded(ctx, input.period, listed) ?? markStopped(ctx, input, listed));
}

/**
 * What an agent's Vorschlag to file carries (A07 §15): the way is settled when it is drafted, so the person approves what
 * the card shows and a setting changed since moves nothing. The doubtful case is refused before a Vorschlag exists.
 * Answers the input unchanged where there is nothing to state, or where the verb refuses it anyway.
 */
export function settleReductionsLine(ctx: WorkspaceContext, input: MarkVatPeriodFiledInput): { input: MarkVatPeriodFiledInput } | Result {
  if (input?.reductionsLine !== undefined || prevalidateMarkVatPeriodFiled(ctx, input) !== undefined) return { input };
  const listed = listedPeriod(ctx, input?.period);
  if (listed === null || everyMonthFiled(ctx, listed.months)) return { input };
  const choice = reductionsChoice(ctx, listed.periodStart, listed.periodEnd);
  if (choice === null) return { input };
  if (choice.reductionsLine === null) return reductionsLineNeeded(ctx, input.period, choice);
  return { input: { ...input, reductionsLine: choice.reductionsLine } };
}

/**
 * Record that the human filed a period, by applying A03's hard lock to each of its months.
 *
 * THIS TRANSMITS NOTHING. There is no ESTV submission API: eCH-0217 is a file format, not a
 * transport, and every Swiss vendor does what TILL does, which is produce a file a human uploads to
 * the ePortal. The most an agent can ever do for MWST is hand a valid file to a person, so this verb
 * records a fact about the world rather than performing an act in it.
 *
 * It mints NO journal entry (A07 never posts, P3 by absence) and writes no lock statement of its
 * own: A03's `lockPeriodSealed` (the internal twin of `lockPeriod`) is the single writer, called once per month because `period_lock` keys on
 * `YYYY-MM` or `YYYY` and a quarter is neither. Each delegated call carries its own derived
 * idempotency key in the writer's own scope, so a replay of the whole filing replays each lock and no
 * second row is minted, and a public `lock_period` can never pre-claim one. The answer's `locks` are
 * the rows read back after the write, and so is `reductionsLine`: the way the months keep (A07 §15), which is an
 * earlier filing's own where one stands, never merely what this call asked for. `reductionsBaseMinor` is what Ziffer 235
 * would show, 0 where the period holds no reduction and the way therefore says nothing.
 *
 * The call that seals at least one month also keeps the return as it stands then (US-A07.33, `keptReturn.ts`), in the same
 * transaction. `origin` says who sealed it and is the CALLER's word: an `origin` in the wire input is never read.
 */
export function markVatPeriodFiled(ctx: WorkspaceContext, input: MarkVatPeriodFiledInput, origin: SealOrigin = 'filed'): Result {
  if (typeof input?.idempotencyKey !== 'string' || input.idempotencyKey.length === 0) {
    return err('invalid_input', { field: 'idempotencyKey' });
  }
  const wrongWay = reductionsLineRefusal(input);
  if (wrongWay !== undefined) return wrongWay;
  const listed = listedPeriod(ctx, input?.period);
  if (listed === null) {
    return err('invalid_period', { period: input?.period, expected: VAT_PERIOD_LABEL_EXPECTED, earliestYear: MWST_FIRST_YEAR });
  }

  // ONLY A FILING PERIOD OF THAT YEAR'S METHOD CAN BE FILED (critic L2, 14.10.2026). A seal is a
  // statement that a return for exactly this span went to the ESTV; MWSTG Art. 35 Abs. 1 files
  // quarterly, and half-yearly under Saldosteuersätze, so a Saldo book's `Q3` or an effektiv book's
  // `H2` names a return that cannot exist. A year with no effektiv/Saldo method gives no basis to judge
  // and keeps the previous behaviour (the label's own months), as it did before.
  const wrongLabel = notAFilingPeriod(ctx, input.period);
  if (wrongLabel !== undefined) return wrongLabel;

  // A return covers a period that is over (D328, MWSTG Art. 71 Abs. 1: due after it), and the seal has no way back:
  // a running period would refuse its own bookings for good.
  const early = periodNotEnded(ctx, input.period, listed) ?? markStopped(ctx, input, listed);
  if (early !== undefined) return early;

  // ONE TRANSACTION FOR THE WHOLE FILING (critic R5-1 on cl-periods, D152, 04.10.2026). Every month is
  // sealed through the internal writer and then READ BACK: a month that does not end up {hard,
  // vat_filed} refuses the filing (`filing_seal_not_held`, naming it) and rolls back every month this
  // call wrote, so the answer can never claim a seal the books do not hold. Any other refusal of a
  // month rolls the filing back the same way: a period is filed whole or not at all.
  class FilingRefused {
    constructor(readonly result: Result) {}
  }
  const { periodStart: start, periodEnd: end } = listed;
  const months = [...listed.months];
  try {
    const { locks, reductionsLine } = ctx.store.tx(() => {
      // Read first and for every call: a period sealed already keeps the row of the call that sealed it, whatever this one states.
      const sealedAlready = everyMonthFiled(ctx, months);
      // The months keep the way the filed return showed its reductions, for good (`reductionsLine.ts`): as stated, else
      // the one way the recorded export and the setting agree on. Where they differ nothing is written.
      const choice = input.reductionsLine === undefined && !sealedAlready ? reductionsChoice(ctx, start, end) : null;
      if (choice !== null && choice.reductionsLine === null) throw new FilingRefused(reductionsLineNeeded(ctx, input.period, choice));
      const vatReductionsLine = input.reductionsLine ?? choice?.reductionsLine ?? vatReductionsLineOf(ctx);
      const kept = new Set<VatReductionsLine>();
      const held: { period: string; kind: string; reason: string | null }[] = [];
      for (const month of months) {
        // The engine-internal seal writer: `lock_period` refuses `vat_filed` from any caller (critic R4-1).
        const r = lockPeriodSealed(ctx, { period: month, reason: 'vat_filed', vatReductionsLine, idempotencyKey: `${input.idempotencyKey}:${month}` });
        if (!r.ok) throw new FilingRefused(r);
        const row = ctx.store.db
          .prepare('SELECT kind, reason, vat_reductions_line AS line FROM period_lock WHERE workspace_id = ? AND period = ?')
          .get(ctx.workspaceId, month) as { kind: string; reason: string | null; line: string | null } | undefined;
        if (row === undefined || row.kind !== 'hard' || row.reason !== 'vat_filed') {
          throw new FilingRefused(err('filing_seal_not_held', { period: input.period, month, kind: row?.kind ?? null, reason: row?.reason ?? null }));
        }
        held.push({ period: month, kind: row.kind, reason: row.reason });
        kept.add(keptReductionsLine(row.line));
      }
      // Null only where the months were sealed by separate filings that differ: no one way is true of the period then.
      const way = kept.size === 1 ? [...kept][0]! : null;
      if (!sealedAlready) {
        // After the seals: the return reads the way of the reductions from them. Its refusal, or its exception, is kept as a
        // record without figures, so a book whose return TILL cannot compute is marked as before.
        const { outcome, baseMinor } = outcomeOrFailed(() => outcomeToKeep(ctx, start, end));
        appendKeptReturn(ctx, {
          period: input.period,
          periodStart: start,
          periodEnd: end,
          origin,
          outcome,
          reductionsLine: way,
          reductionsBaseMinor: baseMinor,
          idempotencyKey: input.idempotencyKey,
        });
      }
      return { locks: held, reductionsLine: way };
    });
    // From the kept row where one stands, so a call repeated after a repair of the computation answers what the first one did.
    const kept = keptRowsOf(ctx, start, end).at(-1);
    const words =
      kept?.outcome === 'figures'
        ? { reductionsLine: kept.reductions_line, reductionsBaseMinor: kept.reductions_base_minor }
        : { reductionsLine, reductionsBaseMinor: reductionsBaseMinor(ctx, start, end) };
    return ok({ period: input.period, months, kind: 'hard', reason: 'vat_filed', ...words, locks });
  } catch (e) {
    if (e instanceof FilingRefused) return e.result;
    throw e;
  }
}
