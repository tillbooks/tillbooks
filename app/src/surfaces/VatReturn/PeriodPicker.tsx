/**
 * S2, the Periodenwähler.
 *
 * RECOGNITION OVER RECALL, STRUCTURALLY. The list comes from `vat_periods`, so the operator picks a
 * real period and can never type `2026-Q5` or a period their workspace's cadence does not have. The
 * engine emits quarters under effektiv and halves under Saldo unless the ESTV granted another rhythm, and the picker renders exactly what
 * it is given: constructing periods client-side from a hardcoded quarter assumption is how an
 * annual filer ends up looking at four boxes their ESTV approval does not contain.
 *
 * Months and years come the same way: where the ESTV granted another rhythm (US-A07.18, recorded in the MWST-Einstellungen), the
 * engine lists those periods.
 *
 * WHY THIS IS NOT A `<select>`. Each row carries three facts (the label, its due date or amount and the
 * status) and the status has to be a WORD beside a glyph rather than a colour. A native select
 * holds one string per option, so the status would have to be crammed into the label or dropped. It
 * is a listbox-shaped menu instead, built the way the rest of the Studio builds its menus.
 */
import { useEffect, useRef, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { ChevronDownGlyph, VOCABULARY } from '../../components/icons';
import { FloatingCard } from '../../components/FloatingCard';
import { Skeleton } from '../../components/states';
import { YearSwitch } from './PeriodList';
import { PeriodFact, StateWord } from './StateWord';
import { periodTitle, statusOf, todayIso, type VatPeriod } from './model';
import { type Unit } from './money';

/**
 * Where the menu stands. `older` and `newer`: open, drawn anew by that arrow, which gets the focus again. `back`: closed
 * by Escape or a pick, and the button takes the focus once.
 */
export type Picking = false | 'open' | 'older' | 'newer' | 'back';

export interface PeriodPickerProps {
  periods: VatPeriod[];
  loading: boolean;
  failed: boolean;
  selected: string | null;
  year: string;
  /** Net amount per period label; absent until known. */
  amounts: ReadonlyMap<string, number>;
  currency: Unit;
  onYear: (year: string) => void;
  onSelect: (label: string) => void;
  onRetry: () => void;
  /** Held by the page: another year replaces the head card with its picker, and the menu stays open over it. */
  picking: Picking;
  setPicking: (next: Picking) => void;
}

export function PeriodPicker({ periods, loading, failed, selected, year, amounts, currency, onYear, onSelect, onRetry, picking, setPicking }: PeriodPickerProps) {
  const t = useT();
  const wrapRef = useRef<HTMLDivElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const today = todayIso();
  const open = picking !== false && picking !== 'back';

  useEffect(() => {
    if (!open) return undefined;
    const onDocument = (event: MouseEvent) => {
      // The menu is in the overlay layer, outside the wrapper in the DOM: a press inside it is not outside.
      const target = event.target as Node;
      if (wrapRef.current !== null && !wrapRef.current.contains(target) && popRef.current?.contains(target) !== true) setPicking(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      setPicking('back');
    };
    document.addEventListener('mousedown', onDocument);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocument);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, setPicking]);

  // The card is measured against the button, so on a fresh mount it waits until the button stands.
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  useEffect(() => {
    if (!ready || (picking !== 'older' && picking !== 'newer')) return;
    const [older, newer] = popRef.current?.querySelectorAll<HTMLButtonElement>('.vr-year button') ?? [];
    const pressed = picking === 'older' ? older : newer;
    (pressed?.disabled === false ? pressed : picking === 'older' ? newer : older)?.focus();
  }, [ready, picking, year]);

  // A frame later: a pick can still change the head, and with it the button that stands.
  useEffect(() => {
    if (picking !== 'back') return undefined;
    const frame = window.requestAnimationFrame(() => {
      triggerRef.current?.focus({ preventScroll: true });
      setPicking(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [picking, setPicking]);

  const label = selected === null ? t('vat.return.pickPeriod') : periodTitle(selected);

  return (
    <div className="vr-picker" ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        className="btn btn--secondary btn--sm vr-picker-trigger"
        aria-label={t('vat.return.periodTrigger', { period: label })}
        aria-expanded={open}
        aria-haspopup="true"
        onClick={() => setPicking(open ? false : 'open')}
      >
        {label}
        <ChevronDownGlyph size={16} />
      </button>
      {/* The menu hangs from the trigger in the overlay layer; wherever the pane is narrower than it, the
          shared placement moves it back inside (a fixed `right: 0` in flow once cut it off). */}
      <FloatingCard open={open && ready} anchorRef={wrapRef} cardRef={popRef} align="start" follow onDismiss={() => setPicking(false)} className="vr-picker-pop panel">
          <YearSwitch
            year={year}
            onYear={(next) => {
              setPicking(next < year ? 'older' : 'newer');
              onYear(next);
            }}
          />
          {loading && <Skeleton rows={3} height={24} />}
          {/* Never an empty dropdown: an error row with a retry, because a blank menu reads as
              "there is nothing to pick" and sends the operator looking in the wrong place. */}
          {!loading && failed && (
            <div className="vr-picker-error">
              <p>{t('vat.return.periodsFailed')}</p>
              <button type="button" className="btn btn--secondary btn--sm" onClick={onRetry}>
                {t('states.error.retry')}
              </button>
            </div>
          )}
          {!loading && !failed && periods.length === 0 && (
            <div className="vr-picker-empty">
              <p>{t('vat.return.periods.empty')}</p>
              <p className="vr-picker-hint">{t('vat.return.periods.emptyHint')}</p>
            </div>
          )}
          {!loading && !failed && periods.length > 0 && (
            // `role="none"` on the list scaffolding: a `menu` OWNS its `menuitem*` children, and an
            // intervening `ul`/`li` breaks that ownership (axe `aria-required-children` and
            // `aria-required-parent`). Making the wrappers presentational keeps the list semantics
            // out of the way without giving up the markup the CSS hangs on.
            <ul className="vr-picker-list" role="menu" aria-label={t('vat.return.periodMenu')}>
              {periods.map((period) => {
                const status = statusOf(period, today);
                return (
                  <li key={period.label} role="none">
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={period.label === selected}
                      className="vr-picker-item"
                      title={`${formatDate(period.periodStart)} ${t('vat.return.rangeTo')} ${formatDate(period.periodEnd)}`}
                      onClick={() => {
                        onSelect(period.label);
                        setPicking('back');
                      }}
                    >
                      <span className="vr-picker-tick">{period.label === selected && <VOCABULARY.done.glyph size={16} />}</span>
                      <span className="vr-picker-label">{periodTitle(period.label)}</span>
                      <StateWord status={status} />
                      <PeriodFact period={period} amount={amounts.get(period.label)} currency={currency} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
      </FloatingCard>
    </div>
  );
}
