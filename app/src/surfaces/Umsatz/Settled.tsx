/**
 * turnover-2, «Abrechnungen» where no provider answers for the period: what the book has from settlements, sales,
 * refunds and payouts, newest first. The sales and refunds are the bookings of the turnover of those sources, so they add
 * up to what «Umsatz nach Quelle» says; a payout moves money that was turnover before, so the list has no sum.
 */
import { useEffect, useMemo, useRef, useState } from 'react';

import { useI18n, formatDate } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { useHeaderFilter, type HeaderColumn } from '../../components/HeaderFilter';
import { useColumnChoice } from '../../components/TableList';
import { FilterTools, hrefOf, rowKeyOf, type TurnoverEntry } from './Bookings';
import { amountIn, complete, refOf, type BoardChart, type Window } from './boardModel';
import { useBookCurrency } from './bookCurrency';

/** The kinds with a word of their own; a kind that is not here reads «Anderes». */
const KINDS: ReadonlySet<string> = new Set(['sale', 'refund', 'processing_fee', 'service_fee', 'third_party_payout', 'third_party_payout_reversal', 'reserve', 'bank_payout']);
interface Row extends TurnoverEntry {
  /** What the event was, a booking that takes another back is «Storno» whatever its sign. */
  kind: string;
}
/** What has been read of one figure's bookings, and how many there are. */
interface Part {
  chart: BoardChart;
  rows: Row[];
  count: number;
}

const PAGE = 200;

