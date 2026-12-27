/**
 * «Zeitachse», the view the page starts with (the owner's pick of 22.12.2026): when the money will probably come. One bar
 * per week over the invoices of that week; a week pressed shows only its own, pressed again all of them.
 *
 * The day is calculated by the engine from past payments (`expectedPay`) and says so on hover. What is later than any
 * payment before cannot be foreseen and stands in front, on its own.
 */
import { useCallback, useMemo } from 'react';

import { useT } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { CalendarGlyph, HelpGlyph, VOCABULARY } from '../../components/icons';
import { Tooltip } from '../../components/Tooltip';
import { InvoiceTable } from './InvoiceTable';
import { amountText } from './paySelection';
import { dayMonth, foldingGroup, invoicesText, unknownWhy, useFolded, type ViewProps } from './shared';
import { addDays, byExpected, creditRows, customerInScope, invoiceInScope, invoiceRows, sumBase, weekNumber, weeksOf, type InvoiceRow, type WeekKey, type Weeks } from './views';

const AddGlyph = VOCABULARY.add.glyph;
const BAR_MAX = 84;
/** A whole amount: the bars compare, the table has the Rappen. */
const francs = (minor: number): string => amountText(Math.round(minor / 100) * 100).slice(0, -3);

/** The short name of a week, for its bar and for the chip in the head. */
export function weekName(t: ReturnType<typeof useT>, weeks: Weeks, key: WeekKey): string {
  if (key === 'none') return t('openItems.weeks.none');
  if (key === 'later') return t('openItems.weeks.later');
  return key === weeks.now ? t('openItems.weeks.now') : t('openItems.weeks.week', { n: weekNumber(key) });
}

export interface TimelineProps extends ViewProps {
  weeks: Weeks;
  week: WeekKey | null;
  onWeek: (week: WeekKey | null) => void;
}

/** The weeks over every open invoice; the head names the chosen one from the same answer. */
export function useWeeks(customers: ViewProps['customers'], today: string): Weeks {
  const [span] = usePref<string>('open_items.timeline_span');
  return useMemo(() => weeksOf(invoiceRows(customers), today, span), [customers, today, span]);
}

export function Timeline({ weeks, week, onWeek, customers, scope, ...rest }: TimelineProps) {
  const t = useT();
  const [folded, turn] = useFolded();
  const all = useMemo(() => invoiceRows(customers), [customers]);
  const rows = useMemo(
    () => [
      ...all.filter((r) => invoiceInScope(r, scope) && (week === null || weeks.keyOf(r) === week)).sort(byExpected),
      // Who only has credit stands in no week, but stands here: nobody's money is left out of the list.
      ...(week === null ? creditRows(customers.filter((c) => customerInScope(c, scope))) : []),
    ],
    [all, customers, scope, week, weeks],
  );
  const byWeek = useMemo(() => {
    const out = new Map<WeekKey, InvoiceRow[]>();
    for (const r of all) out.set(weeks.keyOf(r), [...(out.get(weeks.keyOf(r)) ?? []), r]);
    return out;
  }, [all, weeks]);
  const most = Math.max(1, ...weeks.weeks.map((w) => sumBase(byWeek.get(w) ?? [])));
  const { phone } = rest;

  const group = useCallback(
    (shown: readonly InvoiceRow[]) =>
      ['none', ...weeks.weeks, 'later', 'credit'].flatMap((key) => {
        const mine = shown.filter((r) => (r.credit === null ? weeks.keyOf(r) : 'credit') === key);
        if (mine.length === 0) return [];
        if (key === 'credit') return [foldingGroup({ key, name: t('openItems.weeks.credit'), glyph: <AddGlyph size={16} />, rows: mine, open: !folded.has(key), onToggle: () => turn(key) })];
        const span = phone || key === 'none' || key === 'later' ? '' : `, ${t('openItems.weeks.span', { from: dayMonth(key), to: dayMonth(addDays(key, 6)) })}`;
        const name =
          key === 'none'
            ? t('openItems.weeks.noneGroup')
            : key === 'later'
              ? t('openItems.weeks.laterGroup', { from: dayMonth(addDays(weeks.last, 7)) })
              : `${key === weeks.now ? t('openItems.weeks.nowGroup') : t('openItems.weeks.week', { n: weekNumber(key) })}${span}`;
        return [foldingGroup({ key, name, glyph: key === 'none' ? <HelpGlyph size={16} /> : <CalendarGlyph size={16} />, rows: mine, open: !folded.has(key), onToggle: () => turn(key) })];
      }),
    [weeks, folded, turn, phone, t],
  );

  const press = (key: WeekKey) => onWeek(week === key ? null : key);
  const side = (key: 'none' | 'later', tip: string) => {
    const mine = byWeek.get(key) ?? [];
    return mine.length === 0 ? null : (
      <Tooltip key={key} content={tip}>
        <button type="button" className="oi-week oi-week--side" aria-pressed={week === key} onClick={() => press(key)}>
          <span className="oi-dim">{weekName(t, weeks, key)}</span>
          <b className="t-num">{francs(sumBase(mine))}</b>
          <span className="oi-dim">{invoicesText(t, mine.length)}</span>
        </button>
      </Tooltip>
    );
  };

  return (
    <>
      <div className="oi-card">
        <Tooltip content={t('openItems.weeks.how')}>
          <span className="oi-card-title" tabIndex={0}>{t('openItems.weeks.title')}</span>
        </Tooltip>
        <div className="oi-weeks" role="group" aria-label={t('openItems.weeks.title')}>
          {side('none', t(unknownWhy(byWeek.get('none') ?? [])))}
          {weeks.weeks.map((w) => {
            const mine = byWeek.get(w) ?? [];
            const sum = sumBase(mine);
            const now = w === weeks.now ? ' oi-week-now' : ' oi-dim';
            return (
              <Tooltip key={w} content={t('openItems.weeks.bar', { from: dayMonth(w), to: dayMonth(addDays(w, 6)), invoices: invoicesText(t, mine.length), amount: `${rest.view.baseCurrency} ${amountText(sum)}` })}>
                <button type="button" className="oi-week" aria-pressed={week === w} onClick={() => press(w)}>
                  <span className="t-num">{sum > 0 ? francs(sum) : ''}</span>
                  <span className="oi-week-bar" style={{ height: `${Math.round((sum / most) * BAR_MAX)}px` }} />
                  <span className={now.trim()}>{t('openItems.weeks.week', { n: weekNumber(w) })}</span>
                  <span className={now.trim()}>{w === weeks.now ? t('openItems.weeks.now') : dayMonth(w)}</span>
                </button>
              </Tooltip>
            );
          })}
          {side('later', t('openItems.weeks.after', { date: dayMonth(addDays(weeks.last, 6)) }))}
        </div>
      </div>
      <InvoiceTable {...rest} id="open-items-timeline" caption={t('openItems.view.timeline')} rows={rows} about="expected" group={group} />
    </>
  );
}
