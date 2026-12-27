/**
 * The reading of `review_status` (A25) for the step Prüfung of a closing: which entries of a period still wait. The page
 * Prüfung itself reads `review_checks` (`model.ts`), which says more and has another shape.
 */

/** A row of the review list: one posted entry with its current review state and its amount. */
export interface ReviewEntry {
  entryId: string;
  date: string;
  ref: string | null;
  description: string | null;
  source: string;
  status: 'open' | 'flagged' | 'approved';
  reviewer: string | null;
  lastEventAt: string | null;
  commentCount: number;
  flagCount: number;
  /** Base-currency minor units, joined from `list_journal`. Null when the join found no amount. */
  amountMinor: number | null;
}

export interface ReviewStatus {
  period: string;
  periodStart: string;
  periodEnd: string;
  total: number;
  approved: number;
  flagged: number;
  open: number;
  entries: ReviewEntry[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function statusOf(value: unknown): ReviewEntry['status'] {
  return value === 'approved' || value === 'flagged' ? value : 'open';
}

/**
 * The base-currency amount of each entry, keyed by id, read out of `list_journal`.
 *
 * `total` is the transaction figure; `baseTotal` is what the books hold, present only on a foreign
 * entry. For a base-currency entry `total` already IS the base figure, so the amount is
 * `baseTotal ?? total`: the one figure that is always in the workspace's own currency.
 */
export function amountsByEntryId(body: unknown): Map<string, number> {
  const out = new Map<string, number>();
  const record = asRecord(body);
  const entries = record?.entries;
  if (!Array.isArray(entries)) return out;
  for (const raw of entries) {
    const entry = asRecord(raw);
    if (entry === null) continue;
    const id = str(entry.id);
    if (id === null) continue;
    const base = num(entry.baseTotal);
    const total = num(entry.total);
    const minor = base ?? total;
    if (minor !== null) out.set(id, minor);
  }
  return out;
}

/** Parse `review_status`, joining each entry's amount from the `list_journal` map. Null on a shape miss. */
export function parseReviewStatus(body: unknown, amounts: Map<string, number>): ReviewStatus | null {
  const record = asRecord(body);
  if (record === null) return null;
  const period = str(record.period);
  const periodStart = str(record.periodStart);
  const periodEnd = str(record.periodEnd);
  const rawEntries = record.entries;
  if (period === null || periodStart === null || periodEnd === null || !Array.isArray(rawEntries)) {
    return null;
  }
  const entries: ReviewEntry[] = [];
  for (const raw of rawEntries) {
    const entry = asRecord(raw);
    if (entry === null) continue;
    const entryId = str(entry.entryId);
    const date = str(entry.date);
    if (entryId === null || date === null) continue;
    entries.push({
      entryId,
      date,
      ref: str(entry.ref),
      description: str(entry.description),
      source: str(entry.source) ?? '',
      status: statusOf(entry.status),
      reviewer: str(entry.reviewer),
      lastEventAt: str(entry.lastEventAt),
      commentCount: num(entry.commentCount) ?? 0,
      flagCount: num(entry.flagCount) ?? 0,
      amountMinor: amounts.get(entryId) ?? null,
    });
  }
  const approved = entries.filter((e) => e.status === 'approved').length;
  const flagged = entries.filter((e) => e.status === 'flagged').length;
  const open = entries.filter((e) => e.status === 'open').length;
  return {
    period,
    periodStart,
    periodEnd,
    total: entries.length,
    approved,
    flagged,
    open,
    entries,
  };
}
