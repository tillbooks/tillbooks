/**
 * A07's read models: the return, the periods, the bridge, and the refusals.
 *
 * Every parser here returns `null` on a shape it does not recognise rather than coercing, because a
 * coerced tax figure is a figure a human signs. Nothing in this file invents a number: the one
 * derivation it performs (the bridge) is subtraction over two figures the engine sent, and the one
 * classification it performs (period status) is a reading of two booleans.
 */

import { LEGACY_OF, fallbackLabel, formSections, type FormRowSpec } from './form-lines';
import { bookToday } from '../../lib/bookDay';
import { periodTitle, VAT_PERIOD_LABEL } from '../../lib/vatPeriodLabel';
import { taxedByFlatRate } from '../../../../src/core/vat/flatRate.js';

// --- the return ------------------------------------------------------------------------------

export interface ReturnLine {
  code: string;
  label: string;
  baseMinor: number;
  taxMinor: number;
  rateBp: number | null;
  kind: string | null;
  entryIds: string[];
}

export interface VatReturnView {
  method: 'effektiv' | 'saldo';
  timing: string;
  vintage: string;
  periodStart: string;
  periodEnd: string;
  lines: ReturnLine[];
  totalTaxDueMinor: number;
  totalInputTaxMinor: number;
  payableMinor: number;
  creditMinor: number;
  empty: boolean;
  /** `null` on Saldo, where the engine declines the comparison rather than failing it. */
  reconciled: boolean | null;
  /**
   * The Abstimmung bridge, DERIVED BY THE ENGINE (G22, D127: `src/core/vat/bridge.ts`) so the
   * "geprüft" step here and the `abstimmung_resolved` checklist check are one derivation. A payload
   * without it is a shape this surface refuses to read, but for one: a period kept as filed (US-A07.33) whose books
   * the engine cannot read today says so (`reconciliation.unavailable`), and then nothing is compared.
   */
  bridge: Bridge | null;
  reconciliation: {
    applicable: boolean;
    outputVatAccount: string;
    outputVatBookedMinor: number;
    driftMinor: number;
  };
  /**
   * D198: the settlement feed's pre-filing finding, null when the engine sent none (an older engine) or
   * found nothing. A finding, never a block: the return stands as computed.
   */
  settlement: SettlementFinding | null;
  /** US-A07.17: the figures a person entered, each in the direction of its box. */
  entered: EnteredBox[];
}

export interface EnteredBox {
  id: string;
  code: string;
  amountMinor: number;
  note: string;
}

function parseEntered(raw: unknown): EnteredBox[] {
  return asList(raw).flatMap((x) => {
    const e = asObject(x);
    return e !== null && typeof e.id === 'string' && typeof e.code === 'string' && typeof e.amountMinor === 'number'
      ? [{ id: e.id, code: e.code, amountMinor: e.amountMinor, note: typeof e.note === 'string' ? e.note : '' }]
      : [];
  });
}

/**
 * D198 stateless check S1: why a settlement event is listed in the pre-filing check
 * (`src/core/settlement/vatFindings.ts` `SETTLEMENT_CHECK_REASONS`, mirrored here: the browser bundle never
 * imports engine code).
 */
export const SETTLEMENT_REASONS = ['missing', 'booked_twice', 'amended', 'override_check'] as const;
export type SettlementReason = (typeof SETTLEMENT_REASONS)[number];

export interface SettlementFindingItem {
  eventId: string;
  kind: string;
  /** Null for an event the feed sent without a readable day: it is listed in every period. */
  day: string | null;
  /** Null for an event whose amount the feed sent unreadable. */
  amountMinor: number | null;
  vatMinor: number | null;
  reason: SettlementReason;
  /** True for an event dated before the period. */
  earlier: boolean;
}

const READING_FINDINGS = ['waiting', 'both_booked'] as const;
export type ReadingFindingKind = (typeof READING_FINDINGS)[number];
const SALE_FINDINGS = ['waits', 'booked_beside', 'payment_numbered', 'own_as_payment', 'payment_unplaced', 'payment_elsewhere', 'unknown_number', 'rest', 'left_out'] as const;
export type SaleFindingKind = (typeof SALE_FINDINGS)[number];
const PAIR_FINDINGS = ['waits', 'unstated', 'booked_beside', 'booked_unplaced', 'own_as_payment', 'payment_unplaced', 'payment_elsewhere', 'no_sale', 'no_refund'] as const;
export type PairFindingKind = (typeof PAIR_FINDINGS)[number];

/** One finding of a source over the days it touches. */
export interface SourceFinding<K extends string> {
  source: string;
  /** The other sources it is about, in words; empty where it is about this one alone. */
  others: string;
  what: K;
  from: string;
  to: string;
  events: number;
  amountMinor: number;
}

export interface SettlementFinding {
  /** Every listed event: the period's (missing, booked twice, amended, override to check) and the earlier ones. */
  items: SettlementFindingItem[];
  missingCount: number;
  earlierCount: number;
  doubleCount: number;
  amendedCount: number;
  /** Events marked handled outside the import that the feed changed since. */
  overrideCheckCount: number;
  /** The VAT of the period's missing events, each kind as a magnitude (never netted). */
  missingVatMinor: number;
  /** Test events with VAT the import left out, and their VAT magnitude (never netted). */
  testExcluded: { events: number; vatMinor: number };
  /** A42: events with VAT a person ignored in the Umsatz review, and their VAT magnitude (never netted). */
  ignored: { events: number; vatMinor: number };
  testResidueMinor: number;
  unrefundedTestSales: number;
  unreversedTestTransfers: number;
  bookedTest: number;
  /** Events the feed sent without an id: they can never be named. */
  unplaceable: number;
  gaps: { source: string; from: string; to: string }[];
  /** A43 §2a: one source read in two ways: what waits, and what both booked. */
  readings: SourceFinding<ReadingFindingKind>[];
  /** A43 §2b: sales that carry the number of an own invoice: what waits, what was booked beside it, what stayed open or out. */
  invoiceSales: SourceFinding<SaleFindingKind>[];
  /** A43 §2c: two sources that show the same money, or may. */
  sourcePairs: SourceFinding<PairFindingKind>[];
}

