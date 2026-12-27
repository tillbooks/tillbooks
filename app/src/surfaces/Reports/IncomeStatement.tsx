/**
 * The Erfolgsrechnung of the shelf (A08 §11, the owner's pick B): the result on top and at the foot, between them the
 * enacted positions in their order. A position opens to its accounts, an account to its bookings.
 *
 * FIGURES ARE SIGNED (R1, INV-4): every line is its contribution to the profit, so the visible column sums to the
 * result, and the exported file prints the same signs. The one colour is a negative result: an ordinary expense is
 * negative by convention and no alarm.
 *
 * THE WORD FOLLOWS THE SIGN AND THE PERIOD. A fiscal year ends in the enacted Jahresgewinn or Jahresverlust; a quarter
 * or a month has a Gewinn or a Verlust. At exactly zero neither happened and both words stand.
 */
import { Fragment, useState, type ReactNode } from 'react';

import { useT, formatDate } from '../../i18n';
import { Tooltip } from '../../components/Tooltip';
import { ChevronDownGlyph } from '../../components/icons';
import { AlertGlyph } from './glyphs';
import { Bookings, type AccountNames } from './Bookings';
import { archiveHead } from './BalanceSheet';
import { ArchiveOnlyRow, FigureCells, hasGaps, FigureHeads, StatementCols, figureCells, isZero, type FigureColumns, type Figures } from './parts';
import type { IncomeSection, IncomeStatementView } from './model';

/** The section the engine keeps for an account that no enacted position takes (`uebrige_positionen`). */
const CATCH_ALL = 'uebrige_positionen';

export interface IncomeStatementProps {
  view: IncomeStatementView;
  locale: 'de' | 'en';
  phone: boolean;
  closingTotal: boolean;
  hideZero: boolean;
  /** The period in words, the head of the report's own column. */
  periodHead: string;
  /** «Vorjahr» or «Vorperiode», the head of the comparison. */
  compareWord: string;
  /** Whether the period counts as a fiscal year (then the enacted Jahresgewinn stands). */
  wholeYear: boolean;
  info: ReactNode;
  names: AccountNames;
  flagged: ReadonlySet<string>;
  onLedger: (accountId: string) => void;
  onOpenEntry: (entryId: string) => void;
}

/** Beside the archive a section without a difference has no archive figure of its own: a dash, never the 0 of a missing line. */
const sectionFigures = (view: IncomeStatementView, section: IncomeSection): Figures => ({
  main: section.subtotalMinor,
  compare: view.comparative !== undefined && section.subtotalDeltaMinor === undefined ? undefined : section.compareSubtotalMinor,
  delta: section.subtotalDeltaMinor,
});

