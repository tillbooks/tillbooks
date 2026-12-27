/**
 * The saved reports as the shelf reads them (F01 §0b): a statement with its settings, or a list with its columns. The
 * dates a saved statement means today come resolved from the engine (`open`), so the page and an agent open the same.
 */
import type { ComparePreset, SavedPeriod } from '../../../../src/core/reports/statementPeriod.js';
import { formatDate, type Locale } from '../../i18n';
import type { ReportTab } from './model';

interface Named {
  'de-CH'?: string;
  en?: string;
}

export interface SourceColumn {
  key: string;
  labelI18n: Named;
  type: string;
  custom: boolean;
}

export interface ListSource {
  id: string;
  titleI18n: Named;
  accountingRecord: boolean;
  available: boolean;
  columns: SourceColumn[];
}

export interface SavedReport {
  id: string;
  name: string;
  kind: 'list' | 'statement';
  source: string;
  filters: unknown[];
  columns: string[];
  format: 'csv' | 'pdf';
  schedule: string | null;
  recipients: string[];
  statement: { period: SavedPeriod; compare: ComparePreset; accountId?: string } | null;
  open: { from: string; to: string } | null;
}

export const TAB_FOR_VERB: Readonly<Record<string, ReportTab>> = {
  trial_balance: 'trial',
  balance_sheet: 'balance',
  income_statement: 'income',
  general_ledger: 'ledger',
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === 'string') : []);

/** The rows of `reports_list`; one that cannot be read is left off the shelf rather than guessed at. */
export function parseSavedReports(value: unknown): SavedReport[] {
  if (!Array.isArray(value)) return [];
  const out: SavedReport[] = [];
  for (const raw of value) {
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string' || typeof raw.source !== 'string') continue;
    const statement = isRecord(raw.statement) && isRecord(raw.statement.period) ? (raw.statement as unknown as SavedReport['statement']) : null;
    const open = isRecord(raw.open) && typeof raw.open.from === 'string' && typeof raw.open.to === 'string' ? { from: raw.open.from, to: raw.open.to } : null;
    const isStatement = statement !== null && TAB_FOR_VERB[raw.source] !== undefined;
    out.push({
      id: raw.id,
      name: raw.name,
      kind: isStatement ? 'statement' : 'list',
      source: raw.source,
      filters: Array.isArray(raw.filters) ? raw.filters : [],
      columns: strings(raw.columns),
      format: raw.format === 'pdf' ? 'pdf' : 'csv',
      schedule: typeof raw.schedule === 'string' && raw.schedule !== '' ? raw.schedule : null,
      recipients: strings(raw.recipients),
      statement: isStatement ? statement : null,
      open,
    });
  }
  return out;
}

export function parseSources(value: unknown): ListSource[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).map((raw) => ({
    id: String(raw.id),
    titleI18n: isRecord(raw.titleI18n) ? (raw.titleI18n as Named) : {},
    accountingRecord: raw.accountingRecord === true,
    available: raw.available !== false,
    columns: (Array.isArray(raw.columns) ? raw.columns : []).filter(isRecord).map((c) => ({
      key: String(c.key),
      labelI18n: isRecord(c.labelI18n) ? (c.labelI18n as Named) : {},
      type: typeof c.type === 'string' ? c.type : 'text',
      custom: c.custom === true,
    })),
  }));
}

/** A label the engine sends in both languages, in the reader's one. */
export function named(value: Named, fallback: string, locale: Locale): string {
  return (locale === 'en' ? (value.en ?? value['de-CH']) : (value['de-CH'] ?? value.en)) ?? fallback;
}

export interface Schedule {
  freq: 'daily' | 'weekly' | 'monthly';
  at: string;
  weekday: number;
  dayOfMonth: number;
}

/** What a report without a schedule starts from: the first time a frequency is chosen. */
export const SCHEDULE_START: Schedule = { freq: 'monthly', at: '08:00', weekday: 1, dayOfMonth: 1 };