const asObject = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const asList = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const orZero = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

const nameOf = (r: Record<string, unknown>): string => `${String(r.system)} · ${String(r.processor)}`;

/** The findings of a source this page has words for; one it does not know is left out. */
function sourceFindings<K extends string>(list: unknown, kinds: readonly K[]): SourceFinding<K>[] {
  return asList(list).flatMap((x) => {
    const r = asObject(x);
    const what = kinds.find((w) => w === r?.what);
    if (r === null || what === undefined || typeof r.from !== 'string' || typeof r.to !== 'string') return [];
    return [{ source: nameOf(r), others: asList(r.others).map((o) => nameOf(asObject(o) ?? {})).join(', '), what, from: r.from, to: r.to, events: orZero(r.events), amountMinor: orZero(r.amountMinor) }];
  });
}

function itemOf(x: unknown, earlier: boolean): SettlementFindingItem | null {
  const s = asObject(x);
  if (s === null) return null;
  if (typeof s.eventId !== 'string') return null;
  if (!(typeof s.day === 'string' || s.day === null) || !(typeof s.amountMinor === 'number' || s.amountMinor === null)) return null;
  if (!(SETTLEMENT_REASONS as readonly string[]).includes(String(s.reason))) return null;
  return {
    eventId: s.eventId,
    kind: typeof s.kind === 'string' ? s.kind : '',
    day: s.day,
    amountMinor: s.amountMinor,
    vatMinor: typeof s.vatMinor === 'number' ? s.vatMinor : null,
    reason: s.reason as SettlementReason,
    earlier,
  };
}

/** The engine's `settlement` field, read defensively; null when absent or when it found nothing. */
export function parseSettlementFinding(raw: unknown): SettlementFinding | null {
  const f = asObject(raw);
  if (f === null || f.hasFindings !== true) return null;
  const items: SettlementFindingItem[] = [];
  const take = (list: unknown, earlier: boolean): void => {
    for (const x of asList(list)) {
      const item = itemOf(x, earlier);
      if (item !== null) items.push(item);
    }
  };
  take(f.missing, false);
  take(f.bookedTwice, false);
  take(f.amended, false);
  take(f.overrideCheck, false);
  take(f.earlier, true);
  const vat = asObject(f.missingVatMinor);
  const test = asObject(f.testExcluded);
  const activity = asObject(f.testActivity);
  let testEvents = 0;
  let testVat = 0;
  for (const k of ['sale', 'refund', 'input']) {
    const bucket = asObject(test?.[k]);
    testEvents += orZero(bucket?.events);
    testVat += Math.abs(orZero(bucket?.vatMinor));
  }
  const ignoredRaw = asObject(f.ignored);
  let ignoredEvents = 0;
  let ignoredVat = 0;
  for (const k of ['sale', 'refund', 'input']) {
    const bucket = asObject(ignoredRaw?.[k]);
    ignoredEvents += orZero(bucket?.events);
    ignoredVat += Math.abs(orZero(bucket?.vatMinor));
  }
  const gaps: SettlementFinding['gaps'] = [];
  for (const x of asList(f.uncoveredSources)) {
    const u = asObject(x);
    if (u === null) continue;
    for (const range of asList(u.gaps)) {
      const r = asObject(range);
      if (r !== null && typeof r.from === 'string' && typeof r.to === 'string') gaps.push({ source: `${String(u.system)} · ${String(u.processor)}`, from: r.from, to: r.to });
    }
  }
  return {
    items,
    missingCount: orZero(f.missingCount),
    earlierCount: orZero(f.earlierCount),
    doubleCount: asList(f.bookedTwice).length,
    amendedCount: asList(f.amended).length,
    overrideCheckCount: asList(f.overrideCheck).length,
    missingVatMinor: Math.abs(orZero(vat?.sale)) + Math.abs(orZero(vat?.refund)) + Math.abs(orZero(vat?.input)),
    testExcluded: { events: testEvents, vatMinor: testVat },
    ignored: { events: ignoredEvents, vatMinor: ignoredVat },
    testResidueMinor: orZero(activity?.testResidueMinor),
    unrefundedTestSales: asList(activity?.unrefundedTestSales).length,
    unreversedTestTransfers: asList(activity?.unreversedTestTransfers).length,
    bookedTest: asList(f.bookedTest).length,
    unplaceable: orZero(asObject(f.unplaceable)?.count),
    gaps,
    readings: sourceFindings(f.readings, READING_FINDINGS),
    invoiceSales: sourceFindings(f.invoiceSales, SALE_FINDINGS),
    sourcePairs: sourceFindings(f.sourcePairs, PAIR_FINDINGS),
  };
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function parseVatReturn(body: unknown): VatReturnView | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const method = str(b.method);
  if (method !== 'effektiv' && !taxedByFlatRate(method)) return null;
  if (!Array.isArray(b.lines)) return null;

  const recon = b.reconciliation;
  if (typeof recon !== 'object' || recon === null) return null;
  const r = recon as Record<string, unknown>;

  const totalTaxDueMinor = num(b.totalTaxDueMinor);
  const totalInputTaxMinor = num(b.totalInputTaxMinor);
  const payableMinor = num(b.payableMinor);
  const creditMinor = num(b.creditMinor);
  const unavailable = str(r.unavailable) !== null;
  const bookedMinor = unavailable ? 0 : num(r.outputVatBookedMinor);
  const driftMinor = unavailable ? 0 : num(r.driftMinor);
  if (
    totalTaxDueMinor === null ||
    totalInputTaxMinor === null ||
    payableMinor === null ||
    creditMinor === null ||
    bookedMinor === null ||
    driftMinor === null
  ) {
    return null;
  }

  const bridge = parseBridge(b.bridge);
  if (bridge === null && !unavailable) return null;

  const lines: ReturnLine[] = [];
  for (const raw of b.lines) {
    if (typeof raw !== 'object' || raw === null) return null;
    const l = raw as Record<string, unknown>;
    const code = str(l.code);
    const baseMinor = num(l.baseMinor);
    const taxMinor = num(l.taxMinor);
    if (code === null || baseMinor === null || taxMinor === null) return null;
    lines.push({
      code,
      label: str(l.label) ?? fallbackLabel(code, taxedByFlatRate(method)),
      baseMinor,
      taxMinor,
      rateBp: num(l.rateBp),
      kind: str(l.kind),
      entryIds: Array.isArray(l.entryIds) ? l.entryIds.filter((x): x is string => typeof x === 'string') : [],
    });
  }

  return {
    method,
    timing: str(b.timing) ?? 'soll',
    vintage: str(b.vintage) ?? 'current',
    periodStart: str(b.periodStart) ?? '',
    periodEnd: str(b.periodEnd) ?? '',
    lines,
    totalTaxDueMinor,
    totalInputTaxMinor,
    payableMinor,
    creditMinor,
    empty: b.empty === true,
    reconciled: typeof b.reconciled === 'boolean' ? b.reconciled : null,
    bridge,
    reconciliation: {
      applicable: r.applicable === true,
      outputVatAccount: str(r.outputVatAccount) ?? '',
      outputVatBookedMinor: bookedMinor,
      driftMinor,
    },
    settlement: parseSettlementFinding(b.settlement),
    entered: parseEntered(b.entered),
  };
}

