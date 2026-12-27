/**
 * G22's read models for the Studio: the run summary (`checklist_list`), the run view (`checklist_get`)
 * and the period list (`vat_periods`). Every parser returns `null` on a shape it does not recognise
 * rather than coercing, because a row that reads "bestätigt" over a payload nobody could parse is the
 * defect family this repo keeps meeting. Nothing here derives a state: the engine derives every
 * status live and the surface renders the word for it.
 *
 * Leg 2 (D129): the four new item kinds ride the same view. A `choice` carries its options and the
 * live answer with its source; a `preview` carries the read's payload and hash; a `posting` carries
 * the probe (what the ledger proved); a `validation` carries the figures, the formula key and the
 * result. `excluded` is derived by the engine and mirrored here (`ItemStatus`), never stored.
 */

import localEn from './messages.en.json';
import globalEn from '../../i18n/en.json';
import { bookToday } from '../../lib/bookDay';
import { periodTitle as vatPeriodTitle } from '../../lib/vatPeriodLabel';

/** Mirrors the engine's `CHECKLIST_DERIVED_ITEM_STATUSES` (runs.ts): the stored triple plus `excluded`, derived, never stored. */
export type ItemStatus = 'open' | 'done' | 'skipped' | 'excluded';
export type RunStatus = 'open' | 'done' | 'abandoned';

export interface CheckResultView {
  key: string;
  passed: boolean | null;
  count: number | null;
  /** What waits in the year, per kind (`no_drafts_in_year`); empty for every other check. */
  kinds?: YearDraftView[];
}

export interface SignoffView {
  signoffId: string;
  kind: string;
  actorKind: string;
  actorName: string | null;
  evidenceRef: string;
  createdAt: string;
  stale: boolean;
}

export interface ChoiceOptionView {
  id: string;
  labelKey: string;
  consequenceKey: string;
}

export interface ChoiceAnswerView {
  optionId: string;
  source: 'human' | 'derived';
}

export interface PreviewView {
  ok: boolean;
  hash: string | null;
  error: string | null;
  payload: Record<string, unknown> | null;
  empty: boolean;
  postedBelow: boolean;
}

export interface ProbeView {
  key: string;
  /** `true`: the artefact stands; `false`: none; `null`: the probe could not look (`reason`). */
  found: boolean | null;
  reason: string | null;
  entryIds: string[];
  reversalDate: string | null;
  detail: Record<string, unknown>;
}

export type ValidationOutcome = 'pass' | 'fail' | 'unavailable';

export interface ValidationView {
  key: string;
  result: ValidationOutcome;
  /** An i18n key: the formula text is copy, never engine text. */
  formula: string;
  figures: Record<string, unknown>;
  explanation: string;
  reason: string | null;
  hash: string;
}

export interface ItemView {
  runItemId: string;
  itemId: string;
  position: number;
  title: string;
  ownerKind: string;
  evidenceKind: string;
  check: string | null;
  precondition: string | null;
  verb: string | null;
  deepLink: string | null;
  signoffKind: string | null;
  requiresEvidenceRef: boolean;
  prerequisiteItemIds: string[];
  dueAt: string | null;
  /** The last day to submit the accounts to the organ that approves them; no due date of the item itself. */
  submitBy: { date: string; onlyIfRegistered: boolean } | null;
  undeletable: boolean;
  status: ItemStatus;
  stale: boolean;
  blockedBy: string | null;
  checkResult: CheckResultView | null;
  preconditionResult: CheckResultView | null;
  completedByKind: string | null;
  completedByName: string | null;
  completedAt: string | null;
  evidenceRef: string | null;
  signoff: SignoffView | null;
  skipReason: string | null;
  // Leg 2
  options: ChoiceOptionView[] | null;
  derive: string | null;
  defaultOptionId: string | null;
  choice: ChoiceAnswerView | null;
  verbInput: string | null;
  verbInputValue: string | null;
  reverseVerb: string | null;
  probe: string | null;
  previewOf: string | null;
  validation: string | null;
  severity: 'block' | 'warn' | null;
  fixLink: string | null;
  excludedBy: { itemId: string; optionId: string } | null;
  previewResult: PreviewView | null;
  probeResult: ProbeView | null;
  validationResult: ValidationView | null;
}

