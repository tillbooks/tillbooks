/**
 * D216 W7 (owner, 20.11.2026): THE DATE FIELD'S CALENDAR IS THE STUDIO'S OWN.
 *
 * The D195 field opened the browser's picker on a hidden `type="date"` (`showPicker()`). Inside TILL.app the
 * Studio runs in a macOS WKWebView, where that picker does not open the same way (and in some versions not at
 * all), and its look and its format are the operating system's, never the person's. This popover is the same
 * in WKWebView and every browser: it opens BELOW the field (DESIGN.md: a dropdown never covers its trigger),
 * stays inside the viewport, weeks start on Monday, and the chosen day goes back into the field in the person's
 * format (TT.MM.JJJJ by default).
 *
 * KEYBOARD (the WAI-ARIA date picker dialog pattern): the chosen day (or today) takes the focus on opening;
 * the arrows move a day or a week, Page Up and Page Down a month (with Shift a year), Home and End the week's
 * first and last day, Enter or Space chooses (the day is a button), Escape closes and puts the focus back in the field. A day outside
 * `min`/`max` is shown but cannot be chosen.
 *
 * It renders into `document.body` at fixed coordinates under the field, so no clipping parent (a sticky header,
 * a card) cuts it, and it closes on a press outside it.
 */
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';

import { useI18n } from '../i18n';
import { bookToday } from '../lib/bookDay';
import { useKeepInView } from '../lib/useKeepInView';

export interface DateCalendarProps {
  /** The chosen day, ISO, or null. */
  value: string | null;
  min?: string | null;
  max?: string | null;
  /** The element the calendar opens under (the field). */
  anchor: HTMLElement | null;
  onPick: (iso: string) => void;
  /** Closed without a pick (Escape, a press outside); the host puts the focus back. */
  onClose: () => void;
  /** Today, ISO (a suite pins it). */
  today?: string;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** ISO for a UTC date. */
export function isoOf(d: Date): string {
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

function dateOf(iso: string): Date {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y ?? 1970, (m ?? 1) - 1, d ?? 1));
}

/** `iso` moved by `days`. */
export function addDays(iso: string, days: number): string {
  const d = dateOf(iso);
  d.setUTCDate(d.getUTCDate() + days);
  return isoOf(d);
}

/** `iso` moved by `months`, the day kept or clamped to the month's last ("31.01." plus one month is "28.02."). */
export function addMonths(iso: string, months: number): string {
  const d = dateOf(iso);
  const day = d.getUTCDate();
  const first = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, last));
  return isoOf(first);
}

/** Monday 0 ... Sunday 6. */
function weekday(iso: string): number {
  return (dateOf(iso).getUTCDay() + 6) % 7;
}

/** The 42 days (six weeks, Monday first) of the month that holds `iso`. */
export function monthGrid(iso: string): string[] {
  const first = `${iso.slice(0, 7)}-01`;
  const start = addDays(first, -weekday(first));
  return Array.from({ length: 42 }, (_, i) => addDays(start, i));
}

export function todayIso(): string {
  return bookToday();
}