// --- the rendered form -----------------------------------------------------------------------

export interface FormRow extends FormRowSpec {
  /** The turnover / Leistungen figure, or null when the box is empty (renders `-`). */
  baseMinor: number | null;
  /** The tax figure, or null when the box is empty. */
  taxMinor: number | null;
  /** Contributing entries, for the drill-down. Empty when there is nothing to drill into. */
  entryIds: string[];
  /** US-A07.17: the figures entered by hand into this Ziffer, as the form signs them. */
  entered?: EnteredBox[];
  /** True for a `bis 31.12.2023` row rendered beside its current sibling. */
  legacy: boolean;
}

export interface RenderedSection {
  titleKey: string;
  subheadKey?: string;
  rows: FormRow[];
  subRows: FormRow[];
}

/**
 * Fill the form skeleton from the payload.
 *
 * A `line` row with no matching Ziffer renders `-`: the ledger produced nothing of that kind. A
 * `total` row always renders a number, because a filer looking at "Zu bezahlender Betrag" needs to
 * tell zero from unknown, and on a declared box the answer is never unknown. A `uncomputed` row
 * renders `-` whatever the payload says, because TILL does not produce that figure at all.
 */
export function renderForm(view: VatReturnView): RenderedSection[] {
  const byCode = new Map(view.lines.map((l) => [l.code, l]));
  const used = new Set<string>();
  const saldo = taxedByFlatRate(view.method);
  const enteredIn = (code: string): Pick<FormRow, 'entered'> => {
    const minus = !saldo && (code === '415' || code === '420');
    const mine = view.entered.filter((e) => e.code === code).map((e) => (minus ? { ...e, amountMinor: -e.amountMinor } : e));
    return mine.length > 0 ? { entered: mine } : {};
  };

  const fill = (spec: FormRowSpec): FormRow[] => {
    if (spec.from === 'uncomputed') {
      return [{ ...spec, baseMinor: null, taxMinor: null, entryIds: [], legacy: false }];
    }
    if (spec.from === 'total') {
      const totals: Record<string, number> = {
        '399': view.totalTaxDueMinor,
        '479': view.totalInputTaxMinor,
        '500': view.payableMinor,
        '510': view.creditMinor,
      };
      const value = totals[spec.code] ?? 0;
      // 510 is a declared box the filer only fills when there IS a credit. A zero there is not the
      // same claim as a zero on 500, so it renders `-` rather than a nil credit.
      const show = spec.declared === true || value !== 0;
      return [{ ...spec, baseMinor: null, taxMinor: show ? value : null, entryIds: [], legacy: false }];
    }

    const out: FormRow[] = [];
    const current = byCode.get(spec.code);
    used.add(spec.code);
    out.push({
      ...spec,
      label: current?.label ?? spec.label,
      baseMinor: current === undefined ? (spec.declared === true ? 0 : null) : current.baseMinor,
      taxMinor:
        spec.column === 'turnover'
          ? null
          : current === undefined
            ? spec.declared === true
              ? 0
              : null
            : current.taxMinor,
      entryIds: current?.entryIds ?? [],
      ...enteredIn(spec.code),
      legacy: false,
    });

    const legacyCode = LEGACY_OF[spec.code];
    const legacy = legacyCode === undefined ? undefined : byCode.get(legacyCode);
    if (legacyCode !== undefined) used.add(legacyCode);
    if (legacy !== undefined) {
      out.push({
        ...spec,
        code: legacyCode as string,
        label: legacy.label,
        baseMinor: legacy.baseMinor,
        taxMinor: spec.column === 'turnover' ? null : legacy.taxMinor,
        entryIds: legacy.entryIds,
        legacy: true,
      });
    }
    return out;
  };

  const sections = formSections(view.method, view.periodEnd).map((section) => ({
    titleKey: section.titleKey,
    ...(section.subheadKey === undefined ? {} : { subheadKey: section.subheadKey }),
    rows: section.rows.flatMap(fill),
    subRows: (section.subRows ?? []).flatMap(fill),
  }));

  // A Ziffer the engine sent that the skeleton has no box for is APPENDED rather than dropped. A
  // figure with no box is money silently leaving the form, and the skeleton being out of date is a
  // reason to show the row loudly, not to hide it.
  const orphans = view.lines
    .filter((l) => !used.has(l.code))
    .map<FormRow>((l) => ({
      code: l.code,
      label: l.label || fallbackLabel(l.code, saldo),
      from: 'line',
      column: l.taxMinor === 0 ? 'turnover' : 'both',
      baseMinor: l.baseMinor,
      taxMinor: l.taxMinor === 0 ? null : l.taxMinor,
      entryIds: l.entryIds,
      legacy: false,
    }));
  if (orphans.length > 0) {
    sections.push({ titleKey: 'vat.return.section.unmapped', rows: orphans, subRows: [] });
  }

  return sections;
}

