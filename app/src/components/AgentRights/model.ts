/**
 * The agent's rights around a restore (G04 item 18, the owner's pick C of 24.12.2026): one shape for the question in front of it
 * and for the Pendenz after it. What a right is, what it may do in words, and what of it can be changed. The engine decides what a
 * person may switch; nothing here does.
 */
import { formatDate, formatMoney, type Locale, type TParams } from '../../i18n';
import type { Err } from '../../lib/client';
import { textOf, type SettingEntryView, type SettingsCatalog } from '../../lib/settings-index';
import { hasMessage } from '../states/refusalText';

/** The kinds in the order the list groups them. */
export const RIGHT_KINDS = ['autobook', 'schedule', 'series', 'dial', 'setting', 'automation', 'grounding'] as const;
export type RightKind = (typeof RIGHT_KINDS)[number];

export const RHYTHMS = ['month', 'quarter', 'year'] as const;
export interface Rhythm {
  readonly every: string;
  readonly anchorDay: number;
  readonly start: string;
  readonly end?: string | null;
  /** The amounts an added Dauerbuchung asks for, by leg. */
  readonly asks?: Readonly<Record<string, number>>;
}
type Scalar = string | number | boolean;
/** An amount in Rappen for a booking rule, a rhythm for a Dauerbuchung, a value for a setting. */
export type RightValue = Scalar | Rhythm;

/** One right as the engine tells it: `list_restored_agent_powers`, `verify_backup {agentPowers}`, and what could be added. */
export interface Right {
  readonly id?: string;
  readonly kind: RightKind;
  readonly ref: string;
  readonly name: string | Readonly<Record<Locale, string>>;
  readonly was?: Scalar;
  readonly allows?: readonly string[];
  readonly ceiling?: { readonly amountMinor: number; readonly currency: string };
  readonly rhythm?: Rhythm;
  readonly staysOff?: true;
  readonly now?: Scalar;
  readonly wider?: readonly Scalar[];
  readonly oneByOne?: true;
  readonly missingRight?: string;
  readonly refused?: { readonly error: string; readonly reason?: string };
  readonly asks?: readonly { readonly leg: number; readonly label: string; readonly amountMinor?: number }[];
  readonly switchOn?: { readonly verb: string; readonly input: Readonly<Record<string, unknown>> };
  readonly blocked?: Err;
}

/** A right on the page: how it stands, and the value a person gave it. */
export interface Row {
  readonly right: Right;
  readonly on: boolean;
  readonly value?: RightValue;
  /** It was not among the rights of the backup. */
  readonly added?: true;
  /** Why the last press did not switch it on. */
  readonly refusal?: Err;
  /** The engine's list no longer has it: somebody decided it elsewhere, or what it stood for was changed. It is told, not switched. */
  readonly closed?: true;
}

export type T = (key: string, params?: TParams) => string;

/** Decided elsewhere: the row only tells it. A rule that was changed is not: it books nothing, so it is off and counts as that. */
export const isTold = (row: Pick<Row, 'closed' | 'refusal'>): boolean => row.closed === true && row.refusal?.error !== 'rule_not_found';

export const keyOf = (r: Pick<Right, 'kind' | 'ref'>): string => `${r.kind}:${r.ref}`;

/** A Dauerbuchung stands in the list by its schedule and among the offers by its Vorlage, which its call names. */
const vorlageOf = (r: Right): string => String(r.switchOn?.input['vorlageId'] ?? r.ref);
export const sameRight = (a: Right, b: Right): boolean => a.kind === b.kind && (a.ref === b.ref || (a.kind === 'schedule' && vorlageOf(a) === vorlageOf(b)));

/** The rule of the restore itself: on these screens it is named with their word for a restore, as in the gear. */
export const RESTORE_RULE = 'access.restore_agent_powers';

export function nameOf(t: T, r: Right, locale: Locale): string {
  if (r.kind === 'dial') return t(`agent.capability.${r.ref}`);
  if (r.kind === 'setting' && r.ref === RESTORE_RULE) return t('agentRights.restoreRule');
  return typeof r.name === 'string' ? r.name : r.name[locale];
}

/** What the right had before anybody touched it. */
export function original(r: Right): RightValue | undefined {
  if (r.kind === 'autobook') return r.ceiling?.amountMinor;
  if (r.kind === 'schedule') return r.rhythm;
  return r.was;
}

export const valueOf = (row: Row): RightValue | undefined => row.value ?? original(row.right);

/** May the value differ from what the right had? A rhythm is told by how often it books. */
export function isChanged(row: Row): boolean {
  if (row.value === undefined || row.added === true) return false;
  const was = original(row.right);
  return typeof row.value === 'object' ? row.value.every !== (was as Rhythm | undefined)?.every : row.value !== was;
}

