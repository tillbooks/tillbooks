/**
 * turnover-2, a chart of the Umsatz board as rows: a list with one figure per column (the shared table: it sorts,
 * filters and takes its widths), and ranked bars along a source, an account or a customer. A row opens its bookings
 * right below itself; where a list has several figures each is a button of its own and they open below the card.
 */
import { useMemo, type ReactNode } from 'react';

import { useI18n } from '../../i18n';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { ChevronDownGlyph, ChevronRightGlyph } from '../../components/icons';
import { inked, paint, toneOf } from '../../components/charts/insightPaint';
import { Tooltip } from '../../components/Tooltip';
import { amountIn, isTime, measureShort, sameValue, shareWords, valueWords, type BoardChart, type ChartCategory, type ChartData, type ChartSeries, type OpenValue } from './boardModel';

export interface RowsProps {
  chart: BoardChart;
  data: ChartData;
  width: number;
  open: OpenValue | null;
  onOpen: (value: OpenValue | null) => void;
  /** The bookings behind the open row. */
  detail: (width: number) => ReactNode;
  /** All names, not only the first `top`. */
  full: boolean;
  onFull?: () => void;
}

interface Row {
  at: number;
  category: ChartCategory;
}

const mainOf = (data: ChartData): ChartSeries | undefined => data.series.find((s) => s.role !== 'previous') ?? data.series[0];

export function ListTable({ chart, data, width, open, onOpen, detail, full, onFull, caption }: RowsProps & { caption: string }) {
  const { t, locale } = useI18n();
  const time = isTime(chart.groupBy);
  const series = data.series;
  const main = mainOf(data);
  const many = series.length > 1;
  const share = !many && main !== undefined && main.measure !== 'average' && width >= 520 && data.total !== null;
  const total = data.total ?? 0;

  const rows = useMemo<Row[]>(() => data.categories.map((category, at) => ({ at, category })), [data]);
  const heads = useMemo<HeaderColumn<Row>[]>(
    () => [
      { key: 'name', label: t(`umsatz.board.by.${chart.groupBy}`), kind: 'text', value: (r) => (time ? r.category.key : r.category.label[locale]), ...(time ? { bucket: (r: Row) => ({ key: r.category.key, label: r.category.label[locale], text: r.category.label[locale], order: r.at }) } : {}) },
      ...series.map((s, j) => ({ key: `v${j}`, label: `${many ? s.label[locale] : measureShort(s.measure, locale)}${data.unit === 'count' ? '' : ` ${data.currency}`}`, kind: data.unit === 'count' ? ('number' as const) : ('amount' as const), align: 'end' as const, value: (r: Row) => (s.values[r.at] === null || s.values[r.at] === undefined ? null : data.unit === 'count' ? (s.values[r.at] as number) : { minor: s.values[r.at] as number, currency: data.currency }) })),
      ...(share ? [{ key: 'share', label: t('umsatz.figures.share'), kind: 'number' as const, align: 'end' as const, value: (r: Row) => (total === 0 ? null : Math.round(((main?.values[r.at] ?? 0) / total) * 10_000) / 100) }] : []),
    ],
    [t, chart.groupBy, time, locale, series, many, data.unit, data.currency, share, total, main],
  );
  // Chosen by what a column shows, not by its place: a figure added to the chart takes no hidden one's seat.
  const chosenAs = (key: string): string => (key.startsWith('v') ? `of:${series[Number(key.slice(1))]?.key ?? key}` : key);
  const chosen = useColumnChoice({ id: `umsatz.list.${chart.id}`, name: caption, columns: heads.map((h) => ({ key: chosenAs(h.key), label: h.label })), rowNames: ['name'], listed: rows.length > 0 });
  const order = chosen.of(heads.map((h) => ({ key: chosenAs(h.key), at: h.key })));
  const pick = <T extends { key: string }>(entries: readonly T[]): T[] => order.flatMap((o) => entries.filter((e) => e.key === o.at));
  const { rows: sorted, view } = useHeaderFilter(rows, pick(heads), { id: `umsatz.list.${chart.id}`, clears: (key) => chosen.has(chosenAs(key)), defaultSort: time ? { key: 'name', dir: 'asc' } : { key: 'v0', dir: 'desc' } });

  const cap = time || full || chart.top === 0 ? sorted.length : chart.top;
  const valueOf = (s: ChartSeries, r: Row): OpenValue => ({ chartId: chart.id, key: r.category.key, series: s.key });
  const cell = (s: ChartSeries, r: Row): ReactNode => {
    const v = s.values[r.at];
    if (v === null || v === undefined) return <span className="umsatz-dim">–</span>;
    const words = data.unit === 'count' ? valueWords(v, data.unit) : amountIn(v, data.currency, data.currency);
    if (!many) return words;
    const mine = valueOf(s, r);
    const on = sameValue(open, mine);
    return (
      <button type="button" className={`umsatz-cell num${on ? ' is-open' : ''}`} aria-expanded={on} aria-label={`${r.category.label[locale]}, ${s.label[locale]}: ${valueWords(v, data.unit, data.currency)}`} onClick={() => onOpen(on ? null : mine)}>
        {words}
      </button>
    );
  };
  const columns: DataTableColumn<Row>[] = [
    { key: 'name', header: heads[0]!.label, render: (r) => <span title={r.category.label[locale]}>{r.category.label[locale]}</span>, rowHeader: true, fill: many ? '12ch' : '10ch', sortable: true },
    ...series.map((s, j) => ({ key: `v${j}`, header: heads[j + 1]!.label, render: (r: Row) => cell(s, r), numeric: true, sortable: true })),
    ...(share ? [{ key: 'share', header: t('umsatz.figures.share'), render: (r: Row) => <span className="umsatz-dim">{shareWords(main?.values[r.at] ?? 0, total)}</span>, numeric: true, sortable: true }] : []),
  ];
  const openRow = !many && open !== null && open.chartId === chart.id && main !== undefined && open.series === main.key ? (open.key ?? null) : null;

  return (
    <div className="umsatz-list">
      <DataTable
        columns={pick(columns)}
        rows={sorted.slice(0, cap)}
        headerFilter={view}
        rowKey={(r) => r.category.key}
        caption={caption}
        tableId={`umsatz.list.${chart.groupBy}${series.length > 1 ? `.${series.length}` : ''}`}
        {...(many || main === undefined
          ? {}
          : { expand: { render: () => detail(width), label: (r: Row) => r.category.label[locale], openKey: openRow, onOpenChange: (key: string | null) => onOpen(key === null ? null : { chartId: chart.id, key, series: main.key }) } })}
      />
      {sorted.length > cap && onFull !== undefined && (
        <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={onFull}>
          {t('umsatz.board.showAll', { count: sorted.length })}
        </button>
      )}
    </div>
  );
}

