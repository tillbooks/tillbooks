/** The Journal's period: a chip that says it, and the menu below with the last months, the quarter, the year or two days. */
import { useRef, useState } from 'react';

import { DateField } from '../../components/DateField';
import { FloatingCard } from '../../components/FloatingCard';
import { CalendarGlyph, ChevronDownGlyph, VOCABULARY } from '../../components/icons';
import { useDismiss } from './useDismiss';
import { useI18n } from '../../i18n';
import { periodChoices, periodLabel, samePeriod, type Period } from './period';

const DoneGlyph = VOCABULARY.done.glyph;

export function usePeriodLabel(): (p: Period) => string {
  const { t, locale } = useI18n();
  return (p) => periodLabel(p, locale, { quarter: (n, year) => t('journal.period.quarter', { n, year }), range: (from, to) => t('journal.period.range', { from, to }) });
}

export function PeriodChip({ period, today, onChange }: { period: Period; today: string; onChange: (p: Period) => void }) {
  const { t } = useI18n();
  const label = usePeriodLabel();
  const [open, setOpen] = useState(false);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  useDismiss(open, [anchor, card], (refocus) => {
    setOpen(false);
    if (refocus) anchor.current?.focus();
  });
  const [draft, setDraft] = useState<{ from: string | null; to: string | null }>({ from: null, to: null });
  const typed = (next: { from: string | null; to: string | null }) => {
    setDraft(next);
    if (next.from !== null && next.to !== null && next.from <= next.to) onChange({ from: next.from, to: next.to });
  };
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="jl-chip"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('journal.period.label', { period: label(period) })}
        onClick={() => {
          setDraft({ from: period.from, to: period.to });
          setOpen((o) => !o);
        }}
      >
        <CalendarGlyph size={16} />
        <span>{label(period)}</span>
        <ChevronDownGlyph size={16} />
      </button>
      <FloatingCard open={open} anchorRef={anchor} cardRef={card} align="start" estimate={280} follow dialog aria-label={t('journal.period.menu')} onDismiss={() => setOpen(false)} className="jl-pop">
        {periodChoices(today).map((p) => (
          <button
            key={`${p.from}${p.to}`}
            type="button"
            className="jl-pop__option"
            aria-pressed={samePeriod(p, period)}
            onClick={() => {
              onChange(p);
              setOpen(false);
              anchor.current?.focus();
            }}
          >
            <span className="jl-pop__mark">{samePeriod(p, period) && <DoneGlyph size={16} />}</span>
            {label(p)}
          </button>
        ))}
        <div className="jl-pop__form">
          <DateField value={draft.from} max={draft.to} ariaLabel={t('journal.period.from')} onChange={(from) => typed({ ...draft, from })} />
          <DateField value={draft.to} min={draft.from} ariaLabel={t('journal.period.to')} onChange={(to) => typed({ ...draft, to })} />
        </div>
      </FloatingCard>
    </>
  );
}
