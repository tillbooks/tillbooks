/**
 * A15, Mahnwesen: the view model and the parsers between the engine's answers and the surface.
 *
 * Every figure rendered on the surface is the ENGINE's: nothing here computes money, levels, or
 * overdue days, it only narrows the wire shape and refuses what it does not recognise (a `null`
 * parse renders the error state, never a half-table). The parsers read exactly the fields the
 * engine sends; a field the engine renamed becomes a visible failure here rather than an
 * `undefined` rendered as blank.
 */

import { bookDayIn, type BookTimeZone } from '../../lib/bookDay';

export const DUNNING_RUN_STATUSES = ['proposed', 'issued', 'sent'] as const;
export type DunningRunStatus = (typeof DUNNING_RUN_STATUSES)[number];

/** K-31 f2: the distinct cause a named invoice changed since the run was issued; D169 adds the
 *  run's fee reversed while the frozen letter still demands it; the D254 owner's answer 2 after the landing
 *  (08.12.2026) adds, on a posting refusal only, a letter posted before a fee reversal re-froze it without the fee. */
export const DUNNING_ITEM_CHANGES = ['paid', 'partially_paid', 'cancelled', 'credited', 'fee_reversed', 'letter_refrozen'] as const;
export type DunningItemChange = (typeof DUNNING_ITEM_CHANGES)[number];

function parseChange(value: unknown): DunningItemChange | null {
  return typeof value === 'string' && (DUNNING_ITEM_CHANGES as readonly string[]).includes(value)
    ? (value as DunningItemChange)
    : null;
}

export interface DunningLevelConfig {
  level: 1 | 2 | 3;
  daysOverdue: number;
  /**
   * The minimum days after the previous level's letter issued before this level is reached (K-60).
   * Level 1 is never interval-gated. Defaults to 10 for a config that predates the field.
   */
  minIntervalDays: number;
  /** D233 (US-A15.8): the payment window the letter names (letter date plus these days). Defaults to 10. */
  deadlineDays: number;
  /** A positive fee always BOOKS (C6: the letter demands exactly what books). */
  feeMinor: number;
  bookFee: boolean;
  feeIncomeAccountId: string | null;
  showInterest: boolean;
  interestBp: number;
  templateKey: string;
}

export type DunningRefreezeMode = 're-issue' | 'hold';
export type DunningLetterDate = 'run_date' | 'today';

export interface DunningConfigView {
  levels: DunningLevelConfig[];
  configured: boolean;
  interestFloorBp: number;
  /** D174: the registry settings in force (`dunning.refreeze`, `dunning.letter_date`). */
  refreeze: DunningRefreezeMode;
  letterDate: DunningLetterDate;
  // The book's `time.zone` is NOT carried here (the zone seam re-cut): the surface reads the Studio's one seam.
}

/** The zones `time.zone` offers (the engine's `TIME_ZONES`); one type with the Studio's book-day helper. */
export type { BookTimeZone };

/** D174: a per-run override of the re-freeze settings, with its required reason. */
export interface DunningRefreezeOverride {
  refreeze: DunningRefreezeMode;
  letterDate: DunningLetterDate;
  /** D204: optional; sent only when the person wrote one. */
  overrideReason?: string;
}

export interface DunningItemView {
  documentId: string;
  debtorId: string;
  debtorName: string | null;
  number: string | null;
  level: number;
  currency: string;
  overdueMinor: number;
  /** The fee the POLICY charges at this level, frozen at issue. What the letter asked for may differ. */
  feeMinor: number;
  /**
   * D73's frozen demand: the fee THIS letter actually asks for, snapshotted at issue.
   *
   * It equals `feeMinor` exactly when the fee booked at issue, and stays 0 for a fee a period lock
   * deferred, even after the C8 recovery books it later. It is therefore the ONLY honest figure for
   * an issued run's fee column: `feeMinor` there would print a franc amount the debtor's letter
   * never mentions (critic N6).
   */
  demandedFeeMinor: number;
  /** True when the fee is on the ledger; a period-skipped fee is recorded but demanded by nothing. */
  feeBooked: boolean;
  interestMinor: number | null;
  daysOverdue: number;
  dueDate: string | null;
  sentAt: string | null;
  sendError: string | null;
  /**
   * K-31: the distinct cause this named invoice changed since the run was ISSUED, or null when it is
   * unchanged. The engine computes it as of today from the live OP-Liste, so the review table can
   * warn the operator BEFORE they manually mail or download a letter that names a paid, partially
   * paid, cancelled or credited invoice. The frozen figures are never rewritten (D73).
   */
  changeSinceIssue: DunningItemChange | null;
}

