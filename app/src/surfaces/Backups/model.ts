/** The page «Sicherungen»: what the engine answers, and what the time line makes of it. */
import { formatDate, formatMoney } from '../../i18n';
import type { Err } from '../../lib/client';

export interface LastCheck {
  at: string;
  by: string | null;
  /** `intact`, `unbalanced`, `dangling_reference`, or the code of the refusal. */
  result: string;
}

export interface Backup {
  backupId: string;
  kind: string;
  artifactRef: string;
  byteSize: number;
  /** `complete`, `failed`, or what became of the file since: `missing` (not found at its path), `incomplete`, `unreadable`. */
  status: string;
  createdBy: string | null;
  createdAt: string;
  schemaVersion?: number;
  tillVersion?: string;
  /** False: this TILL refuses it, the release that made it takes it. */
  restorable?: boolean;
  /** The company has no other backup left that can still be played back. */
  lastWayBack?: boolean;
  lastCheck?: LastCheck | null;
}

export interface BookDay {
  day: string;
  entries: number;
}

export interface Change {
  kind: string;
  /** Null for the one row an area has: `count` changes, none of them named. */
  record: string | null;
  id: string | null;
  count: number;
  change: 'new' | 'changed' | 'gone';
  documentType?: string;
  number: string | null;
  text: string | null;
  amountMinor: number | null;
  currency: string | null;
  at: string | null;
  actor: string | null;
  withheld?: string;
}

type Cell = string | number | null;

/** One thing a posted entry has otherwise than the backup. */
export interface Difference {
  part: 'entry' | 'line' | 'number' | 'project';
  id: string;
  what: 'changed' | 'missing' | 'added';
  column?: string;
  backup?: Cell;
  now?: Cell;
  account?: string | null;
  debitMinor?: number;
  creditMinor?: number;
  currency?: string;
  textHidden?: boolean;
}

/** An entry that was posted when the backup was taken and reads otherwise today, which the books forbid. */
export interface Differing {
  entryId: string;
  number: string | null;
  date: string;
  text: string | null;
  currency: string | null;
  differences: Difference[];
  /** Further differences that are not listed. */
  more: number;
}

export interface Since {
  counts: Record<string, number>;
  total: number;
  /** The rows of the list, and how many there are in all. */
  changes: Change[];
  matching: number;
  postedDiffer: { total: number; entries: Differing[]; withheld?: string };
  /** What the comparison cannot see. */
  notCompared: string[];
}

/** Entries recorded since the newest way back; `since` null while there is none. */
export interface Unsaved {
  entries: number;
  since: string | null;
}

/** The kinds in the order the page names them; the areas after the records are counted, not listed one by one. */
export const AREAS = ['books', 'vat', 'payroll', 'expense', 'time', 'stock', 'purchase', 'sales', 'cash', 'bank', 'asset', 'file', 'crm', 'setting', 'other'] as const;
export const KINDS = ['entry', 'document', 'bill', 'bank_line', 'bank_statement', 'payment', 'contact', 'item', 'order', 'project', ...AREAS] as const;
export const isArea = (kind: string): boolean => (AREAS as readonly string[]).includes(kind);

const DAY = 86_400_000;
const at = (day: string): number => Date.parse(`${day}T00:00:00Z`);
export const dayAfter = (day: string, days: number): string => new Date(at(day) + days * DAY).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string): number => Math.round((at(to) - at(from)) / DAY);

const ZURICH_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Zurich', year: 'numeric', month: '2-digit', day: '2-digit' });
/** The day of an instant, as the books count days. */
export const dayOf = (instant: string): string => ZURICH_DAY.format(new Date(instant));

/** Only a backup is a way back; a failed one, one whose file is gone and an export are none. */
export const isWayBack = (b: Pick<Backup, 'kind' | 'status'>): boolean => b.kind === 'backup' && b.status === 'complete';
export const isIntact = (b: Backup): boolean => b.lastCheck?.result === 'intact';
const OLDER = 'incompatible_schema_version';
/** Of another TILL version: not damaged, only not for this one. */
export const isOther = (b: Pick<Backup, 'kind' | 'status' | 'restorable' | 'lastCheck'>): boolean => isWayBack(b) && (b.restorable === false || b.lastCheck?.result === OLDER);
export const isBad = (b: Backup): boolean => b.status !== 'complete' || (b.lastCheck != null && !isIntact(b) && b.lastCheck.result !== OLDER);

export interface Bar {
  from: string;
  to: string;
  entries: number;
  /** How many of them came after the picked backup. */
  later: number;
}

/**
 * One bar per day, or per as many days as `most` bars need to hold the span. `since` is the day of the picked backup and how
 * many entries came after it on that same day.
 */
