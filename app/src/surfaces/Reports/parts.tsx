/**
 * The small parts every statement of the Berichte page shares: a figure without its currency (the head says it once),
 * the figure columns of a statement, and the button that opens a card below itself (D313).
 */
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { useT, formatDate, formatMoney } from '../../i18n';
import { formatPrefsNow } from '../../i18n/formatPrefs';
import { FloatingCard } from '../../components/FloatingCard';
import { Tooltip } from '../../components/Tooltip';
import { ChevronDownGlyph } from '../../components/icons';
import type { ArchiveOnly, Comparative } from './model';

/** A figure in the Studio's money format, without the currency code: the page's head states the currency once. */
export function figure(minor: number, currency: string): string {
  return formatMoney(minor, currency).slice(currency.length + 1);
}

/** A difference carries its sign both ways, whatever the person's sign style is: the sign is the figure's meaning. */
export function signedFigure(minor: number, currency: string): string {
  return `${minor > 0 ? '+' : ''}${figure(minor, currency)}`;
}

/** Which minus is red (`reports.negative_figures`): only a loss, every minus sign, or none. */
export type NegativeFigures = 'loss' | 'sign' | 'ink';
export const NegativeFiguresContext = createContext<NegativeFigures>('loss');

/** An amount on the page. `loss` marks the result of a statement when it is one; the figure is the same in every colour. */
export function Amount({ text, loss = false }: { text: string; loss?: boolean }) {
  const red = useContext(NegativeFiguresContext);
  if (red === 'loss' && loss) return <span className="rp-red">{text}</span>;
  const minus = red === 'sign' ? /^[-\u2212]/.exec(text) : null;
  if (minus === null) return <>{text}</>;
  return (
    <>
      <span className="rp-red">{minus[0]}</span>
      {text.slice(1)}
    </>
  );
}

/** A booking's day inside a period: «05.11.», with the year when it is another one than `year`. */
export function shortDay(iso: string, year: string): string {
  if (formatPrefsNow().dateFormat !== 'ch' || iso.slice(0, 4) !== year) return formatDate(iso);
  return `${iso.slice(8, 10)}.${iso.slice(5, 7)}.`;
}

/** One row's figures: the report's own, the comparison's, and the engine's difference. */
export interface Figures {
  main: number;
  compare?: number | undefined;
  delta?: number | undefined;
}

/** The figure columns of a statement, shared by every row of it. */
export interface FigureColumns {
  currency: string;
  /** The head of the report's own column. */
  head: string;
  /** The comparison column, or null without one. */
  compare: { head: string; tip: string | null } | null;
  /** The difference stands in its own column; without one it is on hover and in the opened line. */
  deltaColumn: boolean;
  /** The archive's comparison: a missing figure is a dash with its reason, never a zero. */
  comparative?: Comparative | undefined;
  phone: boolean;
}

/** How many cells the figures take. */
export function figureCells(cols: FigureColumns): number {
  if (cols.phone || cols.compare === null) return 1;
  return cols.deltaColumn ? 3 : 2;
}

export function FigureHeads({ cols }: { cols: FigureColumns }) {
  const t = useT();
  if (cols.phone) {
    return (
      <th scope="col" className="rp-n">
        {cols.head}
        {cols.compare !== null && (
          <>
            <br />
            {cols.compare.head}
          </>
        )}
      </th>
    );
  }
  return (
    <>
      <th scope="col" className="rp-n">{cols.head}</th>
      {cols.compare !== null && (
        <th scope="col" className="rp-n">
          {cols.compare.tip === null ? (
            cols.compare.head
          ) : (
            <Tooltip content={cols.compare.tip}>
              <span tabIndex={0}>{cols.compare.head}</span>
            </Tooltip>
          )}
        </th>
      )}
      {cols.compare !== null && cols.deltaColumn && <th scope="col" className="rp-n">{t('reports.difference')}</th>}
    </>
  );
}

