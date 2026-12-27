/**
 * The Bilanz of the shelf (A08 §11, the owner's pick B): Aktiven, then Passiven, each with its total on top and at the
 * foot; a group is a heading with its sum, an account line opens in place to the bookings that make up its figure.
 * Where the window is wide enough for both halves with a comparison each, they stand side by side.
 *
 * THE ORDER IS THE LAW'S (D262): the table is marked `data-nosort`, no head sorts and no column can be moved.
 *
 * THE TWO COMPUTED EQUITY LINES are no accounts and say so on hover. Jahresgewinn opens the Erfolgsrechnung of the same
 * fiscal year, which is where its figure comes from; the carried-forward line has nothing behind it to open.
 *
 * Every figure, sum and difference is the engine's (INV-9): nothing is added or subtracted here.
 */
import { Fragment, useState } from 'react';

import { useT, formatDate } from '../../i18n';
import { Tooltip } from '../../components/Tooltip';
import { ChevronDownGlyph, ChevronRightGlyph } from '../../components/icons';
import { AlertGlyph } from './glyphs';
import { Bookings, type AccountNames } from './Bookings';
import { ArchiveOnlyRow, FigureCells, hasGaps, FigureHeads, StatementCols, figureCells, isZero, type FigureColumns, type Figures } from './parts';
import type { BalanceSheetLine, BalanceSheetSection, BalanceSheetView, Comparative } from './model';
import type { ReactNode } from 'react';

export interface BalanceSheetProps {
  view: BalanceSheetView;
  locale: 'de' | 'en';
  phone: boolean;
  wide: boolean;
  /** Beside each other the halves have room for the difference too. */
  roomy: boolean;
  /** `reports.closing_total`: whether the total, which stands at the top, is repeated under the statement. */
  closingTotal: boolean;
  /** `reports.zero_lines`: leave out what stands at 0.00. */
  hideZero: boolean;
  /** The first day of the fiscal year the date falls in. */
  yearStart: string;
  info: ReactNode;
  names: AccountNames;
  /** The accounts a failed check names. */
  flagged: ReadonlySet<string>;
  onLedger: (accountId: string) => void;
  onIncome: () => void;
  onOpenEntry: (entryId: string) => void;
}

/** Beside the archive a section without a difference has no archive figure of its own: a dash, never the 0 of a missing line. */
const sectionFigures = (view: BalanceSheetView, section: BalanceSheetSection): Figures => ({
  main: section.subtotalMinor,
  compare: view.comparative !== undefined && section.subtotalDeltaMinor === undefined ? undefined : section.compareSubtotalMinor,
  delta: section.subtotalDeltaMinor,
});
const lineFigures = (line: BalanceSheetLine): Figures => ({ main: line.balanceMinor, compare: line.compareBalanceMinor, delta: line.deltaMinor });

