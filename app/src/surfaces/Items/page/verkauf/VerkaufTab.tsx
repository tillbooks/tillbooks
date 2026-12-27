/**
 * The tab «Verkauf» of the item page (slice P4, D324; frame: docs/ux/artikel-preise-verkauf-kosten-frame.md): what was sold in
 * the person's own period, and how much the open orders still wait for; that figure opens the orders below it (the owner's pick of 24.12.2026, option C). Every figure is the engine's (`item_sales_summary`,
 * `item_stock`). The margin counts only lines whose cost is known, and says how many it leaves out.
 */
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';

import { useWorkspaceId } from '../../../../app/workspace';
import { ErrorBanner, PermissionDenied, Skeleton, useSkeletonHold } from '../../../../components/states';
import { useTableList, type TableColumn } from '../../../../components/TableList';
import { formatDate, formatMoney, useT } from '../../../../i18n';
import { salesOrderHref } from '../../../../lib/addresses';
import { bookToday } from '../../../../lib/bookDay';
import type { Err } from '../../../../lib/client';
import { usePref } from '../../../../lib/prefs';
import { useDeskRead } from '../../../../lib/useDesk';
import { readItemStock, ordersOf, type ItemStock, type ReservedPart } from '../lager/model';
import { Figures, type Figure } from '../parts/Figures';
import { InRoom, useItemRoom } from '../parts/ItemRoom';
import { ItemTable } from '../parts/ItemTable';
import { qtyText, qtyWith, unitWord } from '../parts/qty';
import { refused, useCall } from '../parts/useCall';
import { useCosts } from '../parts/useCosts';
import { soldShare } from '../figures/words';

export interface VerkaufTabProps {
  itemId: string;
  /** The item's own unit: a service has one too, and no stock that says it. */
  unit?: string | null;
}

/** One page per item: figures of one item never stand beside those of another. */
export function VerkaufTab(props: VerkaufTabProps) {
  const workspaceId = useWorkspaceId();
  return (
    <InRoom id={props.itemId}>
      <Page key={`${workspaceId}:${props.itemId}`} {...props} />
    </InRoom>
  );
}

export default VerkaufTab;

export interface Sales {
  from: string | null;
  to: string;
  quantityMilli: number;
  byCurrency: { currency: string; netMinor: number; marginMinor: number | null; marginBp: number | null; uncostedLines: number; costedNetMinor?: number | null }[];
  costsVisible: boolean;
}

const PERIODS = ['business_year', 'last_12_months', 'all'] as const;

function useVerkauf(itemId: string): { sales: Sales | null; stock: ItemStock | null; error: Err | null; reload: () => void; loading: boolean; period: string } {
  const call = useCall();
  const { desk } = useItemRoom();
  const [pref] = usePref<string>('items.stats_period');
  const period = (PERIODS as readonly string[]).includes(pref ?? '') ? (pref as string) : 'business_year';
  // The figures of one period never stand under the name of another: another period is another question.
  const { value, reading, error, again } = useDeskRead<{ sales: Sales; stock: ItemStock | null }>(desk, JSON.stringify(['verkauf', itemId, period, bookToday()]), async () => {
    const [sold, stock] = await Promise.all([call('item_sales_summary', { itemId, period }), call('item_stock', { itemId })]);
    if (refused(sold)) return sold;
    // An item without stock (a service) is sold all the same: nothing waits for goods.
    const none = refused(stock) && stock.error === 'item_not_stockable';
    if (refused(stock) && !none) return stock;
    const s = sold as unknown as { period: { from: string | null; to: string }; items?: { quantityMilli: number; byCurrency: Sales['byCurrency'] }[]; costsVisible: boolean };
    return {
      sales: { from: s.period.from, to: s.period.to, quantityMilli: s.items?.[0]?.quantityMilli ?? 0, byCurrency: s.items?.[0]?.byCurrency ?? [], costsVisible: s.costsVisible },
      stock: none ? null : readItemStock(stock as Record<string, unknown>),
    };
  });
  return { sales: value?.sales ?? null, stock: value?.stock ?? null, error, loading: reading, reload: again, period };
}