export function barsOf(days: readonly BookDay[], today: string, span: number, most = 62, since: { day: string; after: number } | null = null): Bar[] {
  const per = Math.ceil(span / most);
  const count = Math.ceil(span / per);
  const first = dayAfter(today, 1 - count * per);
  const bars: Bar[] = Array.from({ length: count }, (_, i) => ({ from: dayAfter(first, i * per), to: dayAfter(first, (i + 1) * per - 1), entries: 0, later: 0 }));
  for (const { day, entries } of days) {
    const bar = bars[Math.floor(daysBetween(first, day) / per)];
    if (bar === undefined) continue;
    bar.entries += entries;
    if (since !== null) bar.later += day > since.day ? entries : day === since.day ? Math.min(entries, since.after) : 0;
  }
  return bars;
}

export interface Mark {
  /** The bar it stands under. */
  bar: number;
  backup: Backup;
  /** How many stand at this place; the list names each of them. */
  here: number;
  /** A damaged one that stands behind the picked one. */
  behind: Backup | null;
}

/**
 * The marks under the bars, one per place that has room for it (`gap` bars wide). Where several backups fall on one place
 * the picked one stands there, else a damaged one, which must not hide behind a healthy one, else the newest; `newest first`
 * is how they come in.
 */
export function marksOf(backups: readonly Backup[], bars: readonly Bar[], picked: string | null, gap: number): Mark[] {
  const placed = backups
    .map((backup) => ({ backup, bar: bars.findIndex((b) => b.from <= dayOf(backup.createdAt) && dayOf(backup.createdAt) <= b.to) }))
    .filter((m) => m.bar >= 0);
  const marks: Mark[] = [];
  const first = (b: Backup): number => (b.backupId === picked ? 2 : isBad(b) ? 1 : 0);
  for (const m of [...placed].sort((a, b) => first(b.backup) - first(a.backup) || b.bar - a.bar)) {
    const near = marks.find((x) => Math.abs(x.bar - m.bar) < gap);
    if (near === undefined) marks.push({ ...m, here: 1, behind: null });
    else {
      near.here += 1;
      if (isBad(m.backup) && !isBad(near.backup)) near.behind ??= m.backup;
    }
  }
  return marks.sort((a, b) => a.bar - b.bar);
}

/** The intact way back nearest to a damaged one. */
export function nearestIntact(backups: readonly Backup[], from: Backup): Backup | null {
  const far = (b: Backup): number => Math.abs(Date.parse(b.createdAt) - Date.parse(from.createdAt));
  return backups.filter((b) => b.backupId !== from.backupId && isWayBack(b) && isIntact(b) && !isOther(b)).sort((a, b) => far(a) - far(b))[0] ?? null;
}

/** Days since the last backup while something was entered after it; null while there is nothing to say. */
export function unsavedDays(unsaved: Unsaved | null, today: string): number | null {
  if (unsaved === null || unsaved.since === null || unsaved.entries === 0) return null;
  const days = daysBetween(dayOf(unsaved.since), today);
  return days > 0 ? days : null;
}

export function fileSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

type T = (key: string, vars?: Record<string, string | number>) => string;

const NEWER = 'schema_newer_than_runtime';
/** What a check found, in words; the same for a kept answer and for a refusal just now. */
const FINDINGS: Readonly<Record<string, string>> = {
  unbalanced: 'backups.found.unbalanced',
  dangling_reference: 'backups.found.dangling',
  backup_corrupt: 'backups.found.damaged',
  [OLDER]: 'backups.found.incompatible',
  unrestorable_format: 'backups.found.export',
  [NEWER]: 'backups.found.newer',
};
const STATES: Readonly<Record<string, string>> = { failed: 'data.status.failed', missing: 'backups.found.missing', incomplete: 'backups.found.incomplete' };
/** What is wrong with a backup that is no way back, in words; null for one that is none of these. */
export const badText = (t: T, b: Backup): string | null => (b.status !== 'complete' ? t(STATES[b.status] ?? 'backups.found.damaged') : isBad(b) ? findingText(t, b.lastCheck?.result ?? '') : null);
/** The refusal of a file that is not where the list, or the person, says it is. */
export const isGone = (answer: Readonly<Record<string, unknown>>): boolean => answer.reason === 'source_missing';
/** What a file that was read tells against playing it back; null when nothing does. */
export const readFinding = (read: { readonly balanceOk?: unknown; readonly danglingReferences?: unknown }): string | null =>
  read.balanceOk === false ? 'unbalanced' : read.danglingReferences !== undefined ? 'dangling_reference' : null;
export const findingText = (t: T, result: string, reason: unknown = null): string => t(isGone({ reason }) ? 'backups.found.missing' : (FINDINGS[result] ?? 'backups.found.failed'));

/** What goes with a backup, by the state of its file; anything else is there and goes whole. */
const GOES: Readonly<Record<string, string>> = { missing: 'backups.delete.notFound', incomplete: 'backups.delete.incomplete' };
/** What the question in front of a deletion says beyond the backup's kind and time. */
export function deleteTexts(t: T, b: Pick<Backup, 'kind' | 'status' | 'restorable' | 'lastWayBack' | 'lastCheck'>): string[] {
  const said = [t(GOES[b.status] ?? 'backups.delete.file')];
  if (b.lastWayBack === true) said.push(t(isOther(b) ? 'backups.delete.lastOther' : 'backups.delete.last'));
  return said;
}