export function Settled({ workspaceId, window, tick, width, cap, caption }: { workspaceId: string; window: Window; tick: number; width: number; cap: number; caption: string }) {
  const cur = useBookCurrency();
  const { t } = useI18n();
  const client = useClient();
  const [parts, setParts] = useState<Part[] | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [again, setAgain] = useState(0);
  const [all, setAll] = useState(false);
  // Payouts TILL could not split into sales, refunds and fees: they count as a whole, and the page says which.
  const [unsplit, setUnsplit] = useState<string[]>([]);
  const seq = useRef(0);
  const { from, to } = window;

  const more = async (part: Part): Promise<Part | Err> => {
    const { body } = await client.call('turnover_entries', { workspaceId, ...refOf(part.chart), from, to, limit: PAGE, offset: part.rows.length });
    if (isErr(body)) return body;
    const next = body as unknown as { rows: TurnoverEntry[]; count: number };
    const kind = (r: TurnoverEntry): string => {
      if (r.reversesEntryId !== null) return 'reversal';
      const own = part.chart.measure === 'payouts' ? 'bank_payout' : (r.eventKind ?? '');
      return KINDS.has(own) ? own : 'other';
    };
    // Among the sales a payout is money that leaves the provider, so it carries its minus.
    // An answer that brings nothing more is the end, whatever it counts.
    return { ...part, rows: [...part.rows, ...next.rows.map((r) => ({ ...r, kind: kind(r), ...(part.chart.measure === 'payouts' ? { amountMinor: -r.amountMinor } : {}) }))], count: next.rows.length === 0 ? part.rows.length : next.count };
  };

  /** Reads every part on, once, or to its end; an answer overtaken by a newer read is dropped. */
  const read = async (start: () => Promise<Part[] | Err>, toEnd: boolean) => {
    const mine = (seq.current += 1);
    const begun = await start();
    if (mine !== seq.current) return;
    if (!Array.isArray(begun)) return setError(begun);
    const done: Part[] = [];
    for (let part of begun) {
      do {
        const next = await more(part);
        if (mine !== seq.current) return;
        if ('error' in next) return setError(next);
        part = next;
      } while (toEnd && part.rows.length < part.count);
      done.push(part);
    }
    setError(null);
    setParts(done);
  };

  useEffect(() => {
    setParts(null);
    setError(null);
    setAll(false);
    void read(async () => {
      const { body } = await client.call('turnover_summary', { workspaceId, from, to });
      if (isErr(body)) return body;
      setUnsplit(((body as unknown as { payoutsNotRead?: { number: string | null; date: string }[] }).payoutsNotRead ?? []).map((p) => p.number ?? formatDate(p.date)));
      const source = (body as unknown as { bySource: { key: string; kind: string }[] }).bySource.filter((s) => s.kind === 'settlement').map((s) => s.key);
      const chart = (fields: Record<string, unknown>): Part => ({ chart: complete({ groupBy: 'none', type: 'number', ...fields }, 'geldfluss') as BoardChart, rows: [], count: 0 });
      return [...(source.length === 0 ? [] : [chart({ id: 'settled', measure: 'turnover', only: { source } })]), chart({ id: 'paid', measure: 'payouts' })];
    }, false);
    return () => {
      seq.current += 1;
    };
    // `read` closes over exactly these.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workspaceId, from, to, tick, again]);

  const narrow = width < 620;
  const rows = useMemo(() => (parts ?? []).flatMap((p) => p.rows).sort((a, b) => b.date.localeCompare(a.date)), [parts]);
  const columns = useMemo(() => {
    const kind = (r: Row) => t(`umsatz.kind.${r.kind}`);
    const number = (r: Row) => r.document?.number ?? r.number ?? '';
    const who = (r: Row) =>
      r.customer === null ? (r.eventKind === 'sale' || r.eventKind === 'refund' ? null : (r.processor ?? r.text?.replace(new RegExp(`^${kind(r)}\\s+`), ''))) || t('umsatz.board.nobody') : r.customer.masked ? t('umsatz.masked') : (r.customer.name ?? r.customer.email ?? t('umsatz.board.nobody'));
    const list: (DataTableColumn<Row> & { head: Omit<HeaderColumn<Row>, 'key' | 'label'>; wide?: true })[] = [
      { key: 'date', header: t('umsatz.col.day'), render: (r) => formatDate(r.date), rowHeader: false, head: { kind: 'date', value: (r) => r.date } },
      { key: 'kind', header: t('umsatz.col.kind'), render: kind, wide: true, head: { kind: 'category', value: kind } },
      {
        key: 'who',
        header: t('umsatz.col.who'),
        rowHeader: true,
        fill: '10ch',
        render: (r) =>
          narrow ? (
            <span className="umsatz-two">
              <span className="umsatz-cut">{who(r)}</span>
              <small className="umsatz-cut">{[kind(r), number(r)].filter((x) => x !== '').join(' · ')}</small>
            </span>
          ) : (
            <span title={who(r)}>{who(r)}</span>
          ),
        head: { kind: 'text', value: (r) => [who(r), kind(r), number(r)] },
      },
      { key: 'number', header: t('umsatz.entries.document'), render: number, wide: true, head: { kind: 'text', value: number } },
      { key: 'amount', header: `${t('umsatz.board.net')} ${cur}`, render: (r) => amountIn(r.amountMinor), numeric: true, head: { kind: 'amount', align: 'end', value: (r) => ({ minor: r.amountMinor, currency: cur }) } },
    ];
    return list.filter((c) => !narrow || c.wide === undefined);
  }, [t, narrow]);
  const heads = useMemo<HeaderColumn<Row>[]>(() => columns.map((c) => ({ key: c.key, label: c.header, ...c.head })), [columns]);
  const chosen = useColumnChoice({ id: 'umsatz.settled', name: caption, columns: heads, rowNames: ['who'], off: narrow, listed: rows.length > 0 });
  const { rows: sorted, view } = useHeaderFilter(rows, chosen.of(heads), { id: 'umsatz.settled', clears: chosen.has, defaultSort: { key: 'date', dir: 'desc' } });

  // «Alle zeigen», a filter or another order is about every booking, so the rest is read first.
  const whole = parts !== null && parts.every((p) => p.rows.length >= p.count);
  const needsAll = parts !== null && !whole && (all || view.activeCount > 0 || view.state.sort !== null);
  useEffect(() => {
    if (needsAll && error === null) void read(async () => parts, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [needsAll, error]);

  const filtered = view.activeCount > 0;
  const count = filtered ? sorted.length : (parts ?? []).reduce((s, p) => s + p.count, 0);
  return (
    <div className="umsatz-list">
      <div className="umsatz-entries">
        {/* No sum: a payout moves money that was turnover before. */}
        {filtered || view.undoClear !== null ? (
          <div className="umsatz-det-head umsatz-det-head--in">
            {filtered && whole ? <span className="umsatz-dim num">{t('umsatz.board.partOf', { count: sorted.length, of: (parts ?? []).reduce((s, p) => s + p.count, 0) })}</span> : null}
            <FilterTools view={view} />
          </div>
        ) : null}
        {unsplit.length > 0 ? (
          <div className="umsatz-calm" role="status">
            <span>{t('umsatz.unsplit', { entries: unsplit.join(', ') })}</span>
          </div>
        ) : null}
        <DataTable
          columns={chosen.of(columns).map(({ head: _h, wide: _w, ...c }) => ({ ...c, sortable: true }))}
          rows={all ? sorted : sorted.slice(0, cap)}
          headerFilter={view}
          rowKey={(r) => `${r.kind}:${rowKeyOf(r)}`}
          rowHref={hrefOf}
          caption={caption}
          loading={parts === null && error === null}
          error={error ?? undefined}
          onRetry={() => setAgain((n) => n + 1)}
          emptyState={<p className="umsatz-none">{t('umsatz.empty')}</p>}
          tableId={narrow ? 'umsatz.settled.narrow' : 'umsatz.settled'}
          skeletonRows={3}
        />
        {!all && sorted.length > cap && (!filtered || whole) ? (
          <button type="button" className="btn btn--ghost btn--sm umsatz-more" onClick={() => setAll(true)}>
            {t('umsatz.board.showAll', { count })}
          </button>
        ) : null}
      </div>
    </div>
  );
}