/** The comparison's figure: the amount, or a dash that says why the archive has none. */
export function CompareFigure({ value, cols, delta }: { value: number | undefined; cols: FigureColumns; delta: number | undefined }) {
  const t = useT();
  if (value === undefined) {
    const why = cols.comparative?.status === 'partial' ? t('reports.comparative.partialPeriod') : hasGaps(cols.comparative) ? t('reports.comparative.unassignedTip') : t('reports.comparative.noData');
    return (
      <Tooltip content={why}>
        <span aria-label={why} role="img">
          {'–'}
        </span>
      </Tooltip>
    );
  }
  const text = <Amount text={figure(value, cols.currency)} />;
  // A phone has no column for the difference: it is on the comparison (hover, long press) and in the opened line.
  if ((cols.deltaColumn && !cols.phone) || delta === undefined) return text;
  return (
    <Tooltip content={`${t('reports.difference')} ${signedFigure(delta, cols.currency)}`}>
      <span>{text}</span>
    </Tooltip>
  );
}

export function FigureCells({ row, cols, loss = false }: { row: Figures; cols: FigureColumns; loss?: boolean }) {
  const own = <Amount text={figure(row.main, cols.currency)} loss={loss} />;
  if (cols.phone) {
    return (
      <td className="rp-n t-money">
        {own}
        {cols.compare !== null && (
          <small>
            <CompareFigure value={row.compare} cols={cols} delta={row.delta} />
          </small>
        )}
      </td>
    );
  }
  return (
    <>
      <td className="rp-n t-money">{own}</td>
      {cols.compare !== null && (
        <td className="rp-n rp-dim t-money">
          <CompareFigure value={row.compare} cols={cols} delta={row.delta} />
        </td>
      )}
      {cols.compare !== null && cols.deltaColumn && (
        <td className="rp-n rp-dim t-money">{row.delta === undefined ? '–' : <Amount text={signedFigure(row.delta, cols.currency)} />}</td>
      )}
    </>
  );
}

/** The archive holds lines nobody mapped, so a total of it is not known. */
export function hasGaps(comparative: Comparative | undefined): boolean {
  return (comparative?.unassignedLines ?? 0) > 0;
}

/** What the prior system holds on accounts that have no line in this report, in words and figure; null when there is nothing. */
export function archiveOnly(only: ArchiveOnly | number | undefined, t: (key: string, params?: Record<string, string | number>) => string): { amountMinor: number; words: string; tip: string } | null {
  if (only === undefined || only === 0 || (typeof only !== 'number' && only.accounts.length === 0)) return null;
  // A bare number is what the archive holds on accounts nobody mapped.
  return typeof only === 'number'
    ? { amountMinor: only, words: t('reports.comparative.unassigned'), tip: t('reports.comparative.unassignedTip') }
    : { amountMinor: only.amountMinor, words: t('reports.comparative.only'), tip: t('reports.comparative.onlyTip', { accounts: only.accounts.join(', ') }) };
}

/** That line in a statement: part of the archive's totals, so it is shown. */
export function ArchiveOnlyRow({ only, cols, before = 0 }: { only: ArchiveOnly | number | undefined; cols: FigureColumns; before?: number }) {
  const t = useT();
  const said = cols.compare === null ? null : archiveOnly(only, t);
  if (said === null) return null;
  const { amountMinor, words, tip } = said;
  const text = <Amount text={figure(amountMinor, cols.currency)} />;
  return (
    <tr>
      <td />
      <td className="rp-nm">
        <Tooltip content={tip}>
          <span className="rp-dim" tabIndex={0}>{words}</span>
        </Tooltip>
      </td>
      {before > 0 && <td colSpan={before} />}
      {cols.phone ? (
        <td className="rp-n t-money">
          <small>{text}</small>
        </td>
      ) : (
        <>
          <td />
          <td className="rp-n rp-dim t-money">{text}</td>
          {cols.deltaColumn && <td />}
        </>
      )}
      <td />
    </tr>
  );
}