export function DateCalendar({ value, min = null, max = null, anchor, onPick, onClose, today = todayIso() }: DateCalendarProps) {
  const { t, locale } = useI18n();
  const tag = locale === 'en' ? 'en-GB' : 'de-CH';
  const [active, setActive] = useState(() => value ?? today);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const anchorRef = useRef<Element | null>(null);
  anchorRef.current = anchor;
  useKeepInView(popRef, place !== null, anchorRef);
  const outside = (iso: string) => (min !== null && iso < min) || (max !== null && iso > max);

  // Below the field, held inside the viewport (8px from its edges); measured before the first paint.
  useLayoutEffect(() => {
    const measure = () => {
      if (anchor === null) return;
      const r = anchor.getBoundingClientRect();
      const width = popRef.current?.offsetWidth ?? 280;
      const vw = typeof window === 'undefined' ? 1024 : window.innerWidth;
      setPlace({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, vw - width - 8)) });
    };
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    return () => {
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
    };
  }, [anchor]);

  // The active day holds the focus, also after a month change; only once the calendar is placed (a hidden element
  // cannot take the focus, so the first, unplaced render would drop it).
  const placed = place !== null;
  useEffect(() => {
    if (!placed) return;
    popRef.current?.querySelector<HTMLButtonElement>(`button[data-day="${active}"]`)?.focus();
  }, [active, placed]);

  // A press outside the calendar and its field closes it.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (target === null || popRef.current?.contains(target) || anchor?.contains(target)) return;
      onClose();
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [anchor, onClose]);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const moves: Record<string, () => string> = {
      ArrowLeft: () => addDays(active, -1),
      ArrowRight: () => addDays(active, 1),
      ArrowUp: () => addDays(active, -7),
      ArrowDown: () => addDays(active, 7),
      PageUp: () => addMonths(active, e.shiftKey ? -12 : -1),
      PageDown: () => addMonths(active, e.shiftKey ? 12 : 1),
      Home: () => addDays(active, -weekday(active)),
      End: () => addDays(active, 6 - weekday(active)),
    };
    const move = moves[e.key];
    if (move !== undefined) {
      e.preventDefault();
      setActive(move());
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onClose();
    }
  };

  const month = new Intl.DateTimeFormat(tag, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(dateOf(active));
  const dayName = new Intl.DateTimeFormat(tag, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const weekdays = monthGrid(active)
    .slice(0, 7)
    .map((d) => new Intl.DateTimeFormat(tag, { weekday: 'short', timeZone: 'UTC' }).format(dateOf(d)).replace('.', '').slice(0, 2));
  const days = monthGrid(active);
  const shownMonth = active.slice(0, 7);

  return createPortal(
    <div
      ref={popRef}
      className="date-calendar"
      role="dialog"
      aria-modal="false"
      // A click on the month's name or a day that cannot be chosen keeps the focus in here.
      tabIndex={-1}
      aria-label={t('date.calendar.label')}
      style={place === null ? { visibility: 'hidden', top: 0, left: 0 } : { top: place.top, left: place.left }}
      onKeyDown={onKeyDown}
    >
      <div className="date-calendar__head">
        <button type="button" className="date-calendar__step" aria-label={t('date.calendar.prev')} onClick={() => setActive(addMonths(active, -1))}>
          ‹
        </button>
        <span className="date-calendar__month" aria-live="polite">
          {month}
        </span>
        <button type="button" className="date-calendar__step" aria-label={t('date.calendar.next')} onClick={() => setActive(addMonths(active, 1))}>
          ›
        </button>
      </div>
      <div className="date-calendar__grid" role="grid" aria-label={month}>
        <div className="date-calendar__row" role="row">
          {weekdays.map((w, i) => (
            <span key={i} className="date-calendar__weekday" role="columnheader">
              {w}
            </span>
          ))}
        </div>
        {[0, 1, 2, 3, 4, 5].map((week) => (
          <div key={week} className="date-calendar__row" role="row">
            {days.slice(week * 7, week * 7 + 7).map((d) => (
              <span key={d} role="gridcell" aria-selected={d === value ? true : undefined}>
                <button
                  type="button"
                  className="date-calendar__day t-num"
                  data-day={d}
                  data-other={d.slice(0, 7) !== shownMonth || undefined}
                  data-today={d === today || undefined}
                  aria-label={dayName.format(dateOf(d))}
                  aria-current={d === today ? 'date' : undefined}
                  tabIndex={d === active ? 0 : -1}
                  disabled={outside(d)}
                  onClick={() => onPick(d)}
                >
                  {Number(d.slice(8))}
                </button>
              </span>
            ))}
          </div>
        ))}
      </div>
      <div className="date-calendar__foot">
        <button type="button" className="btn btn--ghost btn--sm" disabled={outside(today)} onClick={() => onPick(today)}>
          {t('date.calendar.today')}
        </button>
      </div>
    </div>,
    document.body,
  );
}