export interface DunningDebtorGroup {
  debtorId: string;
  debtorName: string | null;
  itemCount: number;
  maxLevel: number;
  totalsByCurrency: Record<string, number>;
  sent: boolean;
  sendError: string | null;
  /** D254 item 5: the day a person marked this letter as sent by post (it then counts as sent), or null. */
  postedOn: string | null;
  /** D254 owner answer A: the day its email was delivered, or null; beside `postedOn` when it was posted and emailed. */
  emailedOn: string | null;
  /** D254 critic r3: posted while its email was on the wire, and that email never settled: it may have arrived too. */
  emailUnsettled: boolean;
  /** K-31 f1: true when ANY invoice this letter names changed since issue, so the letter is held. */
  changedSinceIssue: boolean;
  /** The first changed invoice's distinct cause, for the per-letter warning; null when unchanged. */
  changeReason: DunningItemChange | null;
  /** Every invoice on this letter that changed since issue. */
  changedDocumentIds: string[];
  /** D174: the unsent letter was re-issued without the run's reversed fee (now sendable). */
  reissuedWithoutFee: boolean;
  /** D174 (Q9): the date this letter carries; differs from the run date only when re-issued under `today`. */
  letterDate: string | null;
  /** D233 (US-A15.8): the payment deadline the letter names (the latest of its items), or null. */
  payByDate: string | null;
  /** D233 (US-A15.7): true when the party blocks were frozen at issue ("Stand bei Ausstellung"). */
  partiesFrozen: boolean;
  /**
   * C00 x D233: the frozen blocks exist but are withheld from this caller (the debtor was erased; only a person
   * holding export reads them). Read from `snapshotRefused`, never inferred from a null snapshot.
   */
  partiesWithheld: boolean;
}

export interface DunningRunView {
  runId: string;
  runDate: string;
  status: DunningRunStatus;
  feeEntryId: string | null;
  feeSkippedReason: string | null;
  /** D169: the mirror that reversed the run's fee (derived by the engine from the ledger), or null. */
  feeReversalEntryId: string | null;
  /** C3: the member seat that proposed the run, from `dunning_run.created_by`. Null when unnamed. */
  createdBy: string | null;
  /** C3: when the run was proposed, from `dunning_run.created_at`. Null on a legacy row. */
  createdAt: string | null;
  issuedAt: string | null;
  sentAt: string | null;
  items: DunningItemView[];
  debtors: DunningDebtorGroup[];
}

export interface DunningRunSummary {
  runId: string;
  runDate: string;
  status: DunningRunStatus;
  itemCount: number;
  debtorCount: number;
  maxLevel: number;
  feeEntryId: string | null;
  feeSkippedReason: string | null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isStatus(value: unknown): value is DunningRunStatus {
  return typeof value === 'string' && (DUNNING_RUN_STATUSES as readonly string[]).includes(value);
}

function parseLevel(value: unknown): DunningLevelConfig | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const level = num(raw.level);
  const daysOverdue = num(raw.daysOverdue);
  const feeMinor = num(raw.feeMinor);
  const interestBp = num(raw.interestBp);
  if (level === null || daysOverdue === null || feeMinor === null || interestBp === null) return null;
  if (level !== 1 && level !== 2 && level !== 3) return null;
  // K-60: a response from before this field existed omits it; read it as the shipped default (10)
  // rather than rejecting the whole config.
  const minIntervalDays = num(raw.minIntervalDays) ?? 10;
  const deadlineDays = num(raw.deadlineDays) ?? 10;
  return {
    level,
    daysOverdue,
    minIntervalDays,
    deadlineDays,
    feeMinor,
    bookFee: raw.bookFee === true,
    feeIncomeAccountId: str(raw.feeIncomeAccountId),
    showInterest: raw.showInterest === true,
    interestBp,
    templateKey: str(raw.templateKey) ?? 'standard',
  };
}