export interface RunView {
  runId: string;
  templateId: string;
  templateLabel: string;
  periodKind: string;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  status: RunStatus;
  createdBy: string | null;
  createdAt: string | null;
  abandonReason: string | null;
  /** The book files no return for this period any more. `stands`: the run itself was not closed, so an answer on it can be taken back. */
  superseded?: boolean;
  stands?: boolean;
  nextItemId: string | null;
  openCount: number;
  doneCount: number;
  skippedCount: number;
  excludedCount: number;
  itemCount: number;
  anchorHash: string | null;
  items: ItemView[];
}

export interface RunSummary {
  runId: string;
  templateId: string;
  templateLabel: string;
  periodLabel: string;
  periodStart: string;
  periodEnd: string;
  status: RunStatus;
  createdBy: string | null;
  nextItemId: string | null;
  openCount: number;
  doneCount: number;
  skippedCount: number;
  itemCount: number;
}

export interface PeriodOption {
  label: string;
  periodStart: string;
  periodEnd: string;
  filed: boolean;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const rec = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const isStatus = (v: unknown): v is ItemStatus => v === 'open' || v === 'done' || v === 'skipped' || v === 'excluded';
const isRunStatus = (v: unknown): v is RunStatus => v === 'open' || v === 'done' || v === 'abandoned';

/** §H-ENUM: the kinds of record that can hold a year (`YEAR_DRAFT_KINDS`, `src/core/checklists/yearDrafts.ts`). Each has a word and a list. */
export const YEAR_DRAFT_KINDS = [
  'journal_entry',
  'accrual',
  'provision',
  'vendor_bill',
  'vendor_credit',
  'expense_claim',
  'inventory_valuation_run',
  'stocktake_session',
  'cycle_count_session',
  'goods_receipt_doc',
  'goods_receipt_doc_line',
  'supplier_return',
  'landed_cost_voucher',
  'reconciliation_match',
  'settlement_reading_row',
  'settlement_feed_event',
] as const;
export type YearDraftKind = (typeof YEAR_DRAFT_KINDS)[number];

/** What still waits in the year, per kind: how many, the first day of the year one of them waits on, and the day that one is dated. */
export interface YearDraftView {
  kind: YearDraftKind;
  count: number;
  oldest: string;
  dated: string;
}

export function parseYearDrafts(raw: unknown): YearDraftView[] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r): YearDraftView[] => {
    const k = rec(r);
    const kind = YEAR_DRAFT_KINDS.find((known) => known === k?.kind);
    const count = num(k?.count);
    const oldest = str(k?.oldest);
    return kind === undefined || count === null || oldest === null ? [] : [{ kind, count, oldest, dated: str(k?.dated) ?? oldest }];
  });
}

function parseCheck(raw: unknown): CheckResultView | null {
  const c = rec(raw);
  if (c === null) return null;
  const key = str(c.key);
  if (key === null) return null;
  return { key, passed: typeof c.passed === 'boolean' ? c.passed : null, count: num(c.count), kinds: parseYearDrafts(rec(c.detail)?.kinds) };
}

function parseSignoff(raw: unknown): SignoffView | null {
  const s = rec(raw);
  if (s === null) return null;
  const signoffId = str(s.signoffId);
  const kind = str(s.kind);
  const evidenceRef = str(s.evidenceRef);
  const createdAt = str(s.createdAt);
  if (signoffId === null || kind === null || evidenceRef === null || createdAt === null) return null;
  return { signoffId, kind, actorKind: str(s.actorKind) ?? 'unknown', actorName: str(s.actorName), evidenceRef, createdAt, stale: s.stale === true };
}

function parseOptions(raw: unknown): ChoiceOptionView[] | null {
  if (!Array.isArray(raw)) return null;
  const out: ChoiceOptionView[] = [];
  for (const o of raw) {
    const r = rec(o);
    const id = r === null ? null : str(r.id);
    if (r === null || id === null) return null;
    out.push({ id, labelKey: str(r.labelKey) ?? `checklists.choice.${id}`, consequenceKey: str(r.consequenceKey) ?? `checklists.choice.${id}.consequence` });
  }
  return out;
}

function parseChoice(raw: unknown): ChoiceAnswerView | null {
  const c = rec(raw);
  if (c === null) return null;
  const optionId = str(c.optionId);
  if (optionId === null) return null;
  return { optionId, source: c.source === 'human' ? 'human' : 'derived' };
}