export function BalanceSheet({ view, locale, phone, wide, roomy, closingTotal, hideZero, yearStart, info, names, flagged, onLedger, onIncome, onOpenEntry }: BalanceSheetProps) {
  const t = useT();
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const label = (labels: { de: string; en: string }): string => (locale === 'de' ? labels.de : labels.en);
  const beside = wide && !phone;

  const cols: FigureColumns = {
    currency: view.baseCurrency,
    head: formatDate(view.asOf),
    compare: view.compareTo === undefined ? null : compareHead(view, t),
    deltaColumn: !beside || roomy,
    comparative: view.comparative,
    phone,
  };
  const cells = figureCells(cols);

  const toggle = (key: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  /** The enacted pair by its sign; at exactly zero the whole wording stands. */
  const computedName = (line: BalanceSheetLine): string => {
    const word = line.balanceMinor === 0 ? 'zero' : line.balanceMinor < 0 ? 'loss' : 'profit';
    if (line.key === 'jahresergebnis') return t(`reports.computed.year.${word}`);
    if (line.key === 'ergebnisvortrag') return t(`reports.computed.carried.${word}`);
    return label(line.labels ?? { de: line.key, en: line.key });
  };

  const renderLine = (section: BalanceSheetSection, line: BalanceSheetLine) => {
    const account = line.account;
    const own = lineFigures(line);
    // The computed result is made of every income and expense account: with unmapped ones it is not known.
    const figures: Figures = account === null && hasGaps(view.comparative) ? { main: own.main } : own;
    if (account === null) {
      const leads = line.key === 'jahresergebnis';
      // Nothing carried forward outside an account is nothing to read: the line stands only with a figure.
      if (!leads && isZero(figures)) return null;
      const name = computedName(line);
      return (
        <tr key={line.key} className={leads ? 'rp-act' : undefined} onClick={leads ? onIncome : undefined}>
          <td />
          <td className="rp-nm">
            <Tooltip content={t(leads ? 'reports.computed.yearTip' : 'reports.computed.carriedTip')}>
              {leads ? <button type="button">{name}</button> : <span tabIndex={0}>{name}</span>}
            </Tooltip>
          </td>
          <FigureCells row={figures} cols={cols} />
          <td className="rp-cv">{leads && <ChevronRightGlyph size={16} />}</td>
        </tr>
      );
    }
    const key = `${section.key}-${line.key}`;
    const expanded = open.has(key);
    return (
      <Fragment key={key}>
        <tr className={`rp-act${expanded ? ' rp-row--open' : ''}`} onClick={() => toggle(key)}>
          <td className="rp-dim">{account.number}</td>
          <td className="rp-nm">
            <button type="button" aria-expanded={expanded}>
              {flagged.has(account.id) && <AlertGlyph className="rp-flag" size={16} aria-label={t('reports.mismatch.flag')} />}
              {account.name}
            </button>
          </td>
          <FigureCells row={figures} cols={cols} />
          <td className="rp-cv">
            <ChevronDownGlyph size={16} />
          </td>
        </tr>
        {expanded && (
          <Bookings
            accountId={account.id}
            from={yearStart}
            to={view.asOf}
            sign={section.side === 'aktiven' ? 1 : -1}
            result={false}
            cols={cols}
            row={figures}
            names={names}
            onLedger={onLedger}
            onOpenEntry={onOpenEntry}
          />
        )}
      </Fragment>
    );
  };

  const renderSide = (side: 'aktiven' | 'passiven', first: boolean) => {
    const total: Figures =
      side === 'aktiven'
        ? { main: view.aktivenMinor, compare: hasGaps(view.comparative) ? undefined : (view.comparative?.aktivenMinor ?? view.compareAktivenMinor), delta: view.aktivenDeltaMinor }
        : { main: view.passivenMinor, compare: hasGaps(view.comparative) ? undefined : (view.comparative?.passivenMinor ?? view.comparePassivenMinor), delta: view.passivenDeltaMinor };
    const name = t(side === 'aktiven' ? 'reports.aktiven' : 'reports.passiven');
    return (
      <div className="rp-side">
        <table className="rp-st">
          <caption className="rp-sr">{`${name}, ${t('reports.heading.balanceSheet', { date: formatDate(view.asOf) })}`}</caption>
          <StatementCols cols={cols} />
          <thead>
            <tr>
              <th scope="col" colSpan={2}>
                {t('reports.column.account')}
                {first && info}
              </th>
              <FigureHeads cols={cols} />
              <td />
            </tr>
          </thead>
          <tbody>
            <tr className="rp-big">
              <th scope="row" className="rp-nm" colSpan={2}>
                {name}
              </th>
              <FigureCells row={total} cols={cols} />
              <td />
            </tr>
            {view.sections
              .filter((section) => section.side === side && !(hideZero && isZero(sectionFigures(view, section)) && section.lines.every((line) => isZero(lineFigures(line)))))
              .map((section) => (
                <Fragment key={section.key}>
                  <tr className="rp-sec">
                    <th scope="row" className="rp-nm" colSpan={2}>
                      <Tooltip content={section.cite} align="start">
                        <span tabIndex={0}>{label(section.labels)}</span>
                      </Tooltip>
                    </th>
                    <FigureCells row={sectionFigures(view, section)} cols={cols} />
                    <td />
                  </tr>
                  {section.lines.filter((line) => !(hideZero && isZero(lineFigures(line)))).map((line) => renderLine(section, line))}
                </Fragment>
              ))}
            <ArchiveOnlyRow only={side === 'aktiven' ? view.comparative?.unlistedAktiven : view.comparative?.unlistedPassiven} cols={cols} />
          </tbody>
          {closingTotal && !beside && (
            <tfoot>
              <tr className="rp-foot">
                <th scope="row" className="rp-nm" colSpan={2}>
                  {t(side === 'aktiven' ? 'reports.totalAktiven' : 'reports.totalPassiven')}
                </th>
                <FigureCells row={total} cols={cols} />
                <td />
              </tr>
            </tfoot>
          )}
        </table>
        {/* Side by side, both totals sit on one line at the foot of the card, however long each half is. */}
        {closingTotal && beside && (
          <>
            <div className="rp-grow" />
            <table className="rp-st" aria-hidden="true">
              <StatementCols cols={cols} />
              <tbody>
                <tr className="rp-foot">
                  <td className="rp-nm" colSpan={2}>
                    {t(side === 'aktiven' ? 'reports.totalAktiven' : 'reports.totalPassiven')}
                  </td>
                  <FigureCells row={total} cols={cols} />
                  <td />
                </tr>
              </tbody>
            </table>
          </>
        )}
      </div>
    );
  };

  return (
    <div className={`rp-sides${beside ? ' rp-sides--two' : ''}`} data-nosort data-cells={cells}>
      {renderSide('aktiven', true)}
      {renderSide('passiven', false)}
    </div>
  );
}

function compareHead(view: BalanceSheetView, t: (key: string, params?: Record<string, string | number>) => string): { head: string; tip: string | null } {
  if (view.comparative !== undefined) return archiveHead(view.comparative, t);
  return { head: formatDate(view.compareTo ?? ''), tip: null };
}

/** The archive's column names the system and the range it covers (G13, spec §6 safeguard 5). */
export function archiveHead(
  comparative: Comparative,
  t: (key: string, params?: Record<string, string | number>) => string,
): { head: string; tip: string } {
  const day = (value: string | null) => (value === null ? '?' : formatDate(value));
  return {
    head: t('reports.compare.archiveShort'),
    tip: [
      t('reports.comparative.prior', { system: comparative.system ?? '?', from: day(comparative.coveredFrom), to: day(comparative.coveredTo) }),
      ...(!hasGaps(comparative) ? [] : [t('reports.comparative.unassignedTip')]),
    ].join('. '),
  };
}
