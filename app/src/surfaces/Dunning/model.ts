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
export const DUNNING_ITEM_CHANGES = ['paid', 'partially_paid', 'cancelled', 'credited', 'fee_reversed', 'letter_refrozen', 'more_time', 'held_back'] as const;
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
  /** D344 (US-A16.22): the day this letter was taken back before it left, because its customer got more time. */
  takenBackOn: string | null;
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
  /** US-A15.33: the text of its own in this letter, set before the issue, or null. */
  letterText: string | null;
}

/** US-A15.20: what a customer still has with us beside what the run asks for, one per customer and currency. */
export interface DunningCredit {
  debtorId: string;
  debtorName: string | null;
  currency: string;
  askedMinor: number;
  /** Free to set off. */
  creditMinor: number;
  /** Known prepayments, named apart. */
  prepaidMinor: number;
}

/** One invoice named beside a run. */
export interface DunningNamed {
  documentId: string;
  number: string | null;
  debtorId: string | null;
  debtorName: string | null;
  why: string | null;
  /** The held letter of an invoice, where that is what this line is about. */
  letter: { runDate: string; level: number; waitsFor: 'more_time' | 'held_back'; feeShared: boolean; feePaid: boolean } | null;
}

/** One invoice a person took out of a proposed run. */
export interface DunningTakenOut {
  documentId: string;
  number: string | null;
  debtorId: string | null;
  debtorName: string | null;
  /** What its line said when it was taken out; null on a line taken out before the book kept this. */
  currency: string | null;
  overdueMinor: number | null;
  daysOverdue: number | null;
  dueDate: string | null;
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
  /** US-A15.33: the invoices a person took out of this proposal; each comes back with the level, fee and text it had. */
  takenOut: DunningTakenOut[];
  /** US-A15.20: the customers in the run who have something with us, and the ones left out because it covers all. */
  credits: DunningCredit[];
  leftOut: DunningCredit[];
  /** D344 (US-A16.22, US-A16.23): the overdue invoices the run leaves out, each with why. */
  notReminded: DunningNamed[];
  /** D344 (US-A16.22): the invoices on a letter that is held and never left. */
  waitingLetters: DunningNamed[];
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
    takenBackOn: str(raw.takenBackOn),
    reissuedWithoutFee: raw.reissuedWithoutFee === true,
    letterDate: str(raw.letterDate),
    payByDate: str(raw.payByDate),
    // An erased debtor's snapshot is null WITH `snapshotRefused`: still frozen at issue, only withheld, so the
    // letter never reads as "Stand heute" (integration critic r2, minor 4b).
    partiesFrozen: (raw.snapshot !== null && typeof raw.snapshot === 'object') || isRefusal(raw.snapshotRefused),
    partiesWithheld: isRefusal(raw.snapshotRefused),
    letterText: str(raw.letterText),
  };
}

/** `snapshotRefused` on a run view's debtor group: the engine's refusal object, or anything else (none). */
function isRefusal(v: unknown): boolean {
  return v !== null && typeof v === 'object' && typeof (v as { error?: unknown }).error === 'string';
}

/** The credit marks of a run or a refusal; a field a run from before US-A15.20 does not carry reads as none. */
export function parseCredits(value: unknown, debtorName: string | null = null): DunningCredit[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const raw = (entry ?? {}) as Record<string, unknown>;
    const debtorId = str(raw.debtorId);
    const currency = str(raw.currency);
    const askedMinor = num(raw.askedMinor);
    const creditMinor = num(raw.creditMinor);
    const prepaidMinor = num(raw.prepaidMinor);
    if (debtorId === null || currency === null || askedMinor === null || creditMinor === null || prepaidMinor === null) return [];
    return [{ debtorId, debtorName: str(raw.debtorName) ?? debtorName, currency, askedMinor, creditMinor, prepaidMinor }];
  });
}

export function parseNamed(value: unknown): DunningNamed[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const raw = (entry ?? {}) as Record<string, unknown>;
    const documentId = str(raw.documentId);
    if (documentId === null) return [];
    const runDate = str(raw.runDate);
    const level = num(raw.level);
    const letter =
      runDate === null || level === null
        ? null
        : { runDate, level, waitsFor: raw.waitsFor === 'held_back' ? ('held_back' as const) : ('more_time' as const), feeShared: raw.feeShared === true, feePaid: raw.feePaid === true };
    return [{ documentId, number: str(raw.number), debtorId: str(raw.debtorId), debtorName: str(raw.debtorName), why: str(raw.why), letter }];
  });
}

/** What an issue left out because of an agreement or an amount held back: the invoice and the message key of why. */
export function droppedByAgreement(body: Record<string, unknown>): { documentId: string; key: string }[] {
  const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
  const accepted = new Set(parseNamed(body.notReminded).filter((n) => n.why === 'accepted_not_booked').map((n) => n.documentId));
  return [
    ...ids(body.droppedMoreTime).map((documentId) => ({ documentId, key: 'moreTime' })),
    ...ids(body.droppedHeldBack).map((documentId) => ({ documentId, key: accepted.has(documentId) ? 'accepted' : 'heldBack' })),
    ...ids(body.droppedLetterWaits).map((documentId) => ({ documentId, key: 'letterWaits' })),
    ...ids(body.droppedLetterTakenBack).map((documentId) => ({ documentId, key: 'letterTakenBack' })),
  ];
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
    // Two groups of one merged customer carry the same mark: it is one credit, so it is shown once.
    credits: [
      ...new Map(
        body.debtors
          .flatMap((raw, i) => parseCredits((raw as Record<string, unknown>).credits, debtors[i]?.debtorName ?? null))
          .map((m) => [`${m.debtorId}-${m.currency}`, m] as const),
      ).values(),
    ],
    leftOut: parseCredits(body.leftOut),
    takenOut: Array.isArray(body.takenOut)
      ? (body.takenOut as unknown[]).flatMap((entry): DunningTakenOut[] => {
          const raw = (entry ?? {}) as Record<string, unknown>;
          const documentId = str(raw.documentId);
          return documentId === null ? [] : [{ documentId, number: str(raw.number), debtorId: str(raw.debtorId), debtorName: str(raw.debtorName), currency: str(raw.currency), overdueMinor: num(raw.overdueMinor), daysOverdue: num(raw.daysOverdue), dueDate: str(raw.dueDate) }];
        })
      : [],
    notReminded: parseNamed(body.notReminded),
    waitingLetters: parseNamed(body.waitingLetters),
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