function parsePreview(raw: unknown): PreviewView | null {
  const p = rec(raw);
  if (p === null) return null;
  return { ok: p.ok === true, hash: str(p.hash), error: str(p.error), payload: rec(p.payload), empty: p.empty === true, postedBelow: p.postedBelow === true };
}

function parseProbe(raw: unknown): ProbeView | null {
  const p = rec(raw);
  if (p === null) return null;
  const key = str(p.key);
  if (key === null) return null;
  return {
    key,
    found: typeof p.found === 'boolean' ? p.found : null,
    reason: str(p.reason),
    entryIds: strs(p.entryIds),
    reversalDate: str(p.reversalDate),
    detail: rec(p.detail) ?? {},
  };
}

function parseValidation(raw: unknown): ValidationView | null {
  const v = rec(raw);
  if (v === null) return null;
  const key = str(v.key);
  const result = v.result;
  const hash = str(v.hash);
  if (key === null || hash === null || (result !== 'pass' && result !== 'fail' && result !== 'unavailable')) return null;
  return { key, result, formula: str(v.formula) ?? `checklists.validation.${key}.formula`, figures: rec(v.figures) ?? {}, explanation: str(v.explanation) ?? '', reason: str(v.reason), hash };
}

export function parseItem(raw: unknown): ItemView | null {
  const i = rec(raw);
  if (i === null) return null;
  const runItemId = str(i.runItemId);
  const itemId = str(i.itemId);
  const position = num(i.position);
  const title = str(i.title);
  const ownerKind = str(i.ownerKind);
  const evidenceKind = str(i.evidenceKind);
  if (runItemId === null || itemId === null || position === null || title === null || ownerKind === null || evidenceKind === null) return null;
  if (!isStatus(i.status)) return null;
  const evidence = rec(i.evidence);
  const excludedBy = rec(i.excludedBy);
  const submitBy = rec(i.submitBy);
  const severity = i.severity === 'block' || i.severity === 'warn' ? i.severity : null;
  return {
    runItemId,
    itemId,
    position,
    title,
    ownerKind,
    evidenceKind,
    check: str(i.check),
    precondition: str(i.precondition),
    verb: str(i.verb),
    deepLink: str(i.deepLink),
    signoffKind: str(i.signoffKind),
    requiresEvidenceRef: i.requiresEvidenceRef === true,
    prerequisiteItemIds: strs(i.prerequisiteItemIds),
    dueAt: str(i.dueAt),
    submitBy: submitBy === null || str(submitBy.date) === null ? null : { date: submitBy.date as string, onlyIfRegistered: submitBy.onlyIfRegistered === true },
    undeletable: i.undeletable === true,
    status: i.status,
    stale: i.stale === true,
    blockedBy: str(i.blockedBy),
    checkResult: parseCheck(i.checkResult),
    preconditionResult: parseCheck(i.preconditionResult),
    completedByKind: str(i.completedByKind),
    completedByName: str(i.completedByName),
    completedAt: str(i.completedAt),
    evidenceRef: evidence === null ? null : str(evidence.ref),
    signoff: parseSignoff(i.signoff),
    skipReason: str(i.skipReason),
    options: parseOptions(i.options),
    derive: str(i.derive),
    defaultOptionId: str(i.defaultOptionId),
    choice: parseChoice(i.choice),
    verbInput: str(i.verbInput),
    verbInputValue: str(i.verbInputValue),
    reverseVerb: str(i.reverseVerb),
    probe: str(i.probe),
    previewOf: str(i.previewOf),
    validation: str(i.validation),
    severity,
    fixLink: str(i.fixLink),
    excludedBy: excludedBy === null || str(excludedBy.itemId) === null || str(excludedBy.optionId) === null ? null : { itemId: excludedBy.itemId as string, optionId: excludedBy.optionId as string },
    previewResult: parsePreview(i.previewResult),
    probeResult: parseProbe(i.probeResult),
    validationResult: parseValidation(i.validationResult),
  };
}