// --- the Abstimmung --------------------------------------------------------------------------

/**
 * The bridge, and it is ONE check rather than the three the design asked for.
 *
 * The engine compares Ziff. 399 against the movement on 2200 and sends nothing else: no input-tax
 * comparison, no net comparison, and no attribution of the difference to a cause. The design's §3.2
 * asks for three checks and §3.3 for classified causes. Rendering three headings over one figure, or
 * an "explained" row with nothing behind it, would be the surface claiming work the engine did not
 * do. So the bridge renders the check that exists, and the whole difference lands in `ungeklärt`,
 * which the design itself calls the honest degradation: the operator does more of the looking, and
 * the number they are looking at is real.
 *
 * ON SALDO THERE IS NO CHECK AT ALL, and the payload's `driftMinor` must not be shown. The recorded
 * one-rate Saldo fixture carries `applicable: false` beside a drift of CHF -532.29, which is not an
 * error: under Art. 37 the VAT invoiced and the VAT owed are different figures by construction. A
 * surface that printed that number would be reporting a discrepancy the engine explicitly declined
 * to compute.
 */
export type BridgeKind = 'match' | 'open' | 'notApplicable' | 'noAccount';

export interface Bridge {
  kind: BridgeKind;
  /** The account the engine compared against, for the copy. Empty when it could not find one. */
  account: string;
  returnMinor: number;
  bookedMinor: number;
  /** The part of the difference nothing explains. Zero on a match. */
  unexplainedMinor: number;
}

/**
 * SINCE G22 (D127) THE DERIVATION LIVES IN THE ENGINE (`src/core/vat/bridge.ts`, carried as
 * `vat_return.bridge`), so the checklist check `abstimmung_resolved` and this strip cannot disagree
 * on "geprüft". This accessor is kept for the call sites; it derives nothing.
 */
export function bridgeOf(view: VatReturnView): Bridge | null {
  return view.bridge;
}

const BRIDGE_KINDS: readonly BridgeKind[] = ['match', 'open', 'notApplicable', 'noAccount'];

function parseBridge(raw: unknown): Bridge | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const b = raw as Record<string, unknown>;
  const kind = str(b.kind);
  const returnMinor = num(b.returnMinor);
  const bookedMinor = num(b.bookedMinor);
  const unexplainedMinor = num(b.unexplainedMinor);
  if (kind === null || !(BRIDGE_KINDS as readonly string[]).includes(kind)) return null;
  if (returnMinor === null || bookedMinor === null || unexplainedMinor === null) return null;
  return { kind: kind as BridgeKind, account: str(b.account) ?? '', returnMinor, bookedMinor, unexplainedMinor };
}

// --- the periods -----------------------------------------------------------------------------

/** A recorded ESTV extension of the period's due date (`vat_due_extend`, r-due-extend). */
export interface VatDueExtensionView {
  extendedUntil: string;
  reason: string;
  by: string;
  at: string;
}

export type VatDueState = 'overdue' | 'due_soon' | 'extended' | null;

export interface VatPeriod {
  label: string;
  periodStart: string;
  periodEnd: string;
  months: string[];
  filed: boolean;
  /** The day it was marked as filed; null while it is not, and on an engine older than the field. */
  filedOn: string | null;
  /** The statutory date by the workspace's `vat.due_rule` (default `earliest`); null only on an engine older than the field. */
  statutoryDueDate: string | null;
  /** The FILING date in force: a later recorded extension, else the statutory date (the payment is never extended). */
  filingDueDate: string | null;
  dueState: VatDueState;
  extension: VatDueExtensionView | null;
  /** Default interest runs from here (Art. 87 MWSTG): always the statutory date. */
  interestFrom: string | null;
  /** US-A07.16: the period as a record files hang on (the ESTV's receipt), and how many do. Null on an older engine. */
  recordId: string | null;
  fileCount: number;
  /** US-A07.17: the Ziffern a person may enter a figure into; empty while the setting is off or the period is filed. */
  boxes: string[];
  /** What somebody said about its payment (`vat_periods` with `withPaid`). */
  payment: VatPaymentView | null;
}

export interface PaidStatement {
  period: string;
  statementId: string;
  netMinor: number | null;
  who: { kind: string; name: string | null };
  at: string;
}

function paidStatementOf(raw: unknown): PaidStatement | null {
  const s = (raw ?? {}) as Record<string, unknown>;
  const who = (s.who ?? {}) as Record<string, unknown>;
  const statementId = str(s.statementId);
  return statementId === null ? null : { period: str(s.period) ?? '', statementId, netMinor: typeof s.netMinor === 'number' ? s.netMinor : null, who: { kind: str(who.kind) ?? 'unknown', name: str(who.name) }, at: str(s.at) ?? '' };
}

