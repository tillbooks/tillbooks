import { bookDayOf } from '../../lib/bookDay';
/**
 * The Time surface's data shapes and the two engine-enum mirrors it renders from.
 *
 * `TIME_STATUSES` and `RATE_CARD_SCOPES` are MIRRORED, NOT INVENTED (`src/core/time/enums.ts`);
 * both pairings are registered in `test/style/studio-mirrors-engine-enums.test.mjs`, so a drift
 * reddens the gate rather than shipping a status or a scope the engine refuses.
 */

export const TIME_STATUSES = ['open', 'submitted', 'approved', 'locked', 'billed'] as const;
export type TimeStatus = (typeof TIME_STATUSES)[number];

export const RATE_CARD_SCOPES = ['client', 'project', 'activity', 'employee', 'default'] as const;
export type RateCardScope = (typeof RATE_CARD_SCOPES)[number];

export interface TimeEntry {
  id: string;
  userId: string;
  projectId: string;
  phaseId: string | null;
  startedAt: string;
  endedAt: string | null;
  minutes: number | null;
  billable: boolean;
  notes: string | null;
  status: TimeStatus;
  rateMinor: number;
  rateCurrency: string;
  rateScope: string;
  // D239: the picks' fields (all optional on the wire, read defensively).
  itemId: string | null;
  billableMinutes: number | null;
  billedMinutes: number | null;
  valueMinor: number | null;
  externalRef: string | null;
  contactPersonId: string | null;
  travelMinutes: number | null;
  travelKm: number | null;
  travelCostMinor: number | null;
  returnReason: string | null;
  overrideReason: string | null;
  workDay: string;
  frozenBy: FrozenBy | null;
}

/** D239 pj-appr-why: why an entry no longer moves. */
export interface FrozenBy {
  status: string;
  approvedAt: string | null;
  approvedBy: string | null;
  lockedAt: string | null;
  documentId: string | null;
  documentNumber: string | null;
}

export interface RateCard {
  id: string;
  scope: RateCardScope;
  scopeRef: string | null;
  rateMinor: number;
  currency: string;
  validFrom: string;
  validTo: string | null;
  costRateMinor: number | null;
  unit: 'hour' | 'day';
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' ? v : null);

function frozenOf(v: unknown): FrozenBy | null {
  if (v === null || typeof v !== 'object') return null;
  const f = v as Record<string, unknown>;
  return {
    status: str(f.status) ?? '',
    approvedAt: str(f.approvedAt),
    approvedBy: str(f.approvedBy),
    lockedAt: str(f.lockedAt),
    documentId: str(f.documentId),
    documentNumber: str(f.documentNumber),
  };
}

/** Read the engine's list payload defensively: a shape this surface cannot read is a failed READ. */
export function parseEntries(
  body: unknown,
): { entries: TimeEntry[]; totalMinutes: number; billableMinor: number; ratesHidden: boolean } | null {
  if (body === null || typeof body !== 'object') return null;
  const raw = (body as { entries?: unknown }).entries;
  if (!Array.isArray(raw)) return null;
  const entries: TimeEntry[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return null;
    const e = item as Record<string, unknown>;
    if (typeof e.id !== 'string' || typeof e.projectId !== 'string' || typeof e.status !== 'string') return null;
    entries.push({
      id: e.id,
      userId: typeof e.userId === 'string' ? e.userId : '',
      projectId: e.projectId,
      phaseId: typeof e.phaseId === 'string' ? e.phaseId : null,
      startedAt: typeof e.startedAt === 'string' ? e.startedAt : '',
      endedAt: typeof e.endedAt === 'string' ? e.endedAt : null,
      minutes: typeof e.minutes === 'number' ? e.minutes : null,
      billable: e.billable === true,
      notes: typeof e.notes === 'string' ? e.notes : null,
      status: (TIME_STATUSES as readonly string[]).includes(e.status) ? (e.status as TimeStatus) : 'open',
      rateMinor: typeof e.rateMinor === 'number' ? e.rateMinor : 0,
      rateCurrency: typeof e.rateCurrency === 'string' ? e.rateCurrency : 'CHF',
      rateScope: typeof e.rateScope === 'string' ? e.rateScope : 'default',
      itemId: str(e.itemId),
      billableMinutes: num(e.billableMinutes),
      billedMinutes: num(e.billedMinutes),
      valueMinor: num(e.valueMinor),
      externalRef: str(e.externalRef),
      contactPersonId: str(e.contactPersonId),
      travelMinutes: num(e.travelMinutes),
      travelKm: num(e.travelKm),
      travelCostMinor: num(e.travelCostMinor),
      returnReason: str(e.returnReason),
      overrideReason: str(e.overrideReason),
      workDay: str(e.workDay) ?? (typeof e.startedAt === 'string' ? bookDayOf(e.startedAt) : ''),
      frozenBy: frozenOf(e.frozenBy),
    });
  }
  const totalMinutes = typeof (body as { totalMinutes?: unknown }).totalMinutes === 'number' ? ((body as { totalMinutes: number }).totalMinutes) : 0;
  const billableMinor = typeof (body as { billableMinor?: unknown }).billableMinor === 'number' ? ((body as { billableMinor: number }).billableMinor) : 0;
  const ratesHidden = (body as { ratesHidden?: unknown }).ratesHidden === true;
  return { entries, totalMinutes, billableMinor, ratesHidden };
}

export function parseRateCards(body: unknown): RateCard[] {
  const raw = (body as { rateCards?: unknown })?.rateCards;
  if (!Array.isArray(raw)) return [];
  const cards: RateCard[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue;
    const c = item as Record<string, unknown>;
    if (typeof c.id !== 'string' || typeof c.scope !== 'string' || typeof c.rateMinor !== 'number') continue;
    cards.push({
      id: c.id,
      scope: (RATE_CARD_SCOPES as readonly string[]).includes(c.scope) ? (c.scope as RateCardScope) : 'default',
      scopeRef: typeof c.scopeRef === 'string' ? c.scopeRef : null,
      rateMinor: c.rateMinor,
      currency: typeof c.currency === 'string' ? c.currency : 'CHF',
      validFrom: typeof c.validFrom === 'string' ? c.validFrom : '',
      validTo: typeof c.validTo === 'string' ? c.validTo : null,
      costRateMinor: num(c.costRateMinor),
      unit: c.unit === 'day' ? 'day' : 'hour',
    });
  }
  return cards;
}

/** Minutes as "H:MM" for the sheet, locale-neutral by design (a duration is not a date). */
export function formatMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}:${String(m).padStart(2, '0')}`;
}

/** Minutes in hours, as a column of hours sorts and filters them. */
export const hoursOf = (minutes: number | null | undefined): number | null => (minutes === null || minutes === undefined ? null : Math.round((minutes / 60) * 100) / 100);
/** The value list of such a column says h:mm, as its cells do. */
export const hoursBucket = (minutes: number | null | undefined): { key: string; label: string; text: string; order: number } => {
  const hours = hoursOf(minutes);
  if (hours === null || minutes === null || minutes === undefined) return { key: '', label: '', text: '', order: Number.MAX_SAFE_INTEGER };
  const text = formatMinutes(minutes);
  return { key: String(hours), label: text, text, order: hours };
};
