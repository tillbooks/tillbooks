/**
 * The Saldenbilanz of the shelf (A08 §11): every account by class with opening, Soll, Haben and balance. A class folds,
 * an account leads to its Kontoblatt for the same period.
 *
 * It opens in the chart's order and sorts and filters like every list (owner, 26.12.2026, in the place of D262). EVERY SUBTOTAL AND
 * THE TOTAL ARE THE ENGINE'S, for the whole statement: a filter hides rows and never changes them, and their words say
 * so. The files are the engine's too, and hold every account.
 *
 * A row drills to an ACCOUNT and never to one booking: `trial_balance` carries no entry ids, by design.
 */
import { useCallback, useMemo, type ReactNode } from 'react';

import { useT, formatDate } from '../../i18n';
import { DataTable, type DataTableGroup } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList/useTableList';
import { Tooltip } from '../../components/Tooltip';
import { PageExplain } from '../../components/PageExplain';
import { AlertGlyph } from './glyphs';
import { archiveHead } from './BalanceSheet';
import { Amount, CompareFigure, archiveOnly, figure, type FigureColumns, type Figures, isZero, signedFigure } from './parts';
import type { KmuGroup, TrialBalanceView } from './model';

export interface TrialBalanceProps {
  view: TrialBalanceView;
  locale: 'de' | 'en';
  phone: boolean;
  hideZero: boolean;
  info: ReactNode;
  flagged: ReadonlySet<string>;
  /** The address of that account's Kontoblatt for the same period. */
  ledgerHref: (accountId: string) => string;
}

interface Movement {
  openingMinor: number;
  debitMinor: number;
  creditMinor: number;
  closingMinor: number;
  compareClosingMinor?: number;
  deltaMinor?: number;
}

/** An account, or the computed result of earlier years (D331), which is no account and leads nowhere. */
interface Line extends Movement {
  key: string;
  /** The class it stands in. */
  group: string;
  accountId: string | null;
  number: string;
  name: string;
}

const figuresOf = (row: Movement): Figures => ({ main: row.closingMinor, compare: row.compareClosingMinor, delta: row.deltaMinor });
const nothing = (row: Movement): boolean => row.openingMinor === 0 && row.debitMinor === 0 && row.creditMinor === 0 && isZero(figuresOf(row));

