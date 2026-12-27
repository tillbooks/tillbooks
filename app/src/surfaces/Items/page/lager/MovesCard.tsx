/** Every movement of the item, newest first, and the short list of one lot at one place. Both read the same verb. */
import { useMemo } from 'react';
import { Link } from 'react-router-dom';

import { useTableList, type TableColumn } from '../../../../components/TableList';
import { ErrorBanner } from '../../../../components/states';
import { formatDate, useT } from '../../../../i18n';
import type { Err } from '../../../../lib/client';
import { useItemRoom, useVersion } from '../parts/ItemRoom';
import { useTight } from '../parts/TabRoom';
import { Two } from '../parts/Two';
import { ItemTable } from '../parts/ItemTable';
import { useLagerContext } from './context';
import { placeNames, type Bin } from './model';
import { Qty } from './PlacesCard';
import { partnersIn, useMoves, useReasons, useReceipts, useTransfers, type Move, type Partners } from './useMoves';

const moveKey = (m: Move): string => m.id;
/** The documents a movement can name. Any other origin shows no word rather than its code. */
const DOCS = new Set(['goods_receipt', 'delivery_note', 'stocktake_session', 'inventory_adjustment', 'inventory_adjustment_reversal', 'supplier_return', 'pos_sale', 'stocktake']);

/** What stands behind a movement: its document, and in words why the goods moved. */
function useStory(moves: readonly Move[], partners: Partners): { word: (m: Move) => string; link: (m: Move) => string | null; why: (m: Move) => string; failed: Err | null } {
  const t = useT();
  const { itemId, data } = useLagerContext();
  const { names: receipts, failed: noReceipts } = useReceipts(moves.some((m) => m.docType === 'goods_receipt'));
  const { names: reasons, failed: noReasons } = useReasons(itemId, moves.some((m) => m.docType?.startsWith('inventory_adjustment') === true));
  const places = useMemo(() => placeNames(data.locations, data.warehouses), [data.locations, data.warehouses]);
  const place = (id: string): string => places.get(id) ?? '';
  return {
    failed: noReceipts ?? noReasons,
    word: (m) => {
      if (m.docType === 'goods_receipt' && m.docId !== null) return receipts.get(m.docId)?.number ?? t('itemLager.doc.goods_receipt');
      return m.docType !== null && !reasons.has(m.id) && DOCS.has(m.docType) ? t(`itemLager.doc.${m.docType}`) : '';
    },
    link: (m) => {
      if (m.docId === null) return null;
      if (m.docType === 'goods_receipt') return `/goods-receipts?focus=${encodeURIComponent(m.docId)}`;
      if (m.docType === 'stocktake_session') return `/cycle-counts?focus=${encodeURIComponent(m.docId)}`;
      return null;
    },
    why: (m) => {
      if (m.group !== null) {
        const came = m.type === 'transfer_in';
        const other = partners.get(m.group)?.[came ? 'out' : 'in'];
        return other === undefined || place(other) === '' ? (m.text ?? '') : t(came ? 'itemLager.why.from' : 'itemLager.why.to', { place: place(other) });
      }
      if (m.docType === 'goods_receipt' && m.docId !== null) return receipts.get(m.docId)?.supplier ?? '';
      return reasons.get(m.id) ?? m.text ?? '';
    },
  };
}

/** Both halves of a transfer are one word: where to or from stands beside it. */
const typeWord = (t: ReturnType<typeof useT>, m: Move): string => (m.type.startsWith('transfer_') ? t('itemLager.why.transfer') : t(`invMovements.type.${m.type}`));

/** A place's code («A-03-2») never breaks at its hyphens. */
const whole = (text: string) => text.split(/(\S*-\d\S*)/).map((part, i) => (i % 2 === 0 ? part : <span key={i} className="ip-whole">{part}</span>));

/** «Was»: the document as a door, then in words why the goods moved. One column, because a movement has the one or the other or both. */
function whatColumn({ word, link, why }: ReturnType<typeof useStory>, header: string): TableColumn<Move> {
  return {
    key: 'what',
    header,
    fill: true,
    value: (m) => [word(m), why(m)].filter((x) => x !== '').join(' '),
    render: (m) => {
      const to = link(m);
      return (
        <>
          {word(m) === '' ? null : to === null ? word(m) : <Link to={to}>{word(m)}</Link>} {whole(why(m))}
        </>
      );
    },
  };
}

/** What stands is from before the last write, or lacks its names: they could not be read. */
export function NotRead({ error }: { error: Err | null }) {
  const { desk } = useItemRoom();
  return error === null ? null : <ErrorBanner error={error} context="read" onRetry={() => void desk.raise()} />;
}