export interface VatPaymentView {
  /** Somebody said it is paid. TILL never finds that out by itself. */
  marked: boolean;
  /** Filed, ended, and nobody said it. */
  asks: boolean;
  /** The period has ended. */
  canMark: boolean;
  /** The word that stands, with the sum the return had then. */
  statement: PaidStatement | null;
  /** Marks of other periods that speak for its months, after another rhythm or method. */
  saidFor: PaidStatement[];
  /** They speak for some of its months only: what is left of the sum, null when nobody can say it. Undefined: not the case. */
  restMinor?: number | null;
  /** The older filed periods nobody marked. */
  olderUnmarked: string[];
}

function paymentOf(raw: unknown): VatPaymentView | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const p = raw as Record<string, unknown>;
  return {
    marked: p.marked === true,
    asks: p.asks === true,
    canMark: p.canMark === true,
    statement: paidStatementOf(p.statement),
    saidFor: Array.isArray(p.saidFor) ? p.saidFor.map(paidStatementOf).filter((s): s is PaidStatement => s !== null) : [],
    ...(p.restMinor === undefined ? {} : { restMinor: typeof p.restMinor === 'number' ? p.restMinor : null }),
    olderUnmarked: Array.isArray(p.olderUnmarked) ? p.olderUnmarked.filter((l): l is string => typeof l === 'string') : [],
  };
}

function extensionOf(raw: unknown): VatDueExtensionView | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const e = raw as Record<string, unknown>;
  const extendedUntil = str(e.extendedUntil);
  if (extendedUntil === null) return null;
  return { extendedUntil, reason: str(e.reason) ?? '', by: str(e.by) ?? '', at: str(e.at) ?? '' };
}

function dueStateOf(raw: unknown): VatDueState {
  return raw === 'overdue' || raw === 'due_soon' || raw === 'extended' ? raw : null;
}

export interface VatPeriodsView {
  method: string;
  year: string;
  periods: VatPeriod[];
  /** US-A05.8: nobody said that the company is registered for VAT. */
  registrationOpen: boolean;
}

export function parseVatPeriods(body: unknown): VatPeriodsView | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (!Array.isArray(b.periods)) return null;
  const periods: VatPeriod[] = [];
  for (const raw of b.periods) {
    if (typeof raw !== 'object' || raw === null) return null;
    const p = raw as Record<string, unknown>;
    const label = str(p.label);
    const periodStart = str(p.periodStart);
    const periodEnd = str(p.periodEnd);
    if (label === null || periodStart === null || periodEnd === null) return null;
    periods.push({
      label,
      periodStart,
      periodEnd,
      months: Array.isArray(p.months) ? p.months.filter((m): m is string => typeof m === 'string') : [],
      filed: p.filed === true,
      filedOn: p.filed === true ? str(p.filedOn) : null,
      statutoryDueDate: str(p.statutoryDueDate),
      payment: paymentOf(p.payment),
      filingDueDate: str(p.filingDueDate) ?? str(p.statutoryDueDate),
      dueState: dueStateOf(p.dueState),
      extension: extensionOf(p.extension),
      interestFrom: str(p.interestFrom),
      recordId: str(p.recordId),
      fileCount: typeof p.fileCount === 'number' ? p.fileCount : 0,
      boxes: asList(p.boxes).filter((c): c is string => typeof c === 'string'),
    });
  }
  return { method: str(b.method) ?? '', year: str(b.year) ?? '', periods, registrationOpen: b.registrationOpen === true };
}

/**
 * The three words on screen, derived rather than stored.
 *
 * A07 §4 is explicit that a period has no lifecycle of its own beyond A03's lock, so this is a
 * reading of two facts: has the period ended, and does a filing lock exist. `listVatPeriods` sends
 * `filed` but no status word, so the derivation lives here and the agent face cannot speak it. That
 * is a real gap and it belongs in the read model (design finding F13), not a reason to store a state
 * A07 promised not to store.
 */
export type PeriodStatus = 'open' | 'ready' | 'filed';

export function statusOf(period: VatPeriod, todayIso: string): PeriodStatus {
  if (period.filed) return 'filed';
  return period.periodEnd >= todayIso ? 'open' : 'ready';
}

/**
 * Where the shown period stands in the journey, said as ONE step: the next thing the filer does
 * (D152, "Schritt 3 von 6: exportieren"). `step` is null once every step is behind them.
 *
 * Every input is a fact the surface already holds, and none of them is a click:
 *
 *   computed   the return came back with figures                               (step 1 behind)
 *   exported   the export verb returned a file for THIS period in this session, or the G22 run
 *              holds the engine's export evidence (`exportedAt`)               (step 3 behind)
 *   attested   the G22 run holds the human's ePortal attestation               (step 4 behind)
 *   marked     a `vat_filed` hard lock covers the period                       (step 5 behind)
 *   settlement A38's settlement read: null means it refused or has not answered, so there are five
 *              steps and no sixth to fake; `posted` puts step 6 behind
 *
 * STEP 2 IS NEVER THE NEXT STEP, and that is owner decision W2 rather than an omission. The
 * Abstimmung is TILL's own heuristic: it warns on its own line and never blocks the export or the
 * filing, so a difference does not hold the journey at "prüfen". The full strip still renders step 2
 * as not done while a difference is unexplained.
 *
 * `exported` from this session's verb is NOT the strip's "exportiert am": that tick stays on the
 * engine's recorded evidence alone (JourneyStrip). The verb answering with a file for this period
 * is enough to say what the filer does next; it is not enough to claim a done step.
 */
export interface JourneyFacts {
  computed: boolean;
  exported: boolean;
  attested: boolean;
  marked: boolean;
  settlement: { posted: boolean } | null;
}