export function TrialBalance({ view, locale, phone, hideZero, info, flagged, ledgerHref }: TrialBalanceProps) {
  const t = useT();
  const currency = view.baseCurrency;
  const compare = useMemo(
    () => (view.compareTo === undefined ? null : view.comparative !== undefined ? archiveHead(view.comparative, t) : { head: formatDate(view.compareTo.end), tip: null }),
    [view.compareTo, view.comparative, t],
  );
  const cols = useMemo<FigureColumns>(
    () => ({ currency, head: t('reports.column.balance'), compare, deltaColumn: true, comparative: view.comparative, phone }),
    [currency, compare, view.comparative, phone, t],
  );

  const rows = useMemo<Line[]>(() => {
    const all = view.groups.flatMap((group) => {
      const numbers = new Set(group.accounts);
      const lines = view.rows
        .filter((row) => numbers.has(row.account.number))
        .map((row): Line => ({ ...row, key: row.account.id, group: group.key, accountId: row.account.id, number: row.account.number, name: row.account.name }))
        .filter((row) => !(hideZero && nothing(row)));
      const prior = view.priorYears?.kmuClass === group.key ? view.priorYears : undefined;
      if (prior === undefined) return lines;
      const name = t(`reports.computed.carried.${prior.closingMinor === 0 ? 'zero' : prior.closingMinor > 0 ? 'loss' : 'profit'}`);
      return [...lines, { ...prior, key: `prior:${group.key}`, group: group.key, accountId: null, number: '', name }];
    });
    return all;
  }, [view, hideZero, t]);

  /** The figures of a line that is no row, under the columns that show them. */
  const under = useCallback(
    (row: Movement): Record<string, ReactNode> => ({
      ...(phone
        ? {}
        : {
            opening: <Amount text={figure(row.openingMinor, currency)} />,
            debit: <Amount text={figure(row.debitMinor, currency)} />,
            credit: <Amount text={figure(row.creditMinor, currency)} />,
          }),
      balance: <Balance row={figuresOf(row)} cols={cols} />,
      ...(phone || cols.compare === null
        ? {}
        : {
            compare: <CompareFigure value={row.compareClosingMinor} cols={cols} delta={row.deltaMinor} />,
            difference: row.deltaMinor === undefined ? '–' : <Amount text={signedFigure(row.deltaMinor, currency)} />,
          }),
    }),
    [phone, currency, cols],
  );

  const columns = useMemo<TableColumn<Line>[]>(() => {
    const amount = (key: string, header: string, of: (row: Line) => number | undefined, tip?: string | null): TableColumn<Line> => ({
      key,
      header,
      kind: 'amount',
      ...(tip === null || tip === undefined ? {} : { tip }),
      value: (row) => {
        const minor = of(row);
        return minor === undefined ? null : { minor, currency };
      },
      render: (row) => under(row)[key],
    });
    return [
      {
        key: 'account',
        header: t('reports.column.account'),
        kind: 'account',
        name: true,
        value: (row) => ({ number: row.number, name: row.name }),
        render: (row) =>
          row.accountId === null ? (
            <Tooltip content={t('reports.computed.carriedTip')}>
              <span tabIndex={0}>{row.name}</span>
            </Tooltip>
          ) : (
            <>
              {flagged.has(row.accountId) && <AlertGlyph className="rp-flag" size={16} aria-label={t('reports.mismatch.flag')} />}
              <span className="rp-account-no">{row.number}</span> {row.name}
            </>
          ),
      },
      ...(phone
        ? []
        : [
            amount('opening', t('reports.column.opening'), (r) => r.openingMinor),
            amount('debit', t('reports.column.debit'), (r) => r.debitMinor),
            amount('credit', t('reports.column.credit'), (r) => r.creditMinor),
          ]),
      amount('balance', t('reports.column.balance'), (r) => r.closingMinor, phone && compare !== null ? `${t('reports.column.balance')} / ${compare.tip ?? compare.head}` : null),
      ...(phone || compare === null ? [] : [amount('compare', compare.head, (r) => r.compareClosingMinor, compare.tip), amount('difference', t('reports.difference'), (r) => r.deltaMinor)]),
    ];
  }, [t, phone, compare, currency, under, flagged]);

  const group = useCallback(
    (shown: readonly Line[]): DataTableGroup<Line>[] =>
      view.groups.flatMap((one) => {
        const mine = shown.filter((row) => row.group === one.key);
        const all = rows.filter((row) => row.group === one.key).length;
        // A class whose every row is filtered out goes with them; one without an account in it stays, as its subtotal is part of the total.
        if (mine.length === 0 && (all > 0 || hideZero || shown.length < rows.length)) return [];
        return [{ key: one.key, header: <ClassName group={one} locale={locale} of={mine.length === all ? null : { shown: mine.length, total: all }} />, rows: mine, figures: under(one), ...(one.key === '?' ? { aside: <PageExplain of="outsideChart" help={{ label: t('reports.kmuClass.unclassifiedLabel'), title: t('reports.kmuClass.unclassifiedTitle') }} /> } : {}) }];
      }),
    [view.groups, rows, hideZero, locale, under, t],
  );

  const list = useTableList<Line>({
    // A phone has other columns: a choice made on the desktop would leave it without its figures.
    id: phone ? 'reports.trial.phone' : 'reports.trial',
    columns,
    rows,
    rowKey: (row) => row.key,
    loads: 'all',
    group,
    fixed: ({ rows: shown, narrowed }) => {
      const only = [archiveOnly(view.comparative?.unlisted, t), archiveOnly(view.comparative?.unassignedNetMinor, t)];
      return {
        // What the prior system alone holds is part of its total, so it stands with it, also under a filter.
        last: only.flatMap((one, at) =>
          one === null || cols.compare === null
            ? []
            : [{
                key: String(at),
                words: <Tooltip content={one.tip}><span className="rp-dim" tabIndex={0}>{one.words}</span></Tooltip>,
                figures: { [phone ? 'balance' : 'compare']: phone ? <small className="rp-under"><Amount text={figure(one.amountMinor, currency)} /></small> : <Amount text={figure(one.amountMinor, currency)} /> },
              }],
        ),
        foot: {
          words: (
            <>
              {narrowed ? t('reports.trialBalance.wholeTotal', { shown: shown.length, total: rows.length }) : t('reports.total')}
              {info}
            </>
          ),
          figures: under(view.totals),
        },
      };
    },
  });

  return (
    <DataTable
      list={list}
      caption={t('reports.heading.trialBalance', { from: formatDate(view.period.start), to: formatDate(view.period.end) })}
      collapsibleGroups
      rowHref={(row) => (row.accountId === null ? undefined : ledgerHref(row.accountId))}
    />
  );
}

/** The balance of a line; on a phone the comparison stands below it. */
function Balance({ row, cols }: { row: Figures; cols: FigureColumns }) {
  return (
    <>
      <Amount text={figure(row.main, cols.currency)} />
      {cols.phone && cols.compare !== null && (
        <small className="rp-under">
          <CompareFigure value={row.compare} cols={cols} delta={row.delta} />
        </small>
      )}
    </>
  );
}

function ClassName({ group, locale, of }: { group: KmuGroup; locale: 'de' | 'en'; of: { shown: number; total: number } | null }) {
  const t = useT();
  return (
    <>
      {locale === 'de' ? group.labels.de : group.labels.en}
      {of !== null && <span className="rp-dim"> {t('reports.trialBalance.classPart', of)}</span>}
    </>
  );
}