export function MovesCard() {
  const t = useT();
  const { itemId, data, unit } = useLagerContext();
  const version = useVersion();
  const moves = useMoves(itemId, version);
  const partners = useMemo(() => partnersIn(moves.rows), [moves.rows]);
  const story = useStory(moves.rows, partners);
  const serials = useMemo(() => new Map(data.serials.map((x) => [x.id, x.number])), [data.serials]);
  // The house alone: which shelf stands in the opened place, and in the words of a transfer.
  const sites = useMemo(() => {
    const names = new Map(data.warehouses.map((x) => [x.id, x.name]));
    return new Map(data.locations.map((l) => [l.id, (l.warehouseId === null ? undefined : names.get(l.warehouseId)) ?? l.name]));
  }, [data.locations, data.warehouses]);
  const lots = useMemo(() => new Map(data.known.map((l) => [l.id, l.number])), [data.known]);
  const numberOf = (m: Move): string => (m.serialId !== null ? serials.get(m.serialId) : m.lotId !== null ? lots.get(m.lotId) : undefined) ?? '';
  const named = moves.rows.some((m) => numberOf(m) !== '');
  // Tight, the house stands under the lot that lies in it.
  const under = useTight() && named;
  const columns: TableColumn<Move>[] = [
    { key: 'day', header: t('itemLager.col.date'), kind: 'date', name: true, render: (m) => formatDate(m.day) },
    { key: 'type', header: t('itemLager.col.type'), kind: 'category', value: (m) => typeWord(t, m) },
    whatColumn(story, t('itemLager.col.what')),
    ...(under ? [] : [{ key: 'place', header: t('itemLager.col.site'), kind: 'category', value: (m) => sites.get(m.locationId) ?? '' } satisfies TableColumn<Move>]),
    ...(named ? [{ key: 'number', header: t('itemLager.col.lot'), value: numberOf, render: (m) => <Two under={under ? (sites.get(m.locationId) ?? '') : ''}>{numberOf(m)}</Two> } satisfies TableColumn<Move>] : []),
    { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', render: (m) => <Qty n={m.qty} unit={unit} signed /> },
    { key: 'after', header: t('itemLager.col.after'), kind: 'number', hidden: true, ownOrder: true, render: (m) => (m.after === null ? '' : <Qty n={m.after} unit={unit} />) },
  ];
  const list = useTableList<Move>({ id: 'item-lager-moves', name: t('itemLager.figure.moves'), columns, rows: moves.rows, rowKey: moveKey, loads: moves.loads });
  if (moves.error !== undefined) return <ErrorBanner error={moves.error} context="read" onRetry={moves.reload} />;
  return (
    <>
      <NotRead error={moves.failed ?? story.failed} />
      <ItemTable list={list} rowKey={moveKey} unit={unit} caption={t('itemLager.figure.moves')} loading={moves.loading} emptyState={<p className="ip-empty">{t('itemLager.empty.moves')}</p>} />
    </>
  );
}

export function LotMoves({ bin }: { bin: Bin }) {
  const t = useT();
  const { itemId, unit } = useLagerContext();
  const version = useVersion();
  const moves = useMoves(itemId, version, bin);
  // Goods without a lot: the place's movements hold those of its lots as well.
  const rows = useMemo(() => (bin.lotId === null && bin.serialId === null ? moves.rows.filter((m) => m.lotId === null && m.serialId === null) : moves.rows), [bin, moves.rows]);
  const { names: partners, failed: noPartners } = useTransfers(itemId, moves.rows.some((m) => m.group !== null));
  const story = useStory(moves.rows, partners);
  const columns: TableColumn<Move>[] = [
    { key: 'day', header: t('itemLager.col.date'), kind: 'date', name: true, render: (m) => formatDate(m.day) },
    { key: 'type', header: t('itemLager.col.type'), kind: 'category', value: (m) => typeWord(t, m) },
    whatColumn(story, t('itemLager.col.what')),
    { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', render: (m) => <Qty n={m.qty} unit={unit} signed /> },
  ];
  const list = useTableList<Move>({ id: 'item-lager-lot-moves', name: t('itemLager.figure.moves'), columns, rows, rowKey: moveKey, loads: moves.loads });
  if (moves.error !== undefined) return <ErrorBanner error={moves.error} context="read" onRetry={moves.reload} />;
  return (
    <>
      <NotRead error={moves.failed ?? story.failed ?? noPartners} />
      <ItemTable inner list={list} rowKey={moveKey} unit={unit} caption={t('itemLager.movesOf', { name: bin.number ?? bin.location })} loading={moves.loading} skeletonRows={2} />
    </>
  );
}
