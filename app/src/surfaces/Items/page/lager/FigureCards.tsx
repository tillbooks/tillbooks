/** What stands behind Gesperrt, Reserviert, Frei and Wareneingang: one table each, every row a part of `item_stock`. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';

import { useTableList, type TableColumn } from '../../../../components/TableList';
import { PermissionDenied } from '../../../../components/states';
import { purchaseOrderHref, salesOrderHref } from '../../../../lib/addresses';
import { formatDate, useT } from '../../../../i18n';
import { ItemTable } from '../parts/ItemTable';
import { qtyWith } from '../parts/qty';
import { useTight } from '../parts/TabRoom';
import { Two } from '../parts/Two';
import { Accept, LotBlock } from './BinActs';
import { useLagerContext } from './context';
import { freeDays, type Bin, type BlockedPart, type FreeDay, type NotCounted, type ReservedPart } from './model';
import { Qty } from './PlacesCard';
import { NotRead } from './MovesCard';
import { useReceipts } from './useMoves';

const Quiet = ({ children }: { children: string }) => <p className="ip-empty">{children}</p>;

// --- Gesperrt ---------------------------------------------------------------------------------------------------------

const blockedKey = (b: BlockedPart): string => `${b.locationId}:${b.lotId ?? ''}:${b.serialId ?? ''}`;

/** A whole lot that a person can put back to use here: held, or closed although goods of it are there. */
const lotRests = (b: BlockedPart): boolean => (b.reason === 'held' || b.reason === 'archived') && b.lotId !== null && b.serialId === null;

