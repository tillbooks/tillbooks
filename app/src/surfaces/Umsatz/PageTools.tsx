/**
 * turnover-2, the controls in the head of the Umsatz page: the period (month, quarter, year, or any two days) and «Neue
 * Grafik».
 */
import { fiscalYearStartFor, yearRange } from '../../../../src/core/reports/statementPeriod.js';
import { TURNOVER_MAX_DAYS } from '../../../../src/core/settlement/turnoverSpec.js';
import { VOCABULARY } from '../../components/icons';
import { useRef, useState } from 'react';

import { useI18n } from '../../i18n';
import { Select } from '../../components/Select';
import { Segmented } from '../../components/Segmented';
import { CHART_TYPE_GLYPHS, type ChartTypeName } from '../../components/icons/chartTypes';
import { IconButton } from '../../components/IconButton';
import type { InsightLocale } from '../../components/charts/insightScale';
import { Pop } from './Pop';
import { RangeFields } from './BoardEditor';
import { complete, isEvents, isTime, nameOf, windowWords, type TurnoverChart } from './boardModel';
import type { Proposal } from './useBoard';

/** One period of `settlement_periods`: whether TILL observed events there and whether any waits. */
export interface SettlementPeriod {
  from: string;
  to: string;
  state: 'to_book' | 'waits_payout' | 'booked' | 'empty';
  booked: number;
  waiting: number;
  observed: number;
}

const DAY_MS = 86_400_000;

export type PeriodUnit = 'month' | 'quarter' | 'year';
export interface ShownPeriod {
  from: string;
  to: string;
  unit: string;
}

/** The day a year starts when the book has not said (`MM-DD`). */
export const CALENDAR_YEAR = '01-01';

/** The same period one step earlier or later (a quarter, a month, a business year by the reports' own rule). */
export function shiftPeriod(from: string, unit: string, dir: -1 | 1, yearStart: string = from.slice(5)): { from: string; to: string } {
  if (unit === 'year') return yearRange(Number(from.slice(0, 4)) + dir, yearStart);
  const months = unit === 'month' ? 1 : 3;
  const y = Number(from.slice(0, 4));
  const m = Number(from.slice(5, 7)) - 1 + dir * months;
  const day = Number(from.slice(8, 10));
  const start = new Date(Date.UTC(y, m, day));
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, day) - DAY_MS);
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(start), to: iso(end) };
}

/** The period of `unit` around a day (the engine's `periodAround`): a year is the business year of the book. */
export function periodAround(day: string, unit: string, yearStart: string): { from: string; to: string } {
  if (unit === 'year') return yearRange(Number(fiscalYearStartFor(day, yearStart).slice(0, 4)), yearStart);
  const y = Number(day.slice(0, 4));
  const m = Number(day.slice(5, 7));
  const start = unit === 'month' ? m - 1 : Math.floor((m - 1) / 3) * 3;
  const months = unit === 'month' ? 1 : 3;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  return { from: iso(new Date(Date.UTC(y, start, 1))), to: iso(new Date(Date.UTC(y, start + months, 0))) };
}

/** Which unit a window is exactly one of; a window of its own is none. */
export function unitOfWindow(from: string, to: string, yearStart: string): PeriodUnit | 'custom' {
  return (['month', 'quarter', 'year'] as const).find((u) => {
    const p = periodAround(from, u, yearStart);
    return p.from === from && p.to === to;
  }) ?? 'custom';
}