function Page({ itemId, unit: code = null }: VerkaufTabProps) {
  const t = useT();
  // Open from the start while nothing else stands under the figures; «Kunden» and «Je Monat» will.
  const [open, setOpen] = useState(true);
  const { sales, stock, error, loading, reload, period } = useVerkauf(itemId);
  const { see } = useCosts();
  const waiting = useSkeletonHold(sales === null && error === null);
  if (error !== null && sales === null) return error.error === 'permission_denied' ? <PermissionDenied /> : <ErrorBanner error={error} context="read" onRetry={reload} />;
  if (sales === null || waiting) return <Skeleton rows={6} />;
  const unit = unitWord(t, stock?.unit ?? code ?? '');
  const span = period === 'all' ? t('itemVerkauf.period.all') : period === 'last_12_months' || sales.from === null ? t('itemVerkauf.period.months') : t('itemVerkauf.period.since', { day: formatDate(sales.from) });
  const many = sales.byCurrency.length > 1;
  const waits = stock !== null && !stock.reservedWithheld && stock.reservedParts.length > 0;
  const figures: Figure[] = [
    { key: 'sold', label: t('itemVerkauf.sold'), value: qtyText(sales.quantityMilli / 1000), unit, sub: span, negative: sales.quantityMilli < 0 },
    ...sales.byCurrency.map((c): Figure => ({ key: `net-${c.currency}`, label: t('itemVerkauf.turnover'), value: formatMoney(c.netMinor, c.currency), sub: t('itemVerkauf.net'), negative: c.netMinor < 0 })),
    ...(see === 'yes' && sales.costsVisible ? sales.byCurrency : []).flatMap((c): Figure[] => {
      const left = c.uncostedLines === 0 ? '' : t(c.uncostedLines === 1 ? 'itemVerkauf.leftOne' : 'itemVerkauf.left', { n: String(c.uncostedLines) });
      const label = many ? `${t('itemVerkauf.margin')} ${c.currency}` : t('itemVerkauf.margin');
      const pct = soldShare(c.marginBp) ?? '';
      // The share is of the turnover whose cost is known: where that is less than the figure beside it, it says of what.
      const of = pct === '' || c.uncostedLines === 0 || typeof c.costedNetMinor !== 'number' ? '' : ` ${t('itemVerkauf.of', { amount: formatMoney(c.costedNetMinor, c.currency) })}`;
      // Without a share, what is left of the lines with a cost is no margin of the item while another line has none.
      return c.marginMinor === null || (pct === '' && c.uncostedLines > 0)
        ? [{ key: `margin-${c.currency}`, label, value: '–', sub: left }]
        : [{ key: `margin-${c.currency}`, label, value: formatMoney(c.marginMinor, c.currency), negative: c.marginMinor < 0, sub: [`${pct}${of}`, left].filter((x) => x !== '').join(' · ') }];
    }),
    ...(stock === null || stock.reservedWithheld
      ? []
      : [{ key: 'orders', label: t('itemVerkauf.orders'), value: qtyText(stock.reserved), unit, sub: ordersOf(stock) === 1 ? t('itemLager.sub.oneOrder') : t('itemLager.sub.orders', { n: ordersOf(stock) }), ...(waits ? { open, onOpen: () => setOpen(!open) } : {}) }]),
  ];
  return (
    <div className="ip-tab" aria-busy={loading}>
      {error === null ? null : <ErrorBanner error={error} context="read" onRetry={reload} />}
      <Figures name={t('itemVerkauf.figures')} figures={figures} />
      {waits && open ? <Orders rows={stock.reservedParts} unit={unit} /> : null}
    </div>
  );
}

const orderKey = (r: ReservedPart): string => r.soLineId;

/** The orders behind the figure, the ones «Lager», «Reserviert» counts too. The figure above is their title. */
function Orders({ rows, unit }: { rows: ReservedPart[]; unit: string }) {
  const t = useT();
  const columns = useMemo<TableColumn<ReservedPart>[]>(
    () => [
      { key: 'number', header: t('itemLager.col.order'), name: true, render: (r) => <Link to={salesOrderHref(r.salesOrderId)}>{r.number}</Link> },
      { key: 'customer', header: t('itemLager.col.customer'), value: (r) => r.contactName ?? '' },
      { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', total: rows.length > 1, render: (r) => qtyWith(r.qty, unit) },
      { key: 'day', header: t('itemLager.col.promised'), kind: 'date', render: (r) => formatDate(r.day) },
    ],
    [t, unit, rows.length],
  );
  const list = useTableList<ReservedPart>({ id: 'item-verkauf-orders', name: t('itemVerkauf.orders'), columns, rows, rowKey: orderKey, loads: 'all' });
  return (
    <section className="ip-card" aria-label={t('itemVerkauf.orders')}>
      <ItemTable list={list} rowKey={orderKey} unit={unit} caption={t('itemVerkauf.orders')} />
    </section>
  );
}
