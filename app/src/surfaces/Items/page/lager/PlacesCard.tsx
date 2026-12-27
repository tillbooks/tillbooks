/** «Am Lager» opened: each warehouse with its goods; a warehouse opens its places and lots, a lot its acts and movements. */
import { useMemo, useState } from 'react';

import { useTableList, type TableColumn } from '../../../../components/TableList';
import { formatDate, useT } from '../../../../i18n';
import { ItemTable } from '../parts/ItemTable';
import { qtyWith } from '../parts/qty';
import { BinActs } from './BinActs';
import { useLagerContext } from './context';
import { sitesOf, type Bin, type Site } from './model';
import { LotMoves } from './MovesCard';

const siteKey = (s: Site): string => s.id;
const binKey = (b: Bin): string => b.key;

export function PlacesCard() {
  const t = useT();
  const { data, unit } = useLagerContext();
  const sites = useMemo(() => sitesOf(data.stock, data.warehouses, data.locations), [data]);
  // The first place stands open, so the first look shows lots and not only sums.
  const [open, setOpen] = useState<string | null>(sites[0]?.id ?? null);
  const columns = useMemo<TableColumn<Site>[]>(() => {
    const qty = (key: 'onHand' | 'blocked' | 'usable' | 'inspection'): TableColumn<Site> => ({
      key,
      header: t(`itemLager.col.${key}`),
      kind: 'number',
      total: sites.length > 1,
      render: (s) => <Qty n={s[key]} unit={unit} />,
    });
    return [{ key: 'name', header: t('itemLager.col.site'), name: true }, qty('onHand'), qty('blocked'), qty('usable'), ...(sites.some((s) => s.inspection !== 0) ? [qty('inspection')] : [])];
  }, [t, unit, sites]);
  const list = useTableList<Site>({ id: 'item-lager-sites', name: t('itemLager.figure.on_hand'), columns, rows: sites, rowKey: siteKey, loads: 'all' });
  return (
    <ItemTable
      list={list} rowKey={siteKey}
      unit={unit}
      caption={t('itemLager.figure.on_hand')}
      expand={{ render: (s) => <Bins site={s} />, label: (s) => s.name, openKey: open, onOpenChange: setOpen }}
    />
  );
}

export function Qty({ n, unit, signed }: { n: number; unit: string; signed?: boolean }) {
  return <span data-negative={(n < 0 && signed !== true) || undefined}>{qtyWith(n, unit, signed)}</span>;
}

function Bins({ site }: { site: Site }) {
  const t = useT();
  const { bins, unit } = useLagerContext();
  const rows = useMemo(() => bins.filter((b) => b.siteId === site.id), [bins, site.id]);
  const pieces = rows.some((b) => b.serialId !== null);
  const named = rows.some((b) => b.number !== null);
  const expires = rows.some((b) => b.expiry !== null);
  const [open, setOpen] = useState<string | null>(null);
  const columns = useMemo<TableColumn<Bin>[]>(
    () => [
      { key: 'location', header: t('itemLager.col.place'), name: true, },
      ...(named ? [{ key: 'number', header: t(pieces ? 'itemLager.col.serial' : 'itemLager.col.lot'), } satisfies TableColumn<Bin>] : []),
      { key: 'qty', header: t('itemLager.col.qty'), kind: 'number', render: (b) => <Qty n={b.qty} unit={unit} /> },
      { key: 'state', header: t('itemLager.col.state'), kind: 'category', value: (b) => t(`itemLager.state.${b.state}`) },
      ...(expires ? [{ key: 'expiry', header: t('itemLager.col.expiry'), kind: 'date', render: (b) => (b.expiry === null ? '' : formatDate(b.expiry)) } satisfies TableColumn<Bin>] : []),
    ],
    [t, unit, named, pieces, expires],
  );
  const list = useTableList<Bin>({ id: 'item-lager-bins', name: t('itemLager.col.place'), columns, rows, rowKey: binKey, loads: 'all' });
  return (
    <ItemTable
      inner
      list={list} rowKey={binKey}
      caption={t('itemLager.binsOf', { site: site.name })}
      expand={{ render: (b) => <BinOpen bin={b} />, label: (b) => [b.location, b.number].filter((x) => x !== null).join(' '), openKey: open, onOpenChange: setOpen }}
    />
  );
}

function BinOpen({ bin }: { bin: Bin }) {
  return (
    <>
      <BinActs bin={bin} />
      {bin.state === 'inspection' ? null : <LotMoves bin={bin} />}
    </>
  );
}