export interface JourneyPosition {
  /** The next step, 1 to 6, or null when every step is done. */
  step: 1 | 3 | 4 | 5 | 6 | null;
  total: 5 | 6;
}

export function journeyPosition(facts: JourneyFacts): JourneyPosition {
  const total = facts.settlement === null ? 5 : 6;
  if (facts.marked) {
    if (facts.settlement === null || facts.settlement.posted) return { step: null, total };
    return { step: 6, total };
  }
  if (!facts.computed) return { step: 1, total };
  if (facts.attested) return { step: 5, total };
  if (facts.exported) return { step: 4, total };
  return { step: 3, total };
}

/** Whole days from one ISO day to another, negative when it is past. */
export function daysUntil(day: string, today: string): number {
  return Math.round((Date.parse(`${day}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
}

/** Today as an ISO day, on the book's calendar (`time.zone`), never UTC (engine-book-day EBD-7). */
export function todayIso(): string {
  return bookToday();
}

/** `2026-Q2` reads as `Q2/2026`, which is how a Swiss filer says it. */
export { periodTitle };

/** The periods as one range when none is missing between them («Q1/2025 bis Q2/2026»), else null. */
export function periodRange(labels: readonly string[]): { from: string; to: string } | null {
  const perYear: Record<string, number> = { M: 12, Q: 4, H: 2, Y: 1 };
  const at = [...labels].sort().map((label) => {
    const m = VAT_PERIOD_LABEL.exec(label);
    if (m === null) return null;
    const kind = (m[2] as string).charAt(0);
    return { kind, n: Number(m[1]) * (perYear[kind] as number) + Number((m[2] as string).slice(1)) };
  });
  if (at.length < 3 || !at.every((p, i) => p !== null && (i === 0 || (p.kind === at[i - 1]?.kind && p.n === (at[i - 1]?.n ?? 0) + 1)))) return null;
  const sorted = [...labels].sort();
  return { from: periodTitle(sorted[0] as string), to: periodTitle(sorted[sorted.length - 1] as string) };
}

/** «Quartale» where every period is one, else the general word. */
export const areQuarters = (labels: readonly string[]): boolean => labels.every((l) => /-Q[1-4]$/.test(l));

// --- refusals --------------------------------------------------------------------------------

/**
 * The blocked states, each a code the engine really sends.
 *
 * `istTiming` is NOT in the UX design: the slice assumes an Ist return computes, and
 * `abrechnung.ts` refuses with `unsupported` / `ist_timing_not_implemented` before reading a row,
 * because handing an Ist filer the Soll figures would be a wrong return that looks right. The
 * recorded fixture is the proof.
 *
 * `saldoRateNotValidForPeriod` is the code the engine actually emits. The design's copy deck names
 * `saldo_rate_off_ladder`, which no code path produces.
 */
export type RefusalKind =
  | 'needsConfig'
  | 'saldoSplit'
  | 'saldoRateNotValidForPeriod'
  | 'istTiming'
  | 'boxNotOnForm'
  | 'permissionDenied';

export interface Refusal {
  kind: RefusalKind;
  /** The configured Saldosteuersätze, on the split refusal only. */
  rates: { position: number; rateBp: number }[];
  /** The configured rate, on the ladder refusal only, in basis points. */
  rateBp: number | null;
  /** The entered figures whose box this method does not have, on that refusal only. */
  entered?: EnteredBox[];
}

export function refusalOf(body: unknown, status: number): Refusal | null {
  if (status === 403) return { kind: 'permissionDenied', rates: [], rateBp: null };
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  if (b.ok !== false) return null;
  switch (b.error) {
    case 'permission_denied':
      return { kind: 'permissionDenied', rates: [], rateBp: null };
    case 'needs_vat_config':
      return { kind: 'needsConfig', rates: [], rateBp: null };
    case 'saldo_activity_split_required': {
      const rates = Array.isArray(b.rates)
        ? b.rates.flatMap((r) => {
            if (typeof r !== 'object' || r === null) return [];
            const rec = r as Record<string, unknown>;
            const position = num(rec.position);
            const rateBp = num(rec.rateBp);
            return position === null || rateBp === null ? [] : [{ position, rateBp }];
          })
        : [];
      return { kind: 'saldoSplit', rates, rateBp: null };
    }
    case 'box_not_on_form':
      return { kind: 'boxNotOnForm', rates: [], rateBp: null, entered: parseEntered(b.entries) };
    case 'saldo_rate_not_valid_for_period':
      return { kind: 'saldoRateNotValidForPeriod', rates: [], rateBp: num(b.rateBp) };
    case 'unsupported':
      return b.reason === 'ist_timing_not_implemented'
        ? { kind: 'istTiming', rates: [], rateBp: null }
        : null;
    default:
      return null;
  }
}

/** `620` reads as `6.2`, the way the ESTV ladder is published. */
export function rateLabel(rateBp: number): string {
  return (rateBp / 100).toFixed(1);
}

// --- the eCH-0217 export ---------------------------------------------------------------------

/**
 * The file the ESTV upload takes, as `vat_export_ech0217` returns it.
 *
 * THE ENGINE SENDS THE XML AS TEXT, not base64. `export_statement` (A08) base64-encodes because it
 * ships PDF bytes; eCH-0217 is a UTF-8 document, so the response carries the markup itself and the
 * browser builds the Blob straight from the string. The saving half of the pattern is identical and
 * deliberately so: the ENGINE's `filename` and the ENGINE's `contentType`, never one this surface
 * invented, so the artifact has one naming scheme.
 */
export interface Ech0217Artifact {
  filename: string;
  contentType: string;
  xml: string;
  byteLength: number;
  /**
   * The ESTV's own recomputation, run by the engine and reported WITH the file.
   *
   * eCH-0217 carries no per-rate tax figure at all: each rate line is a bare (rate, turnover) pair
   * and `payableTax` is the only tax in the document, so the authority multiplies and compares. Any
   * gap between that and the booked tax is real, and it is the engine's whole reason for sending
   * this: a filer should meet it here rather than at the ESTV.
   */
  crossCheck: TaxCrossCheck | null;
}

export interface TaxCrossCheck {
  recomputedTaxMinor: number;
  engineTaxMinor: number;
  differenceMinor: number;
}

export function parseEch0217(body: unknown): Ech0217Artifact | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const filename = str(b.filename);
  const xml = str(b.xml);
  if (filename === null || xml === null || filename === '' || xml === '') return null;
  return {
    filename,
    contentType: str(b.contentType) ?? 'application/xml',
    xml,
    byteLength: num(b.byteLength) ?? xml.length,
    crossCheck: parseCrossCheck(b.taxCrossCheck),
  };
}

function parseCrossCheck(raw: unknown): TaxCrossCheck | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const c = raw as Record<string, unknown>;
  const recomputedTaxMinor = num(c.recomputedTaxMinor);
  const engineTaxMinor = num(c.engineTaxMinor);
  const differenceMinor = num(c.differenceMinor);
  if (recomputedTaxMinor === null || engineTaxMinor === null || differenceMinor === null) return null;
  return { recomputedTaxMinor, engineTaxMinor, differenceMinor };
}

/**
 * TWELVE REFUSAL CODES, FOUR REMEDIES. The grouping is by what the person does next, not by code.
 *
 * Twelve panels would be twelve ways of saying one of four things, and a filer on a statutory
 * deadline reads the remedy, not the taxonomy. The bands are:
 *
 *   uid        `needs_company_uid`, `invalid_company_uid`
 *              eCH-0217 names the UID on every declaration. Fix it on the company profile, export
 *              again. The only band where the export succeeds on the next click.
 *
 *   rateSplit  `ambiguous_rate_on_form_line`
 *              A per-rate Ziffer aggregated more than one rate and the schema has one slot for it.
 *              Fixed in the LEDGER (the tax codes behind those entries), so the band ends in the
 *              drill-down rather than in a settings link.
 *
 *   byHand     `unmapped_form_line`, `saldo_rates_exceed_form_lines`, `unsupported_base_currency`
 *              Three different causes, one true next step: this period cannot be expressed in
 *              eCH-0217 v2.0.0 at all, and the fallback (typing the figures into the ePortal) is
 *              always open. The cause line differs per code, the remedy does not.
 *
 *   recompute  `needs_vat_config`, `unsupported`, `saldo_activity_split_required`,
 *              `saldo_rate_not_valid_for_period`, `invalid_input`, `invalid_period`
 *              The six the export inherits from `computeVatReturn`. They are UNREACHABLE from a
 *              settled screen, because the button only exists once the return computed, and the same
 *              refusal would have replaced the whole form. Reaching one means the workspace changed
 *              underneath (a rate reconfigured in another tab). So the band does not restate the
 *              refusal in a second voice: it re-reads the return, and `RefusalPanel` then says it
 *              once, authoritatively.
 *
 * Anything else, including a transport failure, is `failed`: the file was not built and nothing was
 * changed. A retry is the whole remedy.
 */
export type ExportBand = 'uid' | 'box280' | 'rateSplit' | 'byHand' | 'recompute' | 'failed';

export interface ExportRefusal {
  band: ExportBand;
  /** The engine's own error code, which the `byHand` band needs to name the cause. */
  code: string;
  /** The Ziffern the refusal named, on the bands that name any. */
  codes: string[];
  /** The workspace's base currency, on `unsupported_base_currency` only. */
  baseCurrency: string | null;
  /** The configured Saldosteuersatz count, on `saldo_rates_exceed_form_lines` only. */
  configuredRates: number | null;
}

const RECOMPUTE_CODES = new Set([
  'needs_vat_config',
  'unsupported',
  'saldo_activity_split_required',
  'saldo_rate_not_valid_for_period',
  'invalid_input',
  'invalid_period',
]);

export function exportRefusalOf(body: unknown, status: number): ExportRefusal {
  const blank: ExportRefusal = { band: 'failed', code: '', codes: [], baseCurrency: null, configuredRates: null };
  if (typeof body !== 'object' || body === null) return blank;
  const b = body as Record<string, unknown>;
  const code = str(b.error) ?? '';
  const codes = Array.isArray(b.codes) ? b.codes.filter((c): c is string => typeof c === 'string') : [];
  const base = { code, codes, baseCurrency: str(b.baseCurrency), configuredRates: num(b.configuredRates) };

  // A 403 is the shell's own refusal and never carries an export code. It reads as a plain failure
  // here rather than being folded into a band that would offer a remedy the reader cannot perform.
  if (status === 403) return { ...blank, code: 'permission_denied' };
  if (code === 'needs_company_uid' || code === 'invalid_company_uid') return { band: 'uid', ...base };
  if (code === 'ambiguous_rate_on_form_line') return { band: 'rateSplit', ...base };
  if (code === 'unmapped_form_line' || code === 'saldo_rates_exceed_form_lines' || code === 'unsupported_base_currency') {
    return { band: 'byHand', ...base };
  }
  if (code === 'box_280_description') return { band: 'box280', ...base };
  if (RECOMPUTE_CODES.has(code)) return { band: 'recompute', ...base };
  return { ...blank, code };
}

/** One booking of a Ziffer drill page (`vat_period_checks`, r-all-rows, r-beleg-clip). */
export interface VatDrillRow {
  id: string;
  date: string;
  ref: string | null;
  description: string | null;
  receiptCount: number;
  /** By the Bank list's rule: no file and the statement is not the voucher. */
  needsReceipt: boolean;
  counterparty: string | null;
  /** The booking's own share of the Ziffer (Betrag, Steuer); null where the line carries no share per booking. */
  baseMinor: number | null;
  taxMinor: number | null;
}

/** The period's checks and, when a Ziffer is asked, one page of its bookings. */
export interface VatPeriodChecksView {
  bookings: number;
  withoutReceipt: { count: number; entryIds: string[] };
  openBankLines: number;
  drill: { code: string; total: number; offset: number; limit: number; rows: VatDrillRow[]; sum: { baseMinor: number; taxMinor: number | null } } | null;
  /** The bookings behind «Abstimmung offen» (round 4): each one's share of the difference, null when it matches. */
  difference: VatDifferenceView | null;
  /** Each Ziffer's drill set: a turnover Ziffer lists only the bookings with a share in it (round 4). */
  ziffern: Record<string, string[]>;
  /** The period holds a reduction and the engine cannot tell which way the sent return showed it (A07 §15). */
  asksReductions: boolean;
}

/** Where a return shows its reductions: the values of `vat.reductions_line`. */
export const REDUCTIONS_LINES = ['in_200', 'own_line'] as const;
export type ReductionsLine = (typeof REDUCTIONS_LINES)[number];

function asksReductions(raw: unknown): boolean {
  return typeof raw === 'object' && raw !== null && (raw as Record<string, unknown>).reductionsLine === null;
}

export interface VatDifferenceRow {
  id: string;
  date: string;
  ref: string | null;
  description: string | null;
  amountMinor: number;
}

export interface VatDifferenceView {
  differenceMinor: number;
  total: number;
  rows: VatDifferenceRow[];
  /** The rest no booking carries; its own row «nicht zugeordnet» when not zero. */
  unattributedMinor: number;
}

function parseDifference(raw: unknown): VatDifferenceView | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const d = raw as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const rows: VatDifferenceRow[] = [];
  for (const r of Array.isArray(d.rows) ? d.rows : []) {
    if (typeof r !== 'object' || r === null) continue;
    const o = r as Record<string, unknown>;
    const id = str(o.id);
    if (id === null) continue;
    rows.push({ id, date: str(o.date) ?? '', ref: str(o.ref), description: str(o.description), amountMinor: num(o.amountMinor) });
  }
  return { differenceMinor: num(d.differenceMinor), total: num(d.total), rows, unattributedMinor: num(d.unattributedMinor) };
}

export function parseVatPeriodChecks(body: unknown): VatPeriodChecksView | null {
  if (typeof body !== 'object' || body === null) return null;
  const b = body as Record<string, unknown>;
  const wr = (b.withoutReceipt ?? {}) as Record<string, unknown>;
  const ob = (b.openBankLines ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  let drill: VatPeriodChecksView['drill'] = null;
  if (typeof b.drill === 'object' && b.drill !== null) {
    const d = b.drill as Record<string, unknown>;
    const rows: VatDrillRow[] = [];
    for (const raw of Array.isArray(d.rows) ? d.rows : []) {
      if (typeof raw !== 'object' || raw === null) continue;
      const r = raw as Record<string, unknown>;
      const id = str(r.id);
      if (id === null) continue;
      const receiptCount = num(r.receiptCount);
      rows.push({
        id,
        date: str(r.date) ?? '',
        ref: str(r.ref),
        description: str(r.description),
        receiptCount,
        needsReceipt: typeof r.needsReceipt === 'boolean' ? r.needsReceipt : receiptCount === 0,
        counterparty: str(r.counterparty),
        baseMinor: typeof r.baseMinor === 'number' ? r.baseMinor : null,
        taxMinor: typeof r.taxMinor === 'number' ? r.taxMinor : null,
      });
    }
    const sumRaw = (d.sum ?? {}) as Record<string, unknown>;
    drill = {
      code: str(d.code) ?? '',
      total: num(d.total),
      offset: num(d.offset),
      limit: num(d.limit),
      rows,
      // An explicit null: the Ziffer has no Steuer box (200 to 299), so the Studio shows no tax figure for it.
      sum: { baseMinor: num(sumRaw.baseMinor), taxMinor: sumRaw.taxMinor === null ? null : num(sumRaw.taxMinor) },
    };
  }
  return {
    bookings: num(b.bookings),
    withoutReceipt: {
      count: num(wr.count),
      entryIds: Array.isArray(wr.entryIds) ? wr.entryIds.filter((x): x is string => typeof x === 'string') : [],
    },
    openBankLines: num(ob.count),
    drill,
    difference: parseDifference(b.difference),
    ziffern: parseZiffern(b.ziffern),
    asksReductions: asksReductions(b.reductions),
  };
}

/** `vat_period_checks.ziffern`: code to the ids its drill lists; anything malformed is dropped. */
function parseZiffern(raw: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [code, ids] of Object.entries(raw as Record<string, unknown>)) {
    if (Array.isArray(ids)) out[code] = ids.filter((x): x is string => typeof x === 'string');
  }
  return out;
}

/** What this page takes from `get_company_profile`, in the engine's own shape and no other: `{ ok, profile: {...} }`. */
export function parseCompanyFacts(body: unknown): { baseCurrency: string; mwstNo: string | null } | null {
  const profile = (body as { profile?: { baseCurrency?: unknown; mwstNo?: unknown } | null } | null)?.profile;
  if (profile == null || typeof profile.baseCurrency !== 'string' || profile.baseCurrency === '') return null;
  return { baseCurrency: profile.baseCurrency, mwstNo: typeof profile.mwstNo === 'string' && profile.mwstNo !== '' ? profile.mwstNo : null };
}