/** The stored form (`freq=weekly;at=08:00;weekday=1`, `src/core/reportbuilder/cron.ts`) as fields, or null. */
export function parseSchedule(stored: string | null): Schedule | null {
  if (stored === null) return null;
  const parts = new Map(stored.split(';').map((part) => [part.slice(0, part.indexOf('=')), part.slice(part.indexOf('=') + 1)] as const));
  const freq = parts.get('freq');
  if (freq !== 'daily' && freq !== 'weekly' && freq !== 'monthly') return null;
  const number = (key: string, fallback: number) => (parts.has(key) && Number.isFinite(Number(parts.get(key))) ? Number(parts.get(key)) : fallback);
  return { freq, at: parts.get('at') ?? SCHEDULE_START.at, weekday: number('weekday', SCHEDULE_START.weekday), dayOfMonth: number('dayOfMonth', SCHEDULE_START.dayOfMonth) };
}

/** What `reports_schedule` takes for these fields: a weekday only weekly, a day only monthly. */
export function scheduleInput(schedule: Schedule): Record<string, unknown> {
  return {
    freq: schedule.freq,
    at: schedule.at,
    ...(schedule.freq === 'weekly' ? { weekday: schedule.weekday } : {}),
    ...(schedule.freq === 'monthly' ? { dayOfMonth: schedule.dayOfMonth } : {}),
  };
}

/** «Monatlich, am 5., 08:00». */
export function scheduleWords(stored: string | null, t: (key: string, params?: Record<string, string | number>) => string): string | null {
  const schedule = parseSchedule(stored);
  if (schedule === null) return null;
  return t(`reports.schedule.words.${schedule.freq}`, { at: schedule.at, weekday: t(`reports.schedule.weekday.${String(schedule.weekday)}`), day: schedule.dayOfMonth });
}

/** The columns after one is switched on or off: a new one lands where the source has it, the last one stays. */
export function toggledColumns(chosen: readonly string[], key: string, order: readonly string[]): string[] {
  if (chosen.includes(key)) return chosen.length > 1 ? chosen.filter((c) => c !== key) : [...chosen];
  const at = order.indexOf(key);
  const before = chosen.findIndex((c) => order.indexOf(c) > at);
  return before === -1 ? [...chosen, key] : [...chosen.slice(0, before), key, ...chosen.slice(before)];
}

/** `name`, or `name 2`, `name 3` … when the shelf already has it. */
export function freeName(name: string, taken: readonly string[]): string {
  if (!taken.includes(name)) return name;
  for (let n = 2; ; n += 1) if (!taken.includes(`${name} ${String(n)}`)) return `${name} ${String(n)}`;
}

/** One state of a report, as `reports_history` answers it. */
export interface ReportVersion extends Omit<SavedReport, 'id' | 'kind' | 'open'> {
  version: number;
  at: string;
  actor: string | null;
}

export function parseVersions(value: unknown): ReportVersion[] {
  if (!Array.isArray(value)) return [];
  return value.filter(isRecord).flatMap((raw) => {
    const [report] = parseSavedReports([{ ...raw, id: 'version' }]);
    if (report === undefined || typeof raw.version !== 'number' || typeof raw.at !== 'string') return [];
    const { id, kind, open, ...rest } = report;
    void id;
    void kind;
    void open;
    return [{ ...rest, version: raw.version, at: raw.at, actor: typeof raw.actor === 'string' ? raw.actor : null }];
  });
}

/** «Letztes Quartal», standing by itself. */
export function ruleName(period: Extract<SavedPeriod, { mode: 'moving' }>, t: (key: string) => string): string {
  const words = t(`reports.save.rule.${period.which}.${period.span}`);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/** «Immer aktuell: letztes Quartal» or «Fester Zeitraum: 01.01.2026 – 31.03.2026». */
export function ruleWords(period: SavedPeriod, t: (key: string, params?: Record<string, string | number>) => string): string {
  return period.mode === 'moving'
    ? `${t('reports.save.moving')}: ${t(`reports.save.rule.${period.which}.${period.span}`)}`
    : `${t('reports.save.fixed')}: ${formatDate(period.from)} – ${formatDate(period.to)}`;
}

/** A key for one press: the same press sent twice is stored once, two presses never share one. */
export const once = (what: string): string => `reports-${what}-${String(Date.now())}-${Math.random().toString(36).slice(2, 8)}`;
