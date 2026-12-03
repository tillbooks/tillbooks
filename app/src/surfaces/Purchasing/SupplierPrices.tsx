/**
 * D02 / D236 Einkauf: the Lieferantenpreise tab of `/purchasing`.
 *
 * Three parts. The price form (supplier, item, supplier article number, price, currency, valid from, lead
 * time; the minimum quantity and the end day only when their settings are on). "Heute gültig": the ONE
 * price valid today per supplier and item (`supplier_price_list.current`), in each item's supplier order,
 * with an icon pair that moves a supplier up or down (`supplier_price_rank_set`). The history below it.
 * The price list export is a read and always offered; the import only with `purchasing.price_import` on.
 * The engine is the real gate: every write goes through the verbs.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useT, formatMoney, formatDate } from '../../i18n';
import { EmptyState } from '../../components/states';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { downloadCsv } from '../../lib/csv';
import { CsvImport, newKey, useSetting } from './supplier/shared';

export interface PriceRow {
  id: string;
  supplierContactId: string;
  itemId: string;
  supplierSku: string | null;
  priceRappen: number;
  currency: string;
  validFrom: string;
  leadTimeDays: number | null;
  minQty?: number;
  validTo?: string | null;
  source?: string;
  rank?: number | null;
}

interface ItemOpt {
  id: string;
  name: string;
}

interface PricesProps {
  search: string;
  searchBar: ReactNode;
  prices: PriceRow[];
  contacts: Map<string, string>;
  items: ItemOpt[];
  t: ReturnType<typeof useT>;
  canWrite: boolean;
  itemName: (id: string | null) => string;
  write: (action: string, input: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  loading: boolean;
}

const CURRENCIES = ['CHF', 'EUR', 'USD', 'GBP'];

export function SupplierPrices(props: PricesProps) {
  const { prices, contacts, items, t, canWrite, itemName, write, loading, search, searchBar } = props;
  // K-33: an empty price list always offers a way forward: a person who may write goes to the add form.
  const emptyAction = canWrite
    ? { label: t('po.action.addPrice'), onClick: () => (document.querySelector('#sup-price-add select, #sup-price-add input') as HTMLElement | null)?.focus() }
    : undefined;
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const breaksOn = useSetting('purchasing.price_breaks') === 'on';
  const endsOn = useSetting('purchasing.price_valid_to') === 'on';
  const importOn = useSetting('purchasing.price_import') === 'on';

  const [current, setCurrent] = useState<PriceRow[]>([]);
  const loadCurrent = useCallback(async () => {
    if (workspaceId === null) return;
    const res = await client.call('supplier_price_list', { workspaceId });
    if (!isErr(res.body)) {
      const rows = (res.body as { current?: unknown }).current;
      setCurrent(Array.isArray(rows) ? (rows as PriceRow[]) : []);
    }
  }, [client, workspaceId]);
  // `prices` changes after every write the parent reloads, so today's view follows it.
  useEffect(() => {
    void loadCurrent();
  }, [loadCurrent, prices]);

  const needle = search.trim().toLocaleLowerCase();
  const matches = (p: PriceRow) =>
    needle === '' ||
    (contacts.get(p.supplierContactId) ?? '').toLocaleLowerCase().includes(needle) ||
    itemName(p.itemId).toLocaleLowerCase().includes(needle) ||
    (p.supplierSku ?? '').toLocaleLowerCase().includes(needle);
  const shownPrices = prices.filter(matches);
  const shownCurrent = current.filter(matches);

  const [supplierId, setSupplierId] = useState('');
  const [itemId, setItemId] = useState('');
  const [sku, setSku] = useState('');
  const [price, setPrice] = useState('');
  const [currency, setCurrency] = useState('CHF');
  const [validFrom, setValidFrom] = useState('');
  const [validTo, setValidTo] = useState('');
  const [minQty, setMinQty] = useState('');
  const [leadTime, setLeadTime] = useState('');

  const add = async () => {
    if (supplierId === '' || itemId === '' || price === '' || validFrom === '') return;
    const priceRappen = Math.round(Number.parseFloat(price.replace(',', '.')) * 100);
    const leadTimeDays = leadTime === '' ? undefined : Number.parseInt(leadTime, 10);
    const qty = minQty === '' ? undefined : Number.parseInt(minQty, 10);
    const done = await write('supplier_price_upsert', {
      supplierContactId: supplierId,
      itemId,
      priceRappen,
      currency,
      validFrom,
      ...(sku.trim() !== '' ? { supplierSku: sku.trim() } : {}),
      ...(leadTimeDays !== undefined && Number.isInteger(leadTimeDays) ? { leadTimeDays } : {}),
      // Sent only while their settings are on, so the default form sends what it always sent.
      ...(breaksOn && qty !== undefined && Number.isInteger(qty) ? { minQty: qty } : {}),
      ...(endsOn && validTo !== '' ? { validTo } : {}),
      idempotencyKey: newKey(),
    });
    if (done !== null) {
      setPrice('');
      setSku('');
      setValidFrom('');
      setValidTo('');
      setMinQty('');
      setLeadTime('');
    }
  };

  // The supplier order of each item, as today's rows show it (rank first, then the engine's order).
  const orderOf = useMemo(() => {
    const m = new Map<string, string[]>();
    for (const c of current) {
      const list = m.get(c.itemId) ?? [];
      if (!list.includes(c.supplierContactId)) list.push(c.supplierContactId);
      m.set(c.itemId, list);
    }
    return m;
  }, [current]);
  const move = (row: PriceRow, by: -1 | 1) => {
    const order = [...(orderOf.get(row.itemId) ?? [])];
    const i = order.indexOf(row.supplierContactId);
    const j = i + by;
    if (i < 0 || j < 0 || j >= order.length) return;
    [order[i], order[j]] = [order[j] as string, order[i] as string];
    void write('supplier_price_rank_set', { itemId: row.itemId, supplierContactIds: order, idempotencyKey: newKey() });
  };

  const exportCsv = async () => {
    if (workspaceId === null) return;
    const res = await client.call('supplier_price_export', { workspaceId, scope: 'current' });
    if (!isErr(res.body)) {
      const body = res.body as { filename?: string; csv?: string };
      if (typeof body.csv === 'string') downloadCsv(body.filename ?? 'lieferantenpreise.csv', body.csv);
    }
  };

  const supplierCol: DataTableColumn<PriceRow> = { key: 'supplier', header: t('po.field.supplier'), render: (p) => contacts.get(p.supplierContactId) ?? p.supplierContactId };
  const itemCol: DataTableColumn<PriceRow> = { key: 'item', header: t('po.field.item'), render: (p) => itemName(p.itemId) };
  const skuCol: DataTableColumn<PriceRow> = { key: 'sku', header: t('sup.field.sku'), render: (p) => p.supplierSku ?? '' };
  const priceCol: DataTableColumn<PriceRow> = { key: 'price', header: t('po.field.price'), numeric: true, render: (p) => formatMoney(p.priceRappen, p.currency) };
  const extra: DataTableColumn<PriceRow>[] = [
    ...(breaksOn ? [{ key: 'minQty', header: t('sup.field.minQty'), numeric: true, render: (p: PriceRow) => (p.minQty !== undefined && p.minQty > 1 ? p.minQty : '') }] : []),
    ...(endsOn ? [{ key: 'validTo', header: t('sup.field.validTo'), render: (p: PriceRow) => (p.validTo ? formatDate(p.validTo) : '') }] : []),
  ];

  const currentColumns: DataTableColumn<PriceRow>[] = [
    itemCol,
    supplierCol,
    skuCol,
    priceCol,
    { key: 'leadTime', header: t('po.field.leadTime'), numeric: true, render: (p) => p.leadTimeDays ?? '' },
    ...(canWrite
      ? [
          {
            key: 'rank',
            header: t('sup.field.rank'),
            render: (p: PriceRow) => {
              const order = orderOf.get(p.itemId) ?? [];
              if (order.length < 2) return '';
              const i = order.indexOf(p.supplierContactId);
              return (
                <span className="sup-rank">
                  {i > 0 && <IconButton icon="sort" small name={t('sup.prices.up')} context={itemName(p.itemId)} onClick={() => move(p, -1)} />}
                  {i < order.length - 1 && <IconButton icon="sort" small name={t('sup.prices.down')} context={itemName(p.itemId)} onClick={() => move(p, 1)} />}
                </span>
              );
            },
          },
        ]
      : []),
  ];

  const historyColumns: DataTableColumn<PriceRow>[] = [
    supplierCol,
    itemCol,
    skuCol,
    priceCol,
    ...extra,
    { key: 'validFrom', header: t('po.field.validFrom'), render: (p) => formatDate(p.validFrom) },
    { key: 'leadTime', header: t('po.field.leadTime'), numeric: true, render: (p) => p.leadTimeDays ?? '' },
    { key: 'source', header: t('sup.field.source'), render: (p) => t(`sup.source.${p.source ?? 'manual'}`) },
  ];

  return (
    <>
      {canWrite && (
        <form
          id="sup-price-add"
          className="form-line"
          aria-label={t('po.action.addPrice')}
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <Select
            ariaLabel={t('po.field.supplier')}
            value={supplierId}
            onChange={setSupplierId}
            options={[
              { value: '', label: t('po.field.supplierPick') },
              ...[...contacts.entries()].map(([id, name]) => ({ value: id, label: name })),
            ]}
          />
          <Select
            ariaLabel={t('po.field.item')}
            value={itemId}
            onChange={setItemId}
            options={[
              { value: '', label: t('po.field.item') },
              ...items.map((i) => ({ value: i.id, label: i.name })),
            ]}
          />
          <input className="field" type="text" aria-label={t('sup.field.sku')} placeholder={t('sup.field.sku')} value={sku} onChange={(e) => setSku(e.target.value)} />
          <input className="field" type="text" inputMode="decimal" aria-label={t('po.field.price')} placeholder="90.00" value={price} onChange={(e) => setPrice(e.target.value)} />
          <Select ariaLabel={t('sup.field.currency')} value={currency} onChange={setCurrency} options={CURRENCIES.map((c) => ({ value: c, label: c }))} />
          <input className="field" type="date" aria-label={t('po.field.validFrom')} value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />
          {endsOn && <input className="field" type="date" aria-label={t('sup.field.validTo')} value={validTo} onChange={(e) => setValidTo(e.target.value)} />}
          {breaksOn && <input className="field" type="number" min="1" aria-label={t('sup.field.minQty')} placeholder={t('sup.field.minQty')} value={minQty} onChange={(e) => setMinQty(e.target.value)} />}
          <input className="field" type="number" min="0" aria-label={t('po.field.leadTime')} value={leadTime} onChange={(e) => setLeadTime(e.target.value)} />
          <button type="submit" className="btn btn--secondary">
            {t('po.action.addPrice')}
          </button>
        </form>
      )}
      <div className="sup-toolbar">
        {searchBar}
        <IconButton icon="download" name={t('sup.prices.export')} context={t('po.tab.prices')} onClick={() => void exportCsv()} />
        {canWrite && importOn && <CsvImport verb="supplier_price_import" label={t('sup.prices.import')} onDone={() => void loadCurrent()} />}
      </div>
      <DataTable columns={currentColumns} rows={shownCurrent} rowKey={(p) => `cur-${p.id}`} caption={t('sup.prices.today')} loading={loading} emptyState={<EmptyState title={t('po.emptyPrices')} action={emptyAction} />} />
      <DataTable columns={historyColumns} rows={shownPrices} rowKey={(p) => p.id} caption={t('sup.prices.history')} loading={loading} emptyState={<EmptyState title={t('po.emptyPrices')} action={emptyAction} />} />
    </>
  );
}