export function BarRows({ chart, data, width, open, onOpen, detail, full, onFull }: RowsProps) {
  const { t, locale } = useI18n();
  const main = mainOf(data);
  if (main === undefined) return null;
  const narrow = width < 640;
  const several = data.series.length > 1;
  const share = main.measure !== 'average' && (chart.also ?? []).length === 0 && data.total !== null;
  const most = Math.max(1, ...data.series.flatMap((s) => s.values.map((v) => Math.abs(v ?? 0))));
  const rest = data.categories.find((c) => c.key === 'rest');
  return (
    <div className={`insight-chart insight-chart--${chart.palette} umsatz-bars${narrow ? ' umsatz-bars--narrow' : ''}`}>
      {data.categories.map((c, i) => {
        const mine: OpenValue = { chartId: chart.id, key: c.key, series: main.key };
        const on = sameValue(open, mine);
        const Chevron = on ? ChevronDownGlyph : ChevronRightGlyph;
        const row = (
          <button type="button" className={`umsatz-bar${on ? ' is-open' : ''}`} aria-expanded={on} onClick={() => onOpen(on ? null : mine)}>
            <span className="umsatz-cut" title={c.label[locale]}>
              {c.label[locale]}
            </span>
            <span className={`umsatz-track${several ? ' umsatz-track--two' : ''}`} aria-hidden="true">
              {data.series.map((s) => (
                <b key={s.key} style={{ ...inked(paint(chart.palette, toneOf(s))), inlineSize: `${(Math.max(0, s.values[i] ?? 0) / most) * 100}%`, ...((s.values[i] ?? 0) <= 0 ? { minInlineSize: 0 } : {}) }} />
              ))}
            </span>
            <span className="num umsatz-end">{valueWords(main.values[i], data.unit, data.currency)}</span>
            {narrow ? null : <span className="num umsatz-dim umsatz-end">{share ? shareWords(main.values[i] ?? 0, data.total ?? 0) : ''}</span>}
            {narrow ? null : <Chevron size={16} />}
          </button>
        );
        return (
          <div key={c.key} className="umsatz-bar-group">
            {several ? (
              <Tooltip
                content={
                  <span className="umsatz-lines">
                    {data.series.map((s) => (
                      <span key={s.key} className="num">{`${s.role === 'in' && data.series.some((x) => x.role === 'previous') ? t('umsatz.figures.thisPeriod') : s.label[locale]} ${valueWords(s.values[i], data.unit, data.currency)}`}</span>
                    ))}
                  </span>
                }
              >
                {row}
              </Tooltip>
            ) : (
              row
            )}
            {on ? <div className="umsatz-in">{detail(width)}</div> : null}
          </div>
        );
      })}
      {rest !== undefined && !full && onFull !== undefined && (
        <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={onFull}>
          {t('umsatz.board.showAll', { count: data.categories.length - 1 + (rest.count ?? 0) })}
        </button>
      )}
    </div>
  );
}