export function IncomeStatement({ view, locale, phone, closingTotal, hideZero, periodHead, compareWord, wholeYear, info, names, flagged, onLedger, onOpenEntry }: IncomeStatementProps) {
  const t = useT();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const cols: FigureColumns = {
    currency: view.baseCurrency,
    head: periodHead,
    compare:
      view.compareTo === undefined
        ? null
        : view.comparative !== undefined
          ? archiveHead(view.comparative, t)
          : { head: compareWord, tip: t('reports.period.range', { from: formatDate(view.compareTo.start), to: formatDate(view.compareTo.end) }) },
    deltaColumn: true,
    comparative: view.comparative,
    phone,
  };
  const loss = view.reingewinnMinor < 0;
  const word = view.reingewinnMinor === 0 ? 'zero' : loss ? 'loss' : 'profit';
  const resultWord = t(`reports.${wholeYear ? 'computed.year' : 'result'}.${word}`);
  const result: Figures = { main: view.reingewinnMinor, compare: hasGaps(view.comparative) ? undefined : (view.comparative?.reingewinnMinor ?? view.compareReingewinnMinor), delta: view.reingewinnDeltaMinor };

  const toggle = (key: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const resultRow = (className: string) => (
    <tr className={className}>
      <th scope="row" className="rp-nm" colSpan={2}>
        {resultWord}
      </th>
      <FigureCells row={result} cols={cols} loss={loss} />
      <td />
    </tr>
  );

  return (
    <div data-nosort>
      <table className="rp-st">
        <caption className="rp-sr">{t('reports.heading.incomeStatement', { from: formatDate(view.period.start), to: formatDate(view.period.end) })}</caption>
        <StatementCols cols={cols} />
        <thead>
          <tr>
            <th scope="col" colSpan={2}>
              {t('reports.column.position')}
              {info}
            </th>
            <FigureHeads cols={cols} />
            <td />
          </tr>
        </thead>
        <tbody>
          {resultRow('rp-big')}
          {view.sections
            // The engine's catch-all is no enacted position: it stands only when an account fell into it.
            .filter((section) => section.key !== CATCH_ALL || section.lines.length > 0)
            .filter((section) => !(hideZero && isZero(sectionFigures(view, section)) && section.lines.every((line) => isZero({ main: line.amountMinor, compare: line.compareAmountMinor }))))
            .map((section) => {
              const expanded = open.has(section.key);
              const heading = locale === 'de' ? section.labels.de : section.labels.en;
              const lines = section.lines.filter((line) => !(hideZero && isZero({ main: line.amountMinor, compare: line.compareAmountMinor })));
              return (
                <Fragment key={section.key}>
                  <tr className={`rp-sec rp-act${expanded ? ' rp-row--open' : ''}`} onClick={() => toggle(section.key)}>
                    <th scope="row" className="rp-nm" colSpan={2}>
                      <Tooltip content={section.cite} align="start">
                        <button type="button" aria-expanded={expanded}>
                          {heading}
                        </button>
                      </Tooltip>
                    </th>
                    <FigureCells row={sectionFigures(view, section)} cols={cols} />
                    <td className="rp-cv">
                      <ChevronDownGlyph size={16} />
                    </td>
                  </tr>
                  {expanded && lines.length === 0 && (
                    <tr className="rp-open">
                      <td />
                      <td className="rp-nm" colSpan={figureCells(cols) + 2}>
                        <span>{t('reports.noAccounts')}</span>
                      </td>
                    </tr>
                  )}
                  {expanded &&
                    lines.map((line) => {
                      const key = `${section.key}-${line.key}`;
                      const lineOpen = open.has(key);
                      const figures: Figures = { main: line.amountMinor, compare: line.compareAmountMinor, delta: line.deltaMinor };
                      return (
                        <Fragment key={key}>
                          <tr className={`rp-act${lineOpen ? ' rp-row--open' : ''}`} onClick={() => toggle(key)}>
                            <td className="rp-dim">{line.account.number}</td>
                            <td className="rp-nm">
                              <button type="button" aria-expanded={lineOpen}>
                                {flagged.has(line.account.id) && <AlertGlyph className="rp-flag" size={16} aria-label={t('reports.mismatch.flag')} />}
                                {line.account.name}
                              </button>
                            </td>
                            <FigureCells row={figures} cols={cols} />
                            <td className="rp-cv">
                              <ChevronDownGlyph size={16} />
                            </td>
                          </tr>
                          {lineOpen && (
                            <Bookings
                              accountId={line.account.id}
                              from={view.period.start}
                              to={view.period.end}
                              sign={-1}
                              result
                              cols={cols}
                              row={figures}
                              names={names}
                              onLedger={onLedger}
                              onOpenEntry={onOpenEntry}
                            />
                          )}
                        </Fragment>
                      );
                    })}
                </Fragment>
              );
            })}
          <ArchiveOnlyRow only={view.comparative?.unlisted} cols={cols} />
        </tbody>
        {closingTotal && <tfoot>{resultRow('rp-foot')}</tfoot>}
      </table>
    </div>
  );
}