export function parseConfig(body: Record<string, unknown>): DunningConfigView | null {
  if (!Array.isArray(body.levels)) return null;
  const levels: DunningLevelConfig[] = [];
  for (const raw of body.levels) {
    const level = parseLevel(raw);
    if (level === null) return null;
    levels.push(level);
  }
  const interestFloorBp = num(body.interestFloorBp);
  if (levels.length !== 3 || interestFloorBp === null) return null;
  // D174: the settings ride the config read; an absent or unknown value reads as the registry default.
  const settings = typeof body.settings === 'object' && body.settings !== null ? (body.settings as Record<string, unknown>) : {};
  const refreeze: DunningRefreezeMode = settings.refreeze === 'hold' ? 'hold' : 're-issue';
  const letterDate: DunningLetterDate = settings.letterDate === 'today' ? 'today' : 'run_date';
  // The config's own `settings.timeZone` is ignored (the zone seam re-cut): a copy taken here went stale when the
  // zone changed while the screen was open. Today is cut through the Studio's one seam (`lib/bookDay`).
  return { levels, configured: body.configured === true, interestFloorBp, refreeze, letterDate };
}

function parseItem(value: unknown): DunningItemView | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const documentId = str(raw.documentId);
  const debtorId = str(raw.debtorId);
  const level = num(raw.level);
  const currency = str(raw.currency);
  const overdueMinor = num(raw.overdueMinor);
  const feeMinor = num(raw.feeMinor);
  const demandedFeeMinor = num(raw.demandedFeeMinor);
  const daysOverdue = num(raw.daysOverdue);
  if (
    documentId === null ||
    debtorId === null ||
    level === null ||
    currency === null ||
    overdueMinor === null ||
    feeMinor === null ||
    demandedFeeMinor === null ||
    daysOverdue === null
  ) {
    return null;
  }
  return {
    documentId,
    debtorId,
    debtorName: str(raw.debtorName),
    number: str(raw.number),
    level,
    currency,
    overdueMinor,
    feeMinor,
    demandedFeeMinor,
    feeBooked: raw.feeBooked === true,
    interestMinor: num(raw.interestMinor),
    daysOverdue,
    dueDate: str(raw.dueDate),
    sentAt: str(raw.sentAt),
    sendError: str(raw.sendError),
    changeSinceIssue: parseChange(raw.changeSinceIssue),
  };
}

function parseGroup(value: unknown): DunningDebtorGroup | null {
  if (typeof value !== 'object' || value === null) return null;
  const raw = value as Record<string, unknown>;
  const debtorId = str(raw.debtorId);
  const itemCount = num(raw.itemCount);
  const maxLevel = num(raw.maxLevel);
  if (debtorId === null || itemCount === null || maxLevel === null) return null;
  const totals = raw.totalsByCurrency;
  if (typeof totals !== 'object' || totals === null) return null;
  const totalsByCurrency: Record<string, number> = {};
  for (const [currency, amount] of Object.entries(totals as Record<string, unknown>)) {
    const minor = num(amount);
    if (minor === null) return null;
    totalsByCurrency[currency] = minor;
  }
  const changedDocumentIds = Array.isArray(raw.changedDocumentIds)
    ? raw.changedDocumentIds.filter((id): id is string => typeof id === 'string')
    : [];
  return {
    debtorId,
    debtorName: str(raw.debtorName),
    itemCount,
    maxLevel,
    totalsByCurrency,
    sent: raw.sent === true,
    sendError: str(raw.sendError),
    postedOn: str(raw.postedOn),
    emailedOn: str(raw.emailedOn),
    emailUnsettled: raw.emailUnsettled === true,
    changedSinceIssue: raw.changedSinceIssue === true,
    changeReason: parseChange(raw.changeReason),
    changedDocumentIds,
    reissuedWithoutFee: raw.reissuedWithoutFee === true,
    letterDate: str(raw.letterDate),
    payByDate: str(raw.payByDate),
    // An erased debtor's snapshot is null WITH `snapshotRefused`: still frozen at issue, only withheld, so the
    // letter never reads as "Stand heute" (integration critic r2, minor 4b).
    partiesFrozen: (raw.snapshot !== null && typeof raw.snapshot === 'object') || isRefusal(raw.snapshotRefused),
    partiesWithheld: isRefusal(raw.snapshotRefused),
  };
}