/** The widths of a statement's columns: number, name, figures, chevron. */
export function StatementCols({ cols, number }: { cols: FigureColumns; number?: number }) {
  return (
    <colgroup>
      <col style={{ width: number ?? (cols.phone ? 64 : 72) }} />
      <col />
      {cols.phone ? (
        <col style={{ width: 120 }} />
      ) : (
        <>
          <col style={{ width: 124 }} />
          {cols.compare !== null && <col style={{ width: 116 }} />}
          {cols.compare !== null && cols.deltaColumn && <col style={{ width: 116 }} />}
        </>
      )}
      <col style={{ width: 36 }} />
    </colgroup>
  );
}

/** Whether every figure of a row is 0.00 (`reports.zero_lines = hide` leaves such a row out). */
export function isZero(row: Figures): boolean {
  return row.main === 0 && (row.compare ?? 0) === 0;
}

export interface CardButtonProps {
  /** The visible words. */
  label: ReactNode;
  /** The accessible name where the words alone do not say what the button sets. */
  name: string;
  glyph?: ReactNode;
  tip?: string | null;
  /** The card's class (its width). */
  className?: string;
  buttonClassName?: string;
  /** Hide the arrow (a button that is not a chooser). */
  arrow?: boolean;
  align?: 'start' | 'end';
  children: (close: () => void) => ReactNode;
}

/**
 * A button that opens a card below itself (D313): the card belongs to its trigger, a press outside, Escape or a scroll
 * of the page closes it, and focus moves into the card and back to the button.
 */
export function CardButton({ label, name, glyph, tip, className, buttonClassName, arrow = true, align = 'start', children }: CardButtonProps) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement | null>(null);
  const card = useRef<HTMLDivElement | null>(null);
  const id = useId();
  const close = useCallback(() => setOpen(false), []);
  const closeAndReturn = useCallback(() => {
    setOpen(false);
    button.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const onPress = (event: MouseEvent) => {
      const target = event.target as Element;
      // Its own button closes the card with the click that follows.
      if (button.current?.contains(target)) return;
      // A calendar opened from a field of this card lies in the overlay layer beside it, not outside it.
      if (target.closest?.('[role=dialog], [role=listbox], [role=grid]') != null) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeAndReturn();
    };
    document.addEventListener('mousedown', onPress);
    document.addEventListener('keydown', onKey);
    const frame = window.requestAnimationFrame(() => {
      const first =
        card.current?.querySelector<HTMLElement>('[data-autofocus], [aria-current="true"], [aria-pressed="true"]') ??
        card.current?.querySelector<HTMLElement>('input:not([disabled]), button:not([disabled])');
      first?.focus({ preventScroll: true });
    });
    return () => {
      document.removeEventListener('mousedown', onPress);
      document.removeEventListener('keydown', onKey);
      window.cancelAnimationFrame(frame);
    };
  }, [open, closeAndReturn]);

  const trigger = (
    <button
      ref={button}
      type="button"
      className={buttonClassName ?? 'btn btn--secondary btn--sm rp-pick'}
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-controls={open ? id : undefined}
      aria-label={name}
      onClick={() => setOpen((v) => !v)}
    >
      {glyph}
      <span className="rp-pick-words">{label}</span>
      {arrow && <ChevronDownGlyph size={16} />}
    </button>
  );
  return (
    <>
      {tip === undefined || tip === null || tip === '' ? trigger : <Tooltip content={tip} suppressed={open}>{trigger}</Tooltip>}
      <FloatingCard open={open} anchorRef={button} cardRef={card} align={align} dialog id={id} aria-label={name} onDismiss={close} className={`rp-card-pop ${className ?? ''}`}>
        {children(closeAndReturn)}
      </FloatingCard>
    </>
  );
}