/** The words of a setting's value, from the engine's own presentation. */
function settingWords(t: T, r: Right, value: Scalar, locale: Locale, catalog: SettingsCatalog | null): string {
  if (r.allows !== undefined) return r.allows.map((f) => t(`agent.capability.${f}`)).join(', ');
  const entry: SettingEntryView | undefined = catalog?.settings.find((s) => s.key === r.ref);
  const word = (v: string): string => textOf(entry?.presentation.valueLabels?.[v], locale);
  const own = word(String(value));
  if (own !== '') return own;
  if (value === true || value === 'on') return t('agentRights.on');
  if (value === false || value === 'off') return t('agentRights.off');
  if (typeof value === 'number') {
    if (r.ref.endsWith('_rappen')) return formatMoney(value, 'CHF');
    const unit = entry?.schema.type === 'integer' ? entry.schema.unit : undefined;
    return unit === undefined || unit === 'items' ? String(value) : `${value} ${t(`settingsHub.unit.${unit}`)}`;
  }
  // A list of areas, families or pages.
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '')
    .map((part) => word(part) || textOf(catalog?.areas.find((a) => a.id === part)?.label, locale) || (hasMessage(`agent.capability.${part}`) ? t(`agent.capability.${part}`) : part))
    .join(', ');
}

/** What the right lets the agent do, with this value. */
export function valueText(t: T, row: Pick<Row, 'right' | 'added'>, value: RightValue | undefined, locale: Locale, catalog: SettingsCatalog | null): string {
  const r = row.right;
  switch (r.kind) {
    case 'autobook':
      return t('agentRights.value.autobook', { amount: formatMoney(Number(value ?? 0), r.ceiling?.currency ?? 'CHF').replace(' ', '\u00a0') });
    case 'schedule': {
      const rhythm = value as Rhythm | undefined;
      const text = t(`agentRights.value.schedule.${rhythm?.every ?? 'month'}`);
      return row.added === true && rhythm !== undefined && r.rhythm === undefined ? t('agentRights.value.from', { what: text, day: formatDate(rhythm.start) }) : text;
    }
    case 'setting':
      return value === undefined ? '' : settingWords(t, r, value as Scalar, locale, catalog);
    default:
      return t(`agentRights.value.${r.kind}`);
  }
}

/** What stood in the backup, short: the sentence is above it already. */
export function originalText(t: T, row: Row, locale: Locale, catalog: SettingsCatalog | null): string {
  const was = original(row.right);
  if (row.right.kind === 'autobook') return formatMoney(Number(was), row.right.ceiling?.currency ?? 'CHF');
  if (row.right.kind === 'schedule') return t(`agentRights.value.schedule.${(was as Rhythm).every}`);
  return valueText(t, row, was, locale, catalog);
}

/** The values to choose from, where there is a choice: a setting's wider ones, the rhythms of a Dauerbuchung. */
export function choicesOf(row: Row): readonly RightValue[] {
  const r = row.right;
  if (r.kind === 'schedule') {
    const now = valueOf(row) as Rhythm | undefined;
    return now === undefined ? [] : RHYTHMS.map((every) => ({ ...now, every }));
  }
  return r.kind === 'setting' && r.allows === undefined && (r.wider?.length ?? 0) > 1 ? r.wider! : [];
}

export const sameValue = (a: RightValue | undefined, b: RightValue | undefined): boolean => (typeof a === 'object' && typeof b === 'object' ? a.every === b.every : a === b);

/** The first day of the month after `today`. */
function nextMonth(today: string): string {
  const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
}

/** The value an added right starts with, and whether amounts have to be typed before it can be given. */
export function startValue(r: Right, today: string): { value: RightValue | undefined; asks: boolean } {
  if (r.kind === 'autobook') return { value: r.ceiling?.amountMinor, asks: true };
  if (r.kind === 'setting') return { value: r.wider?.[0], asks: false };
  if (r.kind !== 'schedule') return { value: undefined, asks: false };
  const asks = Object.fromEntries((r.asks ?? []).flatMap((a) => (a.amountMinor === undefined ? [] : [[String(a.leg), a.amountMinor]])));
  return { value: { ...(r.rhythm ?? { every: 'month', anchorDay: 1, start: nextMonth(today) }), asks }, asks: (r.asks ?? []).some((a) => a.amountMinor === undefined) };
}

/** What can be offered: nothing the call would refuse anyway, and a setting only where the engine names its wider values. */
export const isOfferable = (r: Right): boolean => r.blocked === undefined && (r.kind !== 'setting' || (r.wider?.length ?? 0) > 0);

/** Above this many rights the list is grouped by kind. */
export const GROUP_FROM = 13;

/** «1 Recht», «n Rechte»: the plural of every sentence about them. */
export const countText = (t: T, key: string, count: number, more: TParams = {}): string => t(`${key}.${count === 1 ? 'one' : 'other'}`, { count, ...more });
