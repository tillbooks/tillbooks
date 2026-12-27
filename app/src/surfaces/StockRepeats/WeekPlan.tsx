/**
 * «Wochenplan», the third form of «Wiederholungen» (`inventory.repeats_view = week_plan`): repeats down, six weeks across
 * (four where there is less room), every day a mark in its week. A check is a booked day, a dash a skipped one, a filled mark
 * a day that is due, with the triangle once it is late; a day still to come is its date alone. A mark opens its day under the
 * row, the name opens the form.
 */
import { useMemo, useState, type ReactNode } from 'react';

import { formatDate, useT } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { DashGlyph, DoneCheckGlyph, WarnTriangleGlyph } from '../../components/icons';
import type { Size } from './DayPanel';
import { addDays, dayKey, isoWeek, mondayOf, seriesDays, weekdayOf, type DayRow, type Repeat } from './repeats';

/** The days of one repeat from `from` to `to`: what was booked or skipped, what is due, what is still to come. */
export function planDays(repeat: Repeat, today: string, from: string, to: string): DayRow[] {
  const inside = (on: string) => on >= from && on <= to;
  const out: DayRow[] = repeat.handled.filter((h) => inside(h.on)).map((h) => ({ key: dayKey(repeat.id, h.on), group: 'done', repeat, on: h.on, status: h.status, handled: h }));
  if (!repeat.closed) {
    for (const on of repeat.dueDays.filter(inside)) out.push({ key: dayKey(repeat.id, on), group: 'due', repeat, on, status: 'due', handled: null });
    const settled = new Set(repeat.handled.map((h) => h.on));
    const first = addDays(today, 1);
    for (const on of seriesDays(repeat, first > from ? first : from, to)) if (!settled.has(on)) out.push({ key: dayKey(repeat.id, on), group: 'next', repeat, on, status: 'next', handled: null });
  }
  return out.sort((a, b) => (a.on < b.on ? -1 : 1));
}

const shortDay = (iso: string): string => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;

export function WeekPlan({
  size,
  repeats,
  today,
  openDay,
  onOpenDay,
  onEdit,
  panel,
  state,
  rhythm,
  none,
}: {
  size: Size;
  repeats: readonly Repeat[];
  today: string;
  openDay: string | null;
  onOpenDay: (key: string | null) => void;
  onEdit: (repeatId: string) => void;
  panel: (row: DayRow) => ReactNode;
  /** How a day stands, in the words of the lists. */
  state: (row: DayRow) => ReactNode;
  rhythm: (repeat: Repeat) => string;
  /** What stands where the search leaves no repeat. */
  none: ReactNode;
}) {
  const t = useT();
  const count = size === 'wide' ? 6 : 4;
  /** How many weeks the plan is moved from its place around today. */
  const [moved, setMoved] = useState(0);
  const thisWeek = mondayOf(today);
  const first = addDays(thisWeek, (moved - (size === 'wide' ? 2 : 1)) * 7);
  const weeks = useMemo(() => Array.from({ length: count }, (_, i) => addDays(first, i * 7)), [first, count]);
  const last = addDays(first, count * 7 - 1);
  const days = useMemo(() => new Map(repeats.map((r) => [r.id, planDays(r, today, first, last)])), [repeats, today, first, last]);
  const chosen = [...days.values()].flat().find((d) => d.key === openDay) ?? null;
  // One week stays in view, so nobody loses the thread.
  const move = (weeksOn: number) => {
    setMoved((n) => (weeksOn === 0 ? 0 : n + weeksOn));
    onOpenDay(null);
  };

  const mark = (d: DayRow) => {
    const late = d.status === 'due' && d.on < today;
    return (
      <button
        key={d.key}
        type="button"
        className="stock-repeats__mark"
        data-status={d.status}
        data-today={d.status === 'due' && !late ? '' : undefined}
        aria-expanded={d.key === openDay}
        aria-label={t(d.status === 'due' ? 'stockRepeats.plan.dayDue' : d.status === 'next' ? 'stockRepeats.plan.dayNext' : d.status === 'booked' ? 'stockRepeats.plan.dayBooked' : 'stockRepeats.plan.daySkipped', { date: formatDate(d.on) })}
        onClick={() => onOpenDay(d.key === openDay ? null : d.key)}
      >
        {late && <WarnTriangleGlyph size={16} aria-hidden="true" />}
        {d.status === 'booked' && <DoneCheckGlyph size={16} aria-hidden="true" />}
        {d.status === 'skipped' && <DashGlyph size={16} aria-hidden="true" />}
        <span className="t-num">{size === 'phone' ? `${Number(d.on.slice(8, 10))}.` : shortDay(d.on)}</span>
      </button>
    );
  };

  const columns: DataTableColumn<Repeat>[] = [
    {
      key: 'repeat',
      header: t('stockRepeats.col.repeat'),
      rowHeader: true,
      render: (r) => (
        <button type="button" className="stock-repeats__name stock-repeats__nameAct" onClick={() => onEdit(r.id)}>
          {r.name}
          <small>{r.closed ? t('stockRepeats.when.closed') : rhythm(r)}</small>
        </button>
      ),
    },
    ...weeks.map<DataTableColumn<Repeat>>((monday) => ({
      key: monday,
      header: t('stockRepeats.col.week', { n: String(isoWeek(monday)) }),
      sub: shortDay(monday),
      control: true,
      render: (r) => <span className="stock-repeats__week">{(days.get(r.id) ?? []).filter((d) => d.on >= monday && d.on <= addDays(monday, 6)).map(mark)}</span>,
    })),
  ];

  return (
    <div className="stock-repeats__plan" data-size={size} data-now={weeks.indexOf(thisWeek)}>
      <div className="stock-repeats__planNav">
        <IconButton icon="previous" small name={t('stockRepeats.plan.earlier')} context="" onClick={() => move(1 - count)} />
        <span className="stock-repeats__range t-num">{t('stockRepeats.plan.range', { from: formatDate(first), to: formatDate(last) })}</span>
        <IconButton icon="next" small name={t('stockRepeats.plan.later')} context="" onClick={() => move(count - 1)} />
        {moved !== 0 && (
          <button type="button" className="btn btn--ghost" onClick={() => move(0)}>
            {t('stockRepeats.plan.today')}
          </button>
        )}
      </div>
      <DataTable
        plain
        columns={columns}
        rows={[...repeats]}
        rowKey={(r) => r.id}
        caption={t('stockRepeats.caption.week_plan')}
        {...(repeats.length === 0 ? { newRow: none } : {})}
        expand={{
          label: (r) => t('stockRepeats.open.repeat', { name: r.name }),
          byRow: false,
          openKey: chosen?.repeat.id ?? null,
          onOpenChange: () => onOpenDay(null),
          render: () =>
            chosen === null ? null : (
              <div className="stock-repeats__op">
                <div className="stock-repeats__dayHead">
                  <b className="t-num">{t('stockRepeats.plan.dayTitle', { weekday: t(`stockRepeats.weekday.${weekdayOf(chosen.on)}`), date: formatDate(chosen.on) })}</b>
                  <span className="stock-repeats__gap" />
                  {state(chosen)}
                </div>
                {panel(chosen)}
              </div>
            ),
        }}
      />
    </div>
  );
}