/** The same for a Vorschlag: approving it takes only the entry off the list where the proposal itself says so. */
export const proposedDeleteTexts = (t: T, b: Parameters<typeof deleteTexts>[1], payload: Readonly<Record<string, unknown>>): string[] =>
  b.status === 'missing' && payload.fileStays !== true ? [t('backups.delete.notFoundWaits')] : deleteTexts(t, b);

const INVARIANTS: Readonly<Record<string, string>> = {
  unbalanced_entry: 'data.error.restore_invariant_reason.unbalanced_entry',
  foreign_reference: 'data.error.restore_invariant_reason.foreign_reference',
  constraint_violation: 'data.error.restore_invariant_reason.constraint_violation',
  ambiguous_reference: 'data.error.restore_invariant_reason.ambiguous_reference',
  referential_integrity: 'data.error.restore_invariant_reason.referential_integrity',
};

type Refusal = (t: T, error: Err, options: { keys: Record<string, string> }) => string;

/** The sentence for a refusal the shared catalogue does not carry; undefined leaves the banner its own. */
export function refusalSentence(t: T, error: Err, refusalText: Refusal): string | undefined {
  if (error.error === 'restore_source_not_backup' || error.error === 'unrestorable_format') return t('data.error.unrestorable_format');
  // A refusal after something was saved (`partial`) says that itself and never asks for a second try.
  if (error.error === NEWER && error.partial !== true) return t('firstrun.error.schema_newer_than_runtime');
  if (error.error === 'not_a_member') return t('backups.notMember');
  if (error.error === 'backup_corrupt' && isGone(error)) return t('backups.gone');
  if (error.error === 'backup_corrupt') return t('data.error.backup_corrupt');
  if (error.error === 'incompatible_schema_version') return t('data.error.incompatible_schema_version');
  if (error.error === 'export_destination_unwritable') return t('data.error.export_destination_unwritable');
  if (error.error === 'restore_invariant_failed') {
    const reason = typeof error.reason === 'string' && Object.hasOwn(INVARIANTS, error.reason) ? INVARIANTS[error.reason] : undefined;
    return refusalText(t, error, { keys: { restore_invariant_failed: reason ?? 'data.error.restore_invariant_failed' } });
  }
  return undefined;
}

/** What a column of an entry is called, and how its value reads; one that is not named here is said to differ, without a value. */
const COLUMNS: Readonly<Record<string, 'text' | 'date' | 'money' | 'none'>> = {
  date: 'date', description: 'text', ref: 'text', account_id: 'text', currency: 'text', fx_rate: 'text', tax_code: 'text', supply_date: 'date',
  debit_minor: 'money', credit_minor: 'money', base_debit_minor: 'money', base_credit_minor: 'money', tax_base_minor: 'money', tax_amount_minor: 'money', display: 'text', project_id: 'none',
};

/** The differences of one entry in words. The amount in the company's own currency is left out where it only repeats the amount. */
export function differenceTexts(t: T, entry: Differing): string[] {
  const money = (minor: number, currency: string | null | undefined): string => formatMoney(minor, currency ?? entry.currency ?? 'CHF').replace(' ', '\u00a0');
  const repeats = (d: Difference): boolean =>
    d.column?.startsWith('base_') === true && entry.differences.some((o) => o.id === d.id && `base_${o.column}` === d.column && o.backup === d.backup && o.now === d.now);
  return entry.differences
    .filter((d) => !repeats(d))
    .map((d) => {
      if (d.part === 'entry' && d.what === 'missing') return t('backups.differ.entryMissing');
      if (d.part === 'line' && d.what !== 'changed') {
        const side = (d.debitMinor ?? 0) !== 0 ? 'debit_minor' : 'credit_minor';
        const what = `${t(`backups.differ.column.${side}`)} ${d.account ?? ''} ${money((side === 'debit_minor' ? d.debitMinor : d.creditMinor) ?? 0, d.currency)}`;
        return t(d.what === 'missing' ? 'backups.differ.gone' : 'backups.differ.lineAdded', { what });
      }
      const column = d.what === 'changed' ? (d.column ?? '') : d.part === 'number' ? 'display' : 'project_id';
      const reads = d.textHidden === true ? 'none' : (COLUMNS[column] ?? 'none');
      const line = d.part === 'line' && d.account != null && column !== 'account_id' ? ` ${d.account}` : '';
      const what = `${column in COLUMNS ? t(`backups.differ.column.${column}`) : t('backups.differ.column.other', { column })}${line}`;
      if (reads === 'none') return t(d.what === 'missing' ? 'backups.differ.gone' : 'backups.differ.other', { what });
      const say = (v: Cell | undefined): string => (v == null || v === '' ? t('backups.differ.empty') : reads === 'money' ? money(Number(v), d.currency) : reads === 'date' ? formatDate(String(v)) : String(v));
      return t('backups.differ.value', { what, backup: say(d.backup), now: say(d.now) });
    });
}