export function parseRun(body: unknown): RunView | null {
  const b = rec(body);
  if (b === null) return null;
  const runId = str(b.runId);
  const templateId = str(b.templateId);
  const periodLabel = str(b.periodLabel);
  const periodStart = str(b.periodStart);
  const periodEnd = str(b.periodEnd);
  if (runId === null || templateId === null || periodLabel === null || periodStart === null || periodEnd === null) return null;
  if (!isRunStatus(b.status) || !Array.isArray(b.items)) return null;
  const items: ItemView[] = [];
  for (const raw of b.items) {
    const item = parseItem(raw);
    if (item === null) return null;
    items.push(item);
  }
  return {
    runId,
    templateId,
    templateLabel: str(b.templateLabel) ?? templateId,
    periodKind: str(b.periodKind) ?? 'vat_period',
    periodLabel,
    periodStart,
    periodEnd,
    status: b.status,
    createdBy: str(b.createdBy),
    createdAt: str(b.createdAt),
    abandonReason: str(b.abandonReason),
    ...(b.superseded === true ? { superseded: true, stands: b.abandonedAt === null } : {}),
    nextItemId: str(b.nextItemId),
    openCount: num(b.openCount) ?? items.filter((i) => i.status === 'open').length,
    doneCount: num(b.doneCount) ?? items.filter((i) => i.status === 'done').length,
    skippedCount: num(b.skippedCount) ?? items.filter((i) => i.status === 'skipped').length,
    excludedCount: num(b.excludedCount) ?? items.filter((i) => i.status === 'excluded').length,
    itemCount: num(b.itemCount) ?? items.length,
    anchorHash: str(b.anchorHash),
    items,
  };
}

export function parseRunList(body: unknown): RunSummary[] | null {
  const b = rec(body);
  if (b === null || !Array.isArray(b.runs)) return null;
  const out: RunSummary[] = [];
  for (const raw of b.runs) {
    const r = rec(raw);
    if (r === null) return null;
    const runId = str(r.runId);
    const templateId = str(r.templateId);
    const periodLabel = str(r.periodLabel);
    const periodStart = str(r.periodStart);
    const periodEnd = str(r.periodEnd);
    if (runId === null || templateId === null || periodLabel === null || periodStart === null || periodEnd === null || !isRunStatus(r.status)) return null;
    out.push({
      runId,
      templateId,
      templateLabel: str(r.templateLabel) ?? templateId,
      periodLabel,
      periodStart,
      periodEnd,
      status: r.status,
      createdBy: str(r.createdBy),
      nextItemId: str(r.nextItemId),
      openCount: num(r.openCount) ?? 0,
      doneCount: num(r.doneCount) ?? 0,
      skippedCount: num(r.skippedCount) ?? 0,
      itemCount: num(r.itemCount) ?? 0,
    });
  }
  return out;
}

export function parsePeriods(body: unknown): PeriodOption[] | null {
  const b = rec(body);
  if (b === null || !Array.isArray(b.periods)) return null;
  const out: PeriodOption[] = [];
  for (const raw of b.periods) {
    const p = rec(raw);
    if (p === null) return null;
    const label = str(p.label);
    const periodStart = str(p.periodStart);
    const periodEnd = str(p.periodEnd);
    if (label === null || periodStart === null || periodEnd === null) return null;
    out.push({ label, periodStart, periodEnd, filed: p.filed === true });
  }
  return out;
}

/**
 * `2026-Q2` reads as `Q2/2026`, `2026-H1` as `H1/2026` (how a Swiss filer says a period), `2026-06`
 * as `06/2026` (a month), and a bare year stays `2026`.
 */
export function periodTitle(label: string): string {
  const month = /^(\d{4})-(\d{2})$/.exec(label);
  if (month !== null) return `${month[2]}/${month[1]}`;
  return vatPeriodTitle(label);
}

/** Today as an ISO day, on the book's calendar (`time.zone`), never UTC (engine-book-day EBD-7). */
export function todayIso(): string {
  return bookToday();
}

/** The last period that has ended, the Start dialog's default (row 1.1). */
export function lastEndedPeriod(periods: PeriodOption[], today: string): PeriodOption | null {
  const ended = periods.filter((p) => p.periodEnd < today);
  return ended[ended.length - 1] ?? null;
}

function endOfMonth(year: number, month: number): string {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return `${year}-${String(month).padStart(2, '0')}-${String(last).padStart(2, '0')}`;
}

/** The last `count` ended calendar months before `today`, newest first, as period options. */
export function lastEndedMonths(today: string, count: number): PeriodOption[] {
  const [y, m] = today.split('-').map(Number) as [number, number];
  const out: PeriodOption[] = [];
  let year = y;
  let month = m - 1;
  for (let i = 0; i < count; i += 1) {
    if (month === 0) {
      month = 12;
      year -= 1;
    }
    const label = `${year}-${String(month).padStart(2, '0')}`;
    out.push({ label, periodStart: `${label}-01`, periodEnd: endOfMonth(year, month), filed: false });
    month -= 1;
  }
  return out;
}

