/**
 * turnover-2, the bookings behind a value of a chart: `turnover_entries` for exactly that value, opened below what was
 * clicked. The rows add up to it to the Rappen (the engine reads both from one function), and each row leads on to its
 * invoice, or to its booking in the journal. The list sorts, filters and takes its widths. Its head says the value once;
 * under a filter it says how many of the bookings are left and what they sum up to, so a part never passes for the whole.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import { useI18n, formatDate } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { documentHref, entryHref } from '../../lib/addresses';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { HeadTools, useHeaderFilter, type HeaderColumn, type HeaderFilterView } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { IconButton } from '../../components/IconButton';
import { useBackHere } from '../../components/SurfaceHeader';
import { sourceLabel } from './figureWords';
import { amountIn, isTime, refOf, valueWords, type BoardChart, type OpenValue, type TurnoverMeasure, type Window } from './boardModel';
import { useBookCurrency } from './bookCurrency';

/** How many bookings one read carries (the verb's most), and how many show before «Alle zeigen». */
const PAGE = 200;
const FIRST = 8;

/** One row of `turnover_entries`. */
export interface TurnoverEntry {
  entryId: string;
  /** Which part of the entry, where a payout was booked with its events in one entry. */
  part?: number | null;
  number: string | null;
  date: string;
  text: string | null;
  amountMinor: number;
  source: string;
  sourceKind: 'settlement' | 'invoices' | 'other';
  system: string | null;
  processor: string | null;
  eventKind: string | null;
  customer: { key: string; name: string | null; email: string | null; masked: boolean } | null;
  document: { id: string; type: string; number: string | null } | null;
  reversesEntryId: string | null;
  accounts?: { number: string; name: string }[];
}

interface Answer {
  rows: TurnoverEntry[];
  count: number;
  totalMinor: number;
  value: number | null;
  measure: TurnoverMeasure;
}

/** Where a booking leads: the document it posted, else the entry in the journal. */
export const hrefOf = (row: TurnoverEntry): string =>
  row.document !== null ? documentHref(row.document.id) : entryHref(row.entryId);

/** A payout's entry can stand in the list once per event it books. */
export const rowKeyOf = (row: TurnoverEntry): string => (row.part == null ? row.entryId : `${row.entryId}#${row.part}`);

/** An invoice's own booking text only repeats its number («Rechnung R-2026-0057»): the Beleg already says it. */
const textOf = (r: TurnoverEntry): string => (r.document?.type === 'invoice' && r.document.number !== null && r.text?.split(' ').slice(1).join(' ') === r.document.number ? '' : (r.text ?? ''));

/** What a set filter offers (clear it, bring it back, what it cannot read), where the list says its sum: the table keeps its columns. */
export function FilterTools<R>({ view }: { view: HeaderFilterView<R> }) {
  return view.activeCount > 0 || view.undoClear !== null ? <HeadTools view={view} /> : null;
}

export function BookingsHead({ name, children, onClose }: { name: string; children?: ReactNode; onClose: () => void }) {
  const { t } = useI18n();
  return (
    <div className="umsatz-det-head">
      <b className="umsatz-cut">{name}</b>
      {children}
      <span className="umsatz-det-close">
        <IconButton icon="close" small name={t('umsatz.board.close')} context={name} onClick={onClose} />
      </span>
    </div>
  );
}