const isDay = (d: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(d) && new Date(`${d}T00:00:00Z`).toJSON()?.slice(0, 10) === d;
const daysOf = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / DAY_MS + 1;

/** `?from=&to=` as a review period, or null. */
export function periodFromSearch(search: string, yearStart: string): ShownPeriod | null {
  const q = new URLSearchParams(search);
  const from = q.get('from');
  const to = q.get('to');
  if (from === null || to === null || !isDay(from) || !isDay(to) || to < from || daysOf(from, to) > TURNOVER_MAX_DAYS) return null;
  return { from, to, unit: unitOfWindow(from, to, yearStart) };
}

/**
 * The periods a person can pick, the newest first: four after the one shown, the one shown and eight before, in its unit
 * (around a window of its own: the quarters). One with settlement events says whether any waits; one without says nothing,
 * because its invoices are turnover all the same.
 */
export function periodOptions(shown: ShownPeriod, states: readonly SettlementPeriod[], t: (key: string) => string, locale: InsightLocale, yearStart: string): { value: string; label: string; hint?: string }[] {
  const own = shown.unit === 'custom';
  const unit = own ? 'quarter' : shown.unit;
  const base = own ? periodAround(shown.to, 'quarter', CALENDAR_YEAR) : { from: shown.from, to: shown.to };
  const list = [base];
  for (let k = 0; k < 4; k += 1) list.unshift(shiftPeriod(list[0]!.from, unit, 1, yearStart));
  for (let k = 0; k < 8; k += 1) list.push(shiftPeriod(list.at(-1)!.from, unit, -1, yearStart));
  const stateOf = new Map(states.map((s) => [`${s.from}|${s.to}`, s.state]));
  return list.map((p) => {
    const value = `${p.from}|${p.to}`;
    const state = stateOf.get(value);
    return { value, label: windowWords(p, locale), ...(state === undefined || state === 'empty' ? {} : { hint: t(`umsatz.periodState.${state}`) }) };
  });
}

const OWN = 'own';
const AddGlyph = VOCABULARY.add.glyph;
const OwnGlyph = VOCABULARY.customize.glyph;

export function PeriodBar({ shown, yearStart, states, phone, onPick }: { shown: ShownPeriod; yearStart: string; states: readonly SettlementPeriod[]; phone: boolean; onPick: (period: ShownPeriod) => void }) {
  const { t, locale } = useI18n();
  const anchor = useRef<HTMLSpanElement | null>(null);
  const [own, setOwn] = useState(false);
  const words = windowWords(shown, locale);
  return (
    <span className="umsatz-period">
      <Segmented
        label={t('umsatz.unit.label')}
        value={shown.unit}
        options={(['month', 'quarter', 'year'] as const).map((u) => ({ value: u as string, label: t(`umsatz.unit.${u}`) }))}
        // The end of the window stays: a year becomes its last quarter, a quarter its last month.
        onChange={(u) => onPick({ ...periodAround(shown.to, u, yearStart), unit: u })}
      />
      <span ref={anchor}>
        <Select
          ariaLabel={t('umsatz.period')}
          value={shown.unit === 'custom' ? OWN : `${shown.from}|${shown.to}`}
          displayLabel={words}
          options={[{ value: OWN, label: t('umsatz.board.ownPeriod') }, ...periodOptions(shown, states, t, locale, yearStart)]}
          onChange={(value) => {
            if (value === OWN) {
              setOwn(true);
              return;
            }
            const [from, to] = value.split('|') as [string, string];
            onPick({ from, to, unit: unitOfWindow(from, to, yearStart) });
          }}
        />
        {own ? (
          <Pop anchorRef={anchor} name={t('umsatz.board.ownPeriod')} phone={phone} align="end" opener={() => anchor.current?.querySelector('[role="combobox"], button') ?? null} onClose={() => setOwn(false)}>
            <RangeFields from={shown.from} to={shown.to} onChange={(w) => onPick({ ...w, unit: unitOfWindow(w.from, w.to, yearStart) })} />
          </Pop>
        ) : null}
      </span>
    </span>
  );
}

/** «Neue Grafik»: one of one's own, the offers, and the figures the board does not show. */
export function AddChart({ charts, proposals, palette, phone, canPost, onAdd }: { charts: readonly TurnoverChart[]; proposals: readonly Proposal[]; palette: string; phone: boolean; canPost: boolean; onAdd: (fields: Record<string, unknown>) => void }) {
  const { t, locale } = useI18n();
  const anchor = useRef<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const offers = proposals.filter((p) => canPost || p.chart.measure !== 'to_book').map((p) => {
    const chart = complete(p.chart, palette);
    const type: ChartTypeName = chart.type === 'bar' && !isTime(chart.groupBy) ? 'rows' : chart.type;
    return { chart, given: p.chart, type, name: `${nameOf(chart, locale)}${chart.period === 'last_12_months' ? `, ${t('umsatz.board.twelve')}` : ''}` };
  });
  const missing = (c: TurnoverChart) => !charts.some((x) => x.measure === c.measure && x.type === c.type && x.groupBy === 'none');
  const drawn = offers.filter((o) => o.chart.type !== 'number' && (!isEvents(o.chart) || missing(o.chart)));
  const figures = offers.filter((o) => o.chart.type === 'number' && missing(o.chart));
  const option = (key: string, name: string, type: ChartTypeName, given: Record<string, unknown>) => {
    const Glyph = CHART_TYPE_GLYPHS[type];
    return (
      <button
        key={key}
        type="button"
        className="umsatz-option"
        onClick={() => {
          setOpen(false);
          onAdd(given);
        }}
      >
        {key === 'own' ? <OwnGlyph size={16} /> : <Glyph size={16} />}
        {name}
      </button>
    );
  };
  return (
    <span ref={anchor}>
      {phone ? (
        <IconButton icon="add" name={t('umsatz.board.add')} context="" aria-expanded={open} onClick={() => setOpen(!open)} />
      ) : (
        <button type="button" className="btn btn--secondary" aria-expanded={open} onClick={() => setOpen(!open)}>
          <AddGlyph size={16} />
          {t('umsatz.board.add')}
        </button>
      )}
      {open ? (
        <Pop anchorRef={anchor} name={t('umsatz.board.add')} phone={phone} align="end" className="umsatz-pop--list" opener={() => anchor.current?.querySelector('button') ?? null} onClose={() => setOpen(false)}>
          {option('own', t('umsatz.board.ownChart'), 'bar', { measure: 'turnover', groupBy: 'month', type: 'bar' })}
          <p className="umsatz-option__head">{t('umsatz.board.chart')}</p>
          {drawn.map((o, i) => option(`c${i}`, o.name, o.type, o.given))}
          {figures.length === 0 ? null : <p className="umsatz-option__head">{t('umsatz.board.figure')}</p>}
          {figures.map((o, i) => option(`f${i}`, o.name, o.type, o.given))}
        </Pop>
      ) : null}
    </span>
  );
}