/**
 * The last `count` ended CALENDAR years before `today`, newest first. A workspace with a fiscal year
 * that does not start in January gets the engine's own bounds back on the run; the dialog only
 * offers the labels, and the engine refuses `period_not_ended` while a year is still running.
 */
export function lastEndedYears(today: string, count: number): PeriodOption[] {
  const y = Number(today.slice(0, 4));
  return Array.from({ length: count }, (_, i) => {
    const year = String(y - 1 - i);
    return { label: year, periodStart: `${year}-01-01`, periodEnd: `${year}-12-31`, filed: false };
  });
}

/** The engine's item id for the eCH-0217 export and the ePortal attestation, as the strip reads them. */
export const EXPORT_ITEM_ID = 'ech0217_exported';
export const ATTEST_ITEM_ID = 'eportal_filed';
export const VAT_PERIOD_TEMPLATE_ID = 'vat_period';
export const MONTH_CLOSE_TEMPLATE_ID = 'month_close';
export const YEAR_CLOSE_TEMPLATE_ID = 'year_close';
/** Q04 (D242): the two Lohn checklists, over a month and over a fiscal year. */
export const LOHN_MONAT_TEMPLATE_ID = 'lohn_monat';
export const LOHN_JAHR_TEMPLATE_ID = 'lohn_jahr';
/** The shipped templates in picker order (mirrors `CHECKLIST_TEMPLATES` in canon/index.ts). */
export const TEMPLATE_IDS = [VAT_PERIOD_TEMPLATE_ID, MONTH_CLOSE_TEMPLATE_ID, YEAR_CLOSE_TEMPLATE_ID, LOHN_MONAT_TEMPLATE_ID, LOHN_JAHR_TEMPLATE_ID] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];
/** The seal of the year (`close_year`): no undo, the consequence sentence on the row and the confirm. */
export const SEAL_ITEM_ID = 'year_sealed';
/** The typed bank balance the Q7 fallback reads (spec §10.5 item 6a). */
export const BANK_TYPED_ITEM_ID = 'bank_balance_typed';

/** One line of the bank point (spec G22 §12.1): an account of the chart in one currency against the bank. */
export interface BankLineView {
  /** How the engine's text names the line (§12.3): `1025 EUR`. */
  key: string;
  account: string;
  currency: string;
  booksMinor: number | null;
  bankMinor: number | null;
  from: string | null;
  status: string;
  name: string;
  banks: { bankAccountId: string; name: string; iban: string | null }[];
  /** A figure somebody typed that a later statement contradicts. */
  typedMinor: number | null;
  by: { kind: string; name: string | null } | null;
  at: string | null;
  note: string | null;
  openBankLines: number;
  /** Empty and never moved: shown on request, asked for nothing. */
  quiet: boolean;
  /** What to know before typing, a key of `closing.balances.hint`; null when the line needs none. */
  hint: string | null;
  /** Typed for other bank accounts than stand here now, or (`day`) from a statement read before the bank account was changed: it counts once somebody says it again. */
  proposal: { minor: number; at: string | null; day: string | null } | null;
}

/**
 * The lines a person is asked about, null when the answer has none: another validation, or a year sealed before §12.
 * `all`: the empty accounts without a movement too, where the company shows them.
 */
export function bankLinesOf(figures: Record<string, unknown> | undefined, all = false): BankLineView[] | null {
  if (!Array.isArray(figures?.lines)) return null;
  const minor = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  return (figures.lines as Record<string, unknown>[])
    .filter((l) => all || l.quiet !== true)
    .map((l) => ({
      key: str(l.key) ?? `${String(l.account).replace(/\s+/g, '')} ${String(l.currency)}`,
      account: String(l.account),
      currency: String(l.currency),
      booksMinor: minor(l.booksMinor),
      bankMinor: minor(l.bankMinor),
      from: str(l.from),
      status: String(l.status),
      name: str(l.name) ?? '',
      banks: (Array.isArray(l.banks) ? (l.banks as Record<string, unknown>[]) : []).map((b) => ({ bankAccountId: String(b.bankAccountId), name: str(b.bank) ?? str(b.name) ?? '', iban: str(b.iban) })),
      typedMinor: minor(l.typedMinor),
      by: l.by === undefined || l.by === null ? null : { kind: str(l.byKind) ?? 'unknown', name: str(l.byName) },
      at: str(l.at),
      note: str(l.note),
      openBankLines: minor(l.openBankLines) ?? 0,
      quiet: l.quiet === true,
      hint: str(l.reason) ?? str(l.hint),
      proposal: proposalOf(l.proposal),
    }));
}