/** `snapshotRefused` on a run view's debtor group: the engine's refusal object, or anything else (none). */
function isRefusal(v: unknown): boolean {
  return v !== null && typeof v === 'object' && typeof (v as { error?: unknown }).error === 'string';
}

export function parseRun(body: Record<string, unknown>): DunningRunView | null {
  const runId = str(body.runId);
  const runDate = str(body.runDate);
  if (runId === null || runDate === null || !isStatus(body.status)) return null;
  if (!Array.isArray(body.items) || !Array.isArray(body.debtors)) return null;
  const items: DunningItemView[] = [];
  for (const raw of body.items) {
    const item = parseItem(raw);
    if (item === null) return null;
    items.push(item);
  }
  const debtors: DunningDebtorGroup[] = [];
  for (const raw of body.debtors) {
    const group = parseGroup(raw);
    if (group === null) return null;
    debtors.push(group);
  }
  return {
    runId,
    runDate,
    status: body.status,
    feeEntryId: str(body.feeEntryId),
    feeSkippedReason: str(body.feeSkippedReason),
    feeReversalEntryId: str(body.feeReversalEntryId),
    createdBy: str(body.createdBy),
    createdAt: str(body.createdAt),
    issuedAt: str(body.issuedAt),
    sentAt: str(body.sentAt),
    items,
    debtors,
  };
}

export function parseRuns(body: Record<string, unknown>): DunningRunSummary[] | null {
  if (!Array.isArray(body.runs)) return null;
  const runs: DunningRunSummary[] = [];
  for (const value of body.runs) {
    if (typeof value !== 'object' || value === null) return null;
    const raw = value as Record<string, unknown>;
    const runId = str(raw.runId);
    const runDate = str(raw.runDate);
    const itemCount = num(raw.itemCount);
    const debtorCount = num(raw.debtorCount);
    const maxLevel = num(raw.maxLevel);
    if (runId === null || runDate === null || !isStatus(raw.status)) return null;
    if (itemCount === null || debtorCount === null || maxLevel === null) return null;
    runs.push({
      runId,
      runDate,
      status: raw.status,
      itemCount,
      debtorCount,
      maxLevel,
      feeEntryId: str(raw.feeEntryId),
      feeSkippedReason: str(raw.feeSkippedReason),
    });
  }
  return runs;
}

/**
 * D254 critic minor 4 and r2 minor 5: today as this book's calendar day in its own `time.zone` (read from
 * `get_dunning_config`, D172; Europe/Zurich by default), ISO. The default day a posted letter went out, and the bound
 * the engine checks it against (`mark_dunning_letter_posted` reads the same setting), so a letter marked after local
 * midnight is never refused as "after today" while the UTC date, or a browser in another zone, still says the day
 * before, and a book that cuts its days in UTC is offered the UTC day.
 */
export function bookTodayIso(zone: BookTimeZone, now: Date = new Date()): string {
  return bookDayIn(zone, now); // the Studio's one book-day helper (engine-book-day EBD-7), lifted from here
}

/** D254 owner answer C: an invoice a letter names that changed since issue, as `mark_dunning_letter_posted` refuses it. */
export interface PostingChange {
  documentId: string;
  reason: DunningItemChange;
}

/** The changed invoices of a `changed_since_issue` refusal, or null when the body is another answer. */
export function parsePostingRefusal(body: Record<string, unknown>): PostingChange[] | null {
  if (body.ok !== false || body.error !== 'changed_since_issue' || !Array.isArray(body.changedItems)) return null;
  const out: PostingChange[] = [];
  for (const raw of body.changedItems) {
    if (typeof raw !== 'object' || raw === null) continue;
    const documentId = str((raw as Record<string, unknown>).documentId);
    const reason = parseChange((raw as Record<string, unknown>).reason);
    if (documentId !== null && reason !== null) out.push({ documentId, reason });
  }
  return out;
}
