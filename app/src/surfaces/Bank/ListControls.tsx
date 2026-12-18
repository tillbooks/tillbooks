/**
 * D178 N3 (A39 §20.4): the /bank list's own controls, beside the tabs: the Zeitraum (from, to), the money's
 * direction as a segmented control (Alle, Gutschriften, Belastungen) with the engine's counts per direction,
 * and the honest count with paging past 200.
 *
 * EVERY COUNT IS THE ENGINE'S (A39 §17.6). `list_bank_inbox` answers `total` (every active filter, the
 * direction included, across all pages) and `directionCounts` (the same filters WITHOUT the direction), so a
 * chip says what choosing it would list, and "1 bis 200 von 437" is the whole filtered list, never the
 * loaded page. The Studio narrows nothing itself.
 */
import { useEffect, useId, useRef, useState } from 'react';

import { FloatingCard } from '../../components/FloatingCard';

import { formatDate, useT } from '../../i18n';
import { CalendarGlyph } from '../../components/icons';
import { Segmented } from '../../components/Segmented';
import { DateField } from '../../components/DateField';

export type DirectionValue = 'all' | 'in' | 'out';

/** A booking date as the engine takes it (`YYYY-MM-DD`), or null for anything else. */
export function isoDateOrNull(raw: string | null | undefined): string | null {
  return raw !== null && raw !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null;
}

/** True when both ends are set and the start lies after the end: nothing is asked then. */
export function periodInverted(from: string | null, to: string | null): boolean {
  return from !== null && to !== null && from > to;
}

export function PeriodFilter({ from, to, onChange }: { from: string | null; to: string | null; onChange: (from: string | null, to: string | null) => void }) {
  const t = useT();
  const id = useId();
  const inverted = periodInverted(from, to);
  return (
    <fieldset className="bank-period" data-invalid={inverted ? 'true' : undefined}>
      <legend className="visually-hidden">{t('bankInbox.period.legend')}</legend>
      <label className="bank-period__field" htmlFor={`${id}-from`}>
        <span className="bank-period__label">{t('bankInbox.period.from')}</span>
        <DateField
          id={`${id}-from`}
          className="bank-period__input"
          value={from}
          max={to}
          invalid={inverted}
          {...(inverted ? { describedBy: `${id}-why` } : {})}
          onChange={(next) => onChange(isoDateOrNull(next), to)}
        />
      </label>
      <label className="bank-period__field" htmlFor={`${id}-to`}>
        <span className="bank-period__label">{t('bankInbox.period.to')}</span>
        <DateField
          id={`${id}-to`}
          className="bank-period__input"
          value={to}
          min={from}
          invalid={inverted}
          {...(inverted ? { describedBy: `${id}-why` } : {})}
          onChange={(next) => onChange(from, isoDateOrNull(next))}
        />
      </label>
      {inverted && (
        <span id={`${id}-why`} className="bank-period__why" role="status">
          {t('bankInbox.period.inverted')}
        </span>
      )}
    </fieldset>
  );
}

export function DirectionFilter({ value, counts, onChange }: { value: DirectionValue; counts: { in: number; out: number } | null; onChange: (next: DirectionValue) => void }) {
  const t = useT();
  // D216 B1: the counts muted after the word, without brackets, in the tabs' style.
  const count = (key: 'in' | 'out') => (counts === null ? {} : { count: counts[key] });
  return (
    <Segmented<DirectionValue>
      className="bank-direction"
      label={t('bankInbox.direction.label')}
      options={[
        // D216 B1: "34" is said once, in the tab: Alle carries no count of its own.
        { value: 'all', label: t('bankInbox.direction.all') },
        { value: 'in', label: t('bankInbox.direction.in'), ...count('in') },
        { value: 'out', label: t('bankInbox.direction.out'), ...count('out') },
      ]}
      value={value}
      onChange={onChange}
    />
  );
}

/**
 * D216 B1: the Zeitraum behind one button in the toolbar row: its glyph and "Zeitraum" (or the chosen dates), the two
 * date fields in a small card below it. An inverted range keeps the card open with its reason.
 */
export function PeriodToggle({ from, to, onChange }: { from: string | null; to: string | null; onChange: (from: string | null, to: string | null) => void }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const inverted = periodInverted(from, to);
  const shown = open || inverted;
  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event: MouseEvent) => {
      // The card is in the overlay layer, outside the wrapper in the DOM: a press inside it is not outside.
      const target = event.target as Node;
      if (wrap.current !== null && !wrap.current.contains(target) && card.current?.contains(target) !== true) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const set = from !== null || to !== null;
  const words = set ? `${from !== null ? formatDate(from) : ''}\u2013${to !== null ? formatDate(to) : ''}` : t('bankInbox.period.legend');
  return (
    <span className="bank-period-toggle" ref={wrap}>
      <button type="button" className={`btn btn--secondary btn--sm bank-period-toggle__btn${set ? ' bank-period-toggle__btn--set' : ''}`} aria-expanded={shown} aria-controls={`${id}-card`} onClick={() => setOpen((x) => !x)}>
        <CalendarGlyph size={16} />
        <span className="bank-period-toggle__words t-num">{words}</span>
      </button>
      <FloatingCard open={shown} anchorRef={wrap} cardRef={card} align="start" onDismiss={() => setOpen(false)} id={`${id}-card`} className="bank-period-toggle__card">
        <PeriodFilter from={from} to={to} onChange={onChange} />
      </FloatingCard>
    </span>
  );
}

/** The page the list shows: `offset` lines skipped, `shown` on screen, `total` matching every filter. */
export interface PageView {
  /** How many lines the earlier pages showed (the first line of this page is `offset + 1`). */
  offset: number;
  shown: number;
  total: number;
  pageSize: number;
  /** The engine said more lines follow (a next cursor on some status read). */
  more: boolean;
}

export function ListCount({ view, onPrevious, onNext }: { view: PageView; onPrevious: () => void; onNext: () => void }) {
  const t = useT();
  const { offset, shown, total, pageSize, more } = view;
  const paged = offset > 0 || more || total > pageSize;
  return (
    <div className="bank-count" data-paged={paged ? 'true' : undefined}>
      <span className="bank-count__text t-num" role="status" aria-live="polite">
        {!paged
          ? t(total === 1 ? 'bankInbox.count.one' : 'bankInbox.count.other', { count: total })
          : t('bankInbox.count.range', { first: shown === 0 ? 0 : offset + 1, last: offset + shown, total })}
      </span>
      {paged && (
        <span className="bank-count__pages">
          <button type="button" className="btn btn--ghost btn--sm" disabled={offset === 0} onClick={onPrevious}>
            {t('bankInbox.count.previous')}
          </button>
          <button type="button" className="btn btn--ghost btn--sm" disabled={!more && offset + shown >= total} onClick={onNext}>
            {t('bankInbox.count.next')}
          </button>
        </span>
      )}
    </div>
  );
}