function proposalOf(raw: unknown): BankLineView['proposal'] {
  const { minor, at, day } = (raw ?? {}) as Record<string, unknown>;
  return typeof minor === 'number' ? { minor, at: str(at), day: str(day) } : null;
}

/** How the engine takes a figure (§12.3), for the lines still open, two at most: `1020 CHF 1234.50; 1025 EUR 1234.50`. */
export function bankFigureExample(lines: readonly BankLineView[]): string {
  const open = lines.filter((l) => l.status !== 'equal' && l.status !== 'confirmed');
  const digits = (currency: string): number => new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
  return (open.length > 0 ? open : lines)
    .slice(0, 2)
    .map((l) => `${l.key} ${(1234.5).toFixed(digits(l.currency))}`)
    .join('; ');
}

/**
 * The rows whose due date is a statutory rule, rendered "Frist" (the article in the tooltip); every
 * other date is product pacing and reads "empfohlen bis". Mirrors the `deadlineRule` fields of the
 * shipped templates, which `checklist_get` does not carry per item.
 */
export const STATUTORY_ITEMS: ReadonlySet<string> = new Set(['eportal_filed', 'period_locked', 'settlement_booked', 'vat_settled', 'umsatzabstimmung', 'berichtigung_filed', 'gv_approved', 'year_sealed']);

/** The prefix of a seeded auto-start rule id (`autostart.ts`); the run's `created_by` when a rule started it. */
const AUTOSTART_PREFIX = 'builtin:checklist_autostart:';

/** The template a seeded rule id was seeded for, or null when a person or an agent started the run. */
export function autostartTemplateOf(createdBy: string | null): string | null {
  if (createdBy === null || !createdBy.startsWith(AUTOSTART_PREFIX)) return null;
  const rest = createdBy.slice(AUTOSTART_PREFIX.length);
  const template = rest.split(':')[0];
  return template === undefined || template === '' ? null : template;
}

/**
 * Is `key` a catalogue key? The i18n `t()` logs a console error on a miss, and the row bodies resolve
 * labels that MAY be missing (a figure the engine added, a verb without a human label), so every such
 * lookup asks first and falls back silently. The en catalogues are the key sets (every locale mirrors
 * them, `test/guidance` and the i18n parity guard hold that).
 */
/** What a refusal's sentence names: the open year in the way, else the period it is about. */
export function refusalDetailOf(body: Record<string, unknown>): string | null {
  return typeof body.openYear === 'string' ? body.openYear : typeof body.period === 'string' ? body.period : null;
}

/** The company's own steps a close still waits for (`own_steps_open`), by the names it gave them. */
export function openStepsOf(body: Record<string, unknown>): string {
  const steps = Array.isArray(body.steps) ? body.steps : [];
  return steps.map((step) => (step as { title?: unknown }).title).filter((title) => typeof title === 'string').join(', ');
}

export function knownKey(key: string): boolean {
  const walk = (root: unknown): boolean => {
    let cursor: unknown = root;
    for (const part of key.split('.')) {
      if (typeof cursor !== 'object' || cursor === null || !(part in (cursor as Record<string, unknown>))) return false;
      cursor = (cursor as Record<string, unknown>)[part];
    }
    return typeof cursor === 'string';
  };
  return walk(localEn) || walk(globalEn);
}

/** The engine's `consequenceKey` (`checklists.choice.<x>.consequence`) as the catalogue spells it (`checklists.choiceConsequence.<x>`). */
export function consequenceKeyOf(labelKey: string): string {
  return labelKey.replace(/^checklists\.choice\./, 'checklists.choiceConsequence.');
}

/** The engine's formula key (`checklists.validation.<key>.formula`) as the catalogue spells it (`checklists.formula.<key>`). */
export function formulaKeyOf(validationKey: string): string {
  return `checklists.formula.${validationKey}`;
}

/** `Minor` figures a validation or a preview carries, rendered as money; everything else as text. */
export function isMinorKey(key: string): boolean {
  return /Minor$/.test(key);
}