export function BlockedCard() {
  const t = useT();
  const { data, bins, unit } = useLagerContext();
  const rows = data.stock.blockedParts;
  const columns = useMemo<TableColumn<BlockedPart>[]>(() => {
    const at = (b: BlockedPart) => data.locations.find((l) => l.id === b.locationId);
    const expiry = (b: BlockedPart) => bins.find((x) => x.locationId === b.locationId && x.lotId === b.lotId && x.serialId === b.serialId)?.expiry ?? null;
    return [
      { key: 'number', header: t(rows.every((b) => b.serialId !== null) ? 'itemLager.col.serial' : 'itemLager.col.lot'), name: true, },
      { key: 'site', header: t('itemLager.col.site'), kind: 'category', value: (b) => data.warehouses.find((w) => w.id === at(b)?.warehouseId)?.name ?? '' },
      { key: 'place', header: t('itemLager.col.place'), value: (b) => at(b)?.name ?? '' },
      { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', total: rows.length > 1, render: (b) => <Qty n={b.qty} unit={unit} /> },
      { key: 'reason', header: t('itemLager.col.state'), kind: 'category', value: (b) => t(`itemLager.state.${b.reason}`) },
      ...(rows.some((b) => expiry(b) !== null)
        ? [{ key: 'expiry', header: t('itemLager.col.expiry'), kind: 'date', value: expiry, render: (b: BlockedPart) => (expiry(b) === null ? '' : formatDate(expiry(b)!)) } satisfies TableColumn<BlockedPart>]
        : []),
      ...(rows.some(lotRests)
        ? [
            {
              key: 'act',
              header: '',
              control: true,
              // One lot in two places is released once, as a whole.
              render: (b: BlockedPart) => (lotRests(b) && rows.findIndex((x) => lotRests(x) && x.lotId === b.lotId) === rows.indexOf(b) ? <LotBlock lotId={b.lotId!} number={b.number} shown={b.reason === 'held' ? 'held' : 'archived'} /> : null),
            } satisfies TableColumn<BlockedPart>,
          ]
        : []),
    ];
  }, [t, rows, data, bins, unit]);
  const list = useTableList<BlockedPart>({ id: 'item-lager-blocked', name: t('itemLager.figure.blocked'), columns, rows, rowKey: blockedKey, loads: 'all' });
  if (rows.length === 0) return <Quiet>{t('itemLager.empty.blocked')}</Quiet>;
  return <ItemTable list={list} rowKey={blockedKey} unit={unit} caption={t('itemLager.figure.blocked')} />;
}

// --- Reserviert -------------------------------------------------------------------------------------------------------

const reservedKey = (r: ReservedPart): string => r.soLineId;

export function ReservedCard() {
  const t = useT();
  const { data, unit } = useLagerContext();
  const rows = data.stock.reservedParts;
  const columns = useMemo<TableColumn<ReservedPart>[]>(
    () => [
      { key: 'number', header: t('itemLager.col.order'), name: true, render: (r) => <Link to={salesOrderHref(r.salesOrderId)}>{r.number}</Link> },
      { key: 'customer', header: t('itemLager.col.customer'), value: (r) => r.contactName ?? '' },
      { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', total: rows.length > 1, render: (r) => <Qty n={r.qty} unit={unit} /> },
      { key: 'day', header: t('itemLager.col.promised'), kind: 'date', render: (r) => formatDate(r.day) },
      { key: 'dayFrom', header: t('itemLager.col.dayFrom'), kind: 'category', hidden: true, value: (r) => t(`itemLager.dayFrom.${r.dayFrom}`) },
    ],
    [t, unit, rows.length],
  );
  const list = useTableList<ReservedPart>({ id: 'item-lager-reserved', name: t('itemLager.figure.reserved'), columns, rows, rowKey: reservedKey, loads: 'all' });
  if (data.stock.reservedWithheld) return <PermissionDenied />;
  if (rows.length === 0) return <Quiet>{t('itemLager.empty.reserved')}</Quiet>;
  return <ItemTable list={list} rowKey={reservedKey} unit={unit} caption={t('itemLager.figure.reserved')} />;
}

// --- Frei -------------------------------------------------------------------------------------------------------------

/** The document behind an event, where the app can open it. */
const eventLink = (e: { what: string; id: string }, orders: readonly ReservedPart[]): string | null => {
  // The day names the line of the order, the part of «Reserviert» which order that is.
  const order = e.what === 'reserved' ? orders.find((r) => r.soLineId === e.id) : undefined;
  if (order !== undefined) return salesOrderHref(order.salesOrderId);
  return e.what === 'inspection' ? `/goods-receipts?focus=${encodeURIComponent(e.id)}` : e.what === 'arrival' ? purchaseOrderHref(e.id) : null;
};
const dayKey = (d: FreeDay): string => d.key;
type NotCountedRow = NotCounted & { key: string };
const notKey = (n: NotCountedRow): string => n.key;

export function FreeCard() {
  const t = useT();
  const { data, unit } = useLagerContext();
  const rows = useMemo(() => freeDays(data.stock), [data.stock]);
  const columns = useMemo<TableColumn<FreeDay>[]>(() => {
    // What runs out is a lot; goods still in their check carry the receipt's number there.
    const numberOf = (e: { what: string; id: string; number: string }): string => (e.what === 'expiry' ? data.known.find((l) => l.id === e.id)?.number : undefined) ?? e.number;
    const what = (d: FreeDay): string =>
      (d.events ?? []).map((e) => `${t(`itemLager.event.${e.what}`, { number: numberOf(e) })} ${qtyWith(e.qty, unit, true)}`).join(', ') || (d.now ? t('itemLager.event.today') : '');
    return [
      { key: 'day', header: t('itemLager.col.day'), kind: 'date', name: true, render: (d) => formatDate(d.day) },
      {
        key: 'what',
        header: t('itemLager.col.what'),
        fill: true,
        value: what,
        render: (d) =>
          d.events === null || d.events.length === 0
            ? what(d)
            : d.events.map((e, i) => {
                const [before, after = ''] = t(`itemLager.event.${e.what}`, { number: '\u0000' }).split('\u0000');
                const to = eventLink(e, data.stock.reservedParts);
                return (
                  <span key={`${e.id}:${i}`}>
                    {i === 0 ? '' : ', '}
                    {before}
                    {to === null ? numberOf(e) : <Link to={to}>{numberOf(e)}</Link>}
                    {`${after} ${qtyWith(e.qty, unit, true)}`}
                  </span>
                );
              }),
      },
      { key: 'stock', header: t('itemLager.col.evening'), kind: 'number', ownOrder: true, render: (d) => <Qty n={d.stock} unit={unit} /> },
      { key: 'stillReserved', header: t('itemLager.col.stillReserved'), kind: 'number', ownOrder: true, render: (d) => <Qty n={d.stillReserved} unit={unit} /> },
      { key: 'left', header: t('itemLager.figure.free'), kind: 'number', ownOrder: true, render: (d) => <strong><Qty n={d.left} unit={unit} /></strong> },
    ];
  }, [t, unit, data.known, data.stock.reservedParts]);
  const list = useTableList<FreeDay>({ id: 'item-lager-free', name: t('itemLager.figure.free'), columns, rows, rowKey: dayKey, loads: 'all' });
  if (rows.length === 0) return <PermissionDenied />;
  return (
    <>
      <ItemTable list={list} rowKey={dayKey} unit={unit} caption={t('itemLager.freeByDay')} />
      {data.stock.notCounted.length === 0 ? null : <NotCountedList />}
    </>
  );
}

/** Goods nobody can count on yet: late, without a day, or in a lot nobody may use. */
function NotCountedList() {
  const t = useT();
  const { data, unit } = useLagerContext();
  // Two lines of one order can be equal in every word: the place in the answer tells them apart.
  const rows = useMemo(() => data.stock.notCounted.map((n, i): NotCountedRow => ({ ...n, key: String(i) })), [data.stock.notCounted]);
  const columns = useMemo<TableColumn<NotCountedRow>[]>(
    () => [
      { key: 'number', header: t('itemLager.col.doc'), name: true, },
      { key: 'reason', header: t('itemLager.col.why'), kind: 'category', value: (n) => t(`itemLager.notCounted.${n.reason}`) },
      { key: 'day', header: t('itemLager.col.due'), kind: 'date', render: (n) => (n.day === null ? '' : formatDate(n.day)) },
      { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', render: (n) => <Qty n={n.qty} unit={unit} /> },
    ],
    [t, unit],
  );
  const list = useTableList<NotCountedRow>({ id: 'item-lager-not-counted', name: t('itemLager.notCounted.title'), columns, rows, rowKey: notKey, loads: 'all' });
  return (
    <section className="ip-second" aria-label={t('itemLager.notCounted.title')}>
      <h2>{t('itemLager.notCounted.title')}</h2>
      <ItemTable list={list} rowKey={notKey} unit={unit} caption={t('itemLager.notCounted.title')} />
    </section>
  );
}

// --- Wareneingang -----------------------------------------------------------------------------------------------------

interface Inbound {
  key: string;
  number: string;
  link: string;
  supplier: string;
  qty: number;
  day: string | null;
  state: 'inspection' | 'ordered' | 'late';
  bin?: Pick<Bin, 'receipt' | 'lotId' | 'locationId' | 'qty'>;
  lot: string | null;
}
const inboundKey = (r: Inbound): string => r.key;

export function InboundCard() {
  const t = useT();
  const { data, unit } = useLagerContext();
  const { stock } = data;
  const { names: receipts, failed } = useReceipts(stock.inspectionParts.length > 0);
  const tight = useTight();
  const rows = useMemo<Inbound[]>(
    () => [
      ...stock.inspectionParts.map((i): Inbound => ({
        key: `i:${i.grId}:${i.lotId ?? ''}:${i.locationId ?? ''}`,
        number: i.number,
        link: `/goods-receipts?focus=${encodeURIComponent(i.grId)}`,
        supplier: receipts.get(i.grId)?.supplier ?? '',
        qty: i.qty,
        day: i.receivedAt.slice(0, 10),
        state: 'inspection',
        lot: i.lotNumber,
        ...(i.locationId === null ? {} : { bin: { receipt: { id: i.grId, number: i.number, day: i.receivedAt.slice(0, 10) }, lotId: i.lotId, locationId: i.locationId, qty: i.qty } }),
      })),
      ...stock.onOrderParts.map((o, at): Inbound => ({
        key: `o:${o.poId}:${at}`,
        number: o.number,
        link: purchaseOrderHref(o.poId),
        supplier: o.supplierName ?? '',
        qty: o.qty,
        day: o.day,
        state: o.day !== null && o.day < stock.asOf ? 'late' : 'ordered',
        lot: null,
      })),
    ],
    [stock, receipts],
  );
  const columns = useMemo<TableColumn<Inbound>[]>(
    () => [
      { key: 'number', header: t('itemLager.col.doc'), name: true, render: (r) => <Two under={tight ? r.supplier : ''}><Link to={r.link}>{r.number}</Link></Two> },
      ...(!tight && rows.some((r) => r.supplier !== '') ? [{ key: 'supplier', header: t('itemLager.col.supplier') } satisfies TableColumn<Inbound>] : []),
      ...(rows.some((r) => r.lot !== null) ? [{ key: 'lot', header: t('itemLager.col.lot') } satisfies TableColumn<Inbound>] : []),
      { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', total: rows.length > 1, render: (r) => <Qty n={r.qty} unit={unit} /> },
      { key: 'day', header: t('itemLager.col.arrival'), kind: 'date', render: (r) => (r.day === null ? '' : r.bin !== undefined ? formatDate(r.day) : tight ? <Two under={t('itemLager.due', { day: '' }).trim()}>{formatDate(r.day)}</Two> : <span className="lager-due">{t('itemLager.due', { day: formatDate(r.day) })}</span>) },
      // Goods that wait for their check say it by the act itself: word and act together cut the supplier at 1211. The word stays in the filter.
      { key: 'state', header: t('itemLager.col.state'), kind: 'category', value: (r) => t(`itemLager.inbound.${r.state}`), render: (r) => (r.bin === undefined ? t(`itemLager.inbound.${r.state}`) : <Accept bin={r.bin} />) },
    ],
    [t, unit, rows, tight],
  );
  const list = useTableList<Inbound>({ id: 'item-lager-inbound', name: t('itemLager.figure.inbound'), columns, rows, rowKey: inboundKey, loads: 'all' });
  if (rows.length === 0) return <Quiet>{t('itemLager.empty.inbound')}</Quiet>;
  return (
    <>
      <NotRead error={failed} />
      <ItemTable list={list} rowKey={inboundKey} unit={unit} caption={t('itemLager.figure.inbound')} />
    </>
  );
}