export function Bookings({ workspaceId, chart, open, window, tick, name, width, inline = false, onClose }: {
  workspaceId: string;
  chart: BoardChart;
  open: OpenValue;
  window: Window;
  /** Bumped after something was booked: the list is read again. */
  tick: number;
  /** What the bookings add up to, in words. */
  name: string;
  /** The room the list has. */
  width: number;
  /** Under its own row, which says name and value already. */
  inline?: boolean;
  onClose: () => void;
}) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  const back = useBackHere(t('umsatz.title'));
  const client = useClient();
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [again, setAgain] = useState(0);
  const [all, setAll] = useState(false);
  const seq = useRef(0);
  const query = JSON.stringify({ ...refOf(chart), from: window.from, to: window.to, ...(open.key === undefined ? {} : { key: open.key }), ...(open.series === undefined ? {} : { series: open.series }) });

  const read = async (before: Answer | null) => {
    const mine = (seq.current += 1);
    const { body } = await client.call('turnover_entries', { workspaceId, ...(JSON.parse(query) as Record<string, unknown>), limit: PAGE, offset: before?.rows.length ?? 0 });
    // An answer overtaken by a newer read, or one for a closed value, is dropped.
    if (mine !== seq.current) return;
    if (isErr(body)) {
      setError(body);
      return;
    }
    const next = body as unknown as Answer;
    setError(null);
    setAnswer({ ...next, rows: [...(before?.rows ?? []), ...next.rows] });
  };

  useEffect(() => {
    setAnswer(null);
    setError(null);
    setAll(false);
    void read(null);
    return () => {
      seq.current += 1;
    };
    // `read` closes over exactly these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, query, tick, again]);

  const measure = answer?.measure ?? chart.measure;
  const payouts = measure === 'payouts';
  const narrow = width < 620;
  const wide = width > 1000;
  // Under a row of its own every booking names the same source, account or customer.
  const own = open.key === undefined || open.key === 'rest' || isTime(chart.groupBy) ? null : chart.groupBy;

  // A settlement's bookings carry no text: a column where every row is empty says nothing.
  const texts = answer === null || answer.rows.some((r) => textOf(r) !== '' || (r.sourceKind !== 'settlement' && r.document === null));

  const columns = useMemo(() => {
    const source = (r: TurnoverEntry) => sourceLabel(t, { kind: r.sourceKind, system: r.system, processor: r.processor });
    const document = (r: TurnoverEntry) => r.document?.number ?? r.number ?? t('umsatz.entries.booking');
    const who = (r: TurnoverEntry) => (r.customer === null ? t('umsatz.board.nobody') : r.customer.masked ? t('umsatz.masked') : (r.customer.name ?? r.customer.email ?? ''));
    const accounts = (r: TurnoverEntry) => (r.accounts ?? []).map((a) => a.number).join(', ');
    // A booking with neither invoice nor sale behind it (a payment's exchange difference, a small one written off): its text
    // does not say why it counts as turnover, its account does.
    const about = (r: TurnoverEntry) => (r.sourceKind !== 'settlement' && r.document === null && own !== 'account' && !payouts ? (r.accounts ?? []).map((a) => a.name).join(', ') : '');
    const cut = (words: string, title = words) => <span title={title}>{words}</span>;
    const list: (DataTableColumn<TurnoverEntry> & { head: Omit<HeaderColumn<TurnoverEntry>, 'key' | 'label'> })[] = [
      { key: 'date', header: t('umsatz.entries.date'), render: (r) => formatDate(r.date), rowHeader: false, head: { kind: 'date', value: (r) => r.date } },
    ];
    if (narrow)
      list.push({
        key: 'text',
        header: t('umsatz.entries.text'),
        render: (r) => (
          <span className="umsatz-two">
            {/* A sale or an invoice has no text of its own: who bought leads, its number or source stands below. */}
            <span className="umsatz-cut">{textOf(r) !== '' ? textOf(r) : r.customer !== null && !payouts ? who(r) : document(r)}</span>
            <small className="umsatz-cut">{payouts ? source(r) : about(r) !== '' ? about(r) : textOf(r) !== '' ? who(r) : r.sourceKind === 'settlement' ? source(r) : document(r)}</small>
          </span>
        ),
        rowHeader: true,
        fill: '10ch',
        head: { kind: 'text', value: (r) => [textOf(r), who(r), document(r), about(r)] },
      });
    else {
      list.push(
        { key: 'document', header: t('umsatz.entries.document'), render: document, rowHeader: true, head: { kind: 'text', value: document } },
        ...(texts ? [{ key: 'text', header: t('umsatz.entries.text'), render: (r: TurnoverEntry) => (about(r) === '' ? cut(textOf(r)) : <span title={`${textOf(r)} ${about(r)}`.trim()}>{textOf(r)} <span className="umsatz-dim">{about(r)}</span></span>), fill: '14ch', head: { kind: 'text' as const, value: (r: TurnoverEntry) => [textOf(r), about(r)] } }] : []),
      );
      if (!payouts && own !== 'customer') list.push({ key: 'who', header: t('umsatz.figures.customer'), render: (r) => <span className="umsatz-cut umsatz-who" style={{ maxInlineSize: wide ? Math.round(width * 0.36) : '26ch' }} title={who(r)}>{who(r)}</span>, head: { kind: 'category', value: who }, ...(texts ? {} : { fill: '14ch' }) });
      if (wide && own !== 'source') list.push({ key: 'source', header: t('umsatz.figures.sourceName'), render: source, head: { kind: 'category', value: source } });
      if (wide && !payouts && own !== 'account')
        list.push({ key: 'account', header: t('umsatz.board.by.account'), render: (r) => cut(accounts(r), (r.accounts ?? []).map((a) => `${a.number} ${a.name}`).join(', ')), head: { kind: 'category', value: accounts } });
    }
    list.push({
      key: 'amount',
      header: `${t(payouts ? 'umsatz.entries.amount' : measure === 'output_vat' || measure === 'fee_input_vat' ? 'umsatz.col.vat' : 'umsatz.board.net')} ${cur}`,
      render: (r) => amountIn(r.amountMinor),
      numeric: true,
      head: { kind: 'amount', align: 'end', value: (r) => ({ minor: r.amountMinor, currency: cur }) },
    });
    return list;
  }, [t, narrow, wide, width, payouts, own, measure, texts]);

  const heads = useMemo<HeaderColumn<TurnoverEntry>[]>(() => columns.map((c) => ({ key: c.key, label: c.header, ...c.head })), [columns]);
  const chosen = useColumnChoice({ id: 'umsatz.bookings', name: t('umsatz.entries.of', { name }), columns: heads, rowNames: ['document'], off: narrow });
  const { rows, view } = useHeaderFilter(answer?.rows ?? [], chosen.of(heads), { id: 'umsatz.bookings', clears: chosen.has, remember: false, defaultSort: { key: 'date', dir: 'desc' } });

  // Every value opens on its whole list: a filter set on the one before is not this one's.
  const fresh = useRef(query);
  useEffect(() => {
    if (fresh.current === query) return;
    fresh.current = query;
    view.replaceState({ filters: {}, sort: null });
  });

  // «Alle zeigen», a filter or another order is about every booking, so the rest is read first.
  const whole = answer !== null && answer.rows.length >= answer.count;
  const needsAll = answer !== null && !whole && (all || view.activeCount > 0 || view.state.sort !== null);
  useEffect(() => {
    if (needsAll && error === null) void read(answer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsAll, answer, error]);

  const filtered = view.activeCount > 0;
  const shown = all ? rows : rows.slice(0, FIRST);
  // Under a filter the count stands once every booking has been read.
  const more = rows.length > shown.length && (!filtered || whole);
  const valueOf = (a: Answer): string =>
    a.value === null ? '–' : measure === 'average' ? `${amountIn(a.value)} = ${amountIn(a.totalMinor)} ÷ ${a.count}` : measure === 'sales' ? valueWords(a.value, 'count') : amountIn(a.value);
  // What the head says: the value once, and how many bookings where «Alle zeigen» does not say it. A filter's part is
  // summed only when every booking has been read.
  const said =
    answer === null || (filtered && !whole)
      ? null
      : filtered
        ? { value: amountIn(rows.reduce((s, r) => s + r.amountMinor, 0)), count: t('umsatz.board.partOf', { count: rows.length, of: answer.count }) }
        : { value: valueOf(answer), count: more || measure === 'sales' || measure === 'average' || answer.count < 2 ? null : t('umsatz.board.bookingsCount', { count: answer.count }) };

  const words = (
    <>
      {inline && measure !== 'average' && !filtered ? null : <span className="num">{said?.value}</span>}
      {said === null || said.count === null || (inline && !filtered) ? null : <span className="umsatz-dim num">{said.count}</span>}
      <FilterTools view={view} />
    </>
  );

  return (
    <div className="umsatz-entries">
      {/* Under its own row the name and the value stand already, until a filter leaves only a part of it. */}
      {inline && measure !== 'average' ? (
        ((filtered && rows.length < (answer?.count ?? 0)) || view.bad.length > 0 || view.undoClear !== null) && <div className="umsatz-det-head umsatz-det-head--in">{words}</div>
      ) : (
        <BookingsHead name={name} onClose={onClose}>
          {words}
        </BookingsHead>
      )}
      <DataTable
        columns={chosen.of(columns).map(({ head: _h, ...c }) => ({ ...c, sortable: true }))}
        rows={shown}
        headerFilter={view}
        rowKey={rowKeyOf}
        rowHref={hrefOf}
        rowState={back}
        caption={t('umsatz.entries.of', { name })}
        loading={answer === null && error === null}
        error={error ?? undefined}
        onRetry={() => setAgain((n) => n + 1)}
        emptyState={<p className="umsatz-none">{t('umsatz.board.noBookings')}</p>}
        tableId={narrow ? 'umsatz.bookings.narrow' : 'umsatz.bookings'}
        skeletonRows={3}
      />
      {more && (
        <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={() => setAll(true)}>
          {t('umsatz.board.showAll', { count: filtered ? rows.length : (answer?.count ?? 0) })}
        </button>
      )}
    </div>
  );
}
