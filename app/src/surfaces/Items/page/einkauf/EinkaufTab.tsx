/**
 * The tab «Einkauf» of the item page (slice P3, D324; frame: docs/ux/artikel-lager-einkauf-frame.md): who sells the item, side
 * by side, and in the opened row that supplier's prices in time, the orders and when the goods came. Purchase prices are
 * costs: without the right to see them (`read_books`) nothing is asked and nothing is shown.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { ErrorBanner, PermissionDenied, Skeleton, refusalText, useSkeletonHold } from '../../../../components/states';
import { SignedAmount } from '../../../../components/SignedAmount';
import { useTableList, type TableColumn } from '../../../../components/TableList';
import { formatDate, useT } from '../../../../i18n';
import { purchaseOrderHref } from '../../../../lib/addresses';
import { CAP, useCan } from '../../../../lib/capabilities';
import { useWorkspaceId } from '../../../../app/workspace';
import { formatUnitPriceMicro } from '../../../../lib/decimalInput';
import { useSetting } from '../../../../lib/useSetting';
import { InRoom, useHome, useItemRoom, useRests, useWrite } from '../parts/ItemRoom';
import { ItemTable } from '../parts/ItemTable';
import { Locked } from '../parts/Locked';
import { qtyWith, unitWord } from '../parts/qty';
import { useTight } from '../parts/TabRoom';
import { Two } from '../parts/Two';
import { useCosts } from '../parts/useCosts';
import { refused } from '../parts/useCall';
import { AddPrice, type Stored } from './AddPrice';
import { MICRO, rankedNow, type DatedPrice, type OrderRow, type Price, type Supplier } from './model';
import { useEinkauf, useSuppliersNow } from './useEinkauf';
import { useOrders } from './useOrders';
import './EinkaufTab.css';

export interface EinkaufProps {
  itemId: string;
  /** The item's own unit, as the item keeps it. */
  unit: string | null;
}

/** So long a price just stored is marked: afterwards its row is one like the others. */
const FRESH_MS = 3000;

/** One page per item. */
export function EinkaufTab(props: EinkaufProps) {
  return (
    <InRoom id={props.itemId}>
      <Page key={`${useWorkspaceId()}:${props.itemId}`} {...props} />
    </InRoom>
  );
}

function Page({ itemId, unit: code }: EinkaufProps) {
  const t = useT();
  const costs = useCosts();
  const canWrite = useCan(CAP.manageMasterData);
  const { data, reading: loading, error, again } = useEinkauf(itemId, costs.see === 'yes');
  const { card } = useItemRoom();
  const [adding, setAdding] = useState(false);
  const [stored, setStored] = useState<Stored | null>(null);
  // Stored, and the list not read again since: a lost read must not say that nothing changed.
  const [kept, setKept] = useState(false);
  useEffect(() => {
    if (data !== null && error === null) setKept(false);
  }, [data, error]);
  const busy = useRests();
  const door = useRef<HTMLButtonElement>(null);
  // Closed, the form gives the focus back to the button that opened it.
  const was = useRef(false);
  useEffect(() => {
    if (was.current && !adding) door.current?.focus({ preventScroll: true });
    was.current = adding;
  }, [adding]);
  useEffect(() => {
    if (stored === null) return undefined;
    const timer = setTimeout(() => setStored(null), FRESH_MS);
    return () => clearTimeout(timer);
  }, [stored]);
  const waiting = useSkeletonHold(costs.error === null && costs.see !== 'no' && data === null && error === null);
  if (costs.error !== null) return <ErrorBanner error={costs.error} context="read" onRetry={costs.reload} />;
  if (costs.see === 'no') return <PermissionDenied />;
  const lost = error === null ? null : <ErrorBanner error={error} message={kept ? t('itemEinkauf.kept') : undefined} context="read" onRetry={again} />;
  if (error !== null && data === null) return error.error === 'permission_denied' ? <PermissionDenied /> : lost;
  if (data === null || waiting) return <Skeleton rows={6} />;
  const unit = code === null ? '' : unitWord(t, code);
  return (
    <>
      {lost}
      <section ref={card} tabIndex={-1} className="ip-card" aria-label={t('itemEinkauf.suppliers')} aria-busy={loading}>
        <div className="ip-card__head">
          <h2>{t('itemEinkauf.suppliers')}</h2>
          {!canWrite ? (
            <Locked act={t('itemEinkauf.add')} tall />
          ) : adding ? null : (
            <button ref={door} type="button" className="btn btn--secondary" disabled={busy} onClick={() => setAdding(true)}>
              {t('itemEinkauf.add')}
            </button>
          )}
        </div>
        {adding && canWrite ? (
          <AddPrice
            itemId={itemId}
            suppliers={data}
            unit={unit}
            onClose={() => setAdding(false)}
            onStored={(what) => {
              setStored(what);
              setKept(true);
            }}
          />
        ) : null}
        {data.length === 0 ? (
          error === null ? <p className="ip-empty">{t('itemEinkauf.empty')}</p> : null
        ) : (
          <Suppliers itemId={itemId} suppliers={data} unit={unit} stored={stored} />
        )}
      </section>
    </>
  );
}

export default EinkaufTab;

/** What a price is for. When one of them is for a pack, the head says «Preis» and each row says its own. */
const priceHead = (t: ReturnType<typeof useT>, per: string): string => (per === '' ? t('itemEinkauf.col.price') : t('itemEinkauf.col.priceFor', { unit: per }));
/** A price finer than a Rappen, looking like every other amount. */
const Micro = ({ micro, currency }: { micro: number; currency: string }) => (
  <span className="money t-money">
    <span className="money__cur">{currency}</span> {formatUnitPriceMicro(micro)}
  </span>
);
/** A price and what it is for: «für 25 m», «für 1 m». Only where one of them is for a pack. */
function PriceCell({ price, unit }: { price: Price; unit: string }) {
  const t = useT();
  return (
    <span className="ip-whole">
      <SignedAmount minor={price.minor} currency={price.currency} plus={false} spaced />
      <span className="einkauf-main"> {t('itemEinkauf.forPack', { n: qtyWith(price.pack?.factor ?? 1, unit) })}</span>
    </span>
  );
}
/** The columns of a price: as it was agreed and, when that was for a pack, beside it what one own unit comes to. */
function priceColumns<Row extends { price: Price | null }>(t: ReturnType<typeof useT>, unit: string, rows: readonly Row[]): TableColumn<Row>[] {
  if (rows.every((r) => r.price === null || r.price.pack === null)) return [{ key: 'price', header: priceHead(t, unit), kind: 'amount', value: (r) => r.price }];
  return [
    { key: 'price', header: t('itemEinkauf.col.price'), kind: 'number', value: (r) => r.price?.minor ?? null, render: (r) => (r.price === null ? null : <PriceCell price={r.price} unit={unit} />) },
    { key: 'each', header: t('itemEinkauf.per', { unit: unit === '' ? t('item.unit.piece') : unit }), kind: 'number', value: (r) => r.price?.each ?? null, render: (r) => (r.price === null ? null : <Micro micro={r.price.each} currency={r.price.currency} />) },
  ];
}
const supplierKey = (s: Supplier): string => s.id;

function Suppliers({ itemId, suppliers, unit, stored }: { itemId: string; suppliers: Supplier[]; unit: string; stored: Stored | null }) {
  const t = useT();
  const canWrite = useCan(CAP.manageMasterData);
  const [open, setOpen] = useState<string | null>(stored?.supplierId ?? suppliers[0]?.id ?? null);
  // A price just stored is seen as its row: its supplier opens.
  useEffect(() => {
    if (stored !== null) setOpen(stored.supplierId);
  }, [stored]);
  const columns = useMemo<TableColumn<Supplier>[]>(
    () => [
      {
        key: 'name',
        header: t('itemEinkauf.col.supplier'),
        name: true,
        render: (s) => (
          <>
            {s.name}
            {s.main ? <span className="einkauf-main"> {t('itemEinkauf.main')}</span> : null}
          </>
        ),
      },
      ...priceColumns(t, unit, suppliers),
      { key: 'leadDays', header: t('itemEinkauf.col.lead'), kind: 'number', render: (s) =>
          s.leadDays === null ? null : (
            <>
              {t(s.leadDays === 1 ? 'itemEinkauf.day' : 'itemEinkauf.days', { n: String(s.leadDays) })} <span className="einkauf-main">{t('itemEinkauf.agreed')}</span>
            </>
          ) },
      { key: 'state', header: t('itemEinkauf.col.state'), kind: 'category', value: (s) => t(`itemEinkauf.state.${s.state}`, { n: qtyWith(s.fromQty ?? 0, unit) }) },
    ],
    [t, unit, suppliers],
  );
  const list = useTableList<Supplier>({ id: 'item-einkauf-suppliers', name: t('itemEinkauf.suppliers'), columns, rows: suppliers, rowKey: supplierKey, loads: 'all' });
  return (
    <ItemTable
      list={list}
      rowKey={supplierKey}
      caption={t('itemEinkauf.suppliers')}
      expand={{
        render: (s) => <Opened itemId={itemId} supplier={s} unit={unit} fresh={stored?.priceId ?? ''} act={s.main || !s.listed ? null : !canWrite ? <div className="einkauf-act"><Locked act={t('itemEinkauf.makeMain')} /></div> : <MakeMain itemId={itemId} supplier={s} />} />,
        label: (s) => s.name,
        openKey: open,
        onOpenChange: setOpen,
      }}
    />
  );
}

const priceKey = (p: DatedPrice): string => p.key;
const orderKey = (o: OrderRow): string => o.key;

function Opened({ itemId, supplier, unit, fresh, act }: { itemId: string; supplier: Supplier; unit: string; fresh: string; act: React.ReactNode }) {
  const t = useT();
  const pack = supplier.price?.pack ?? null;
  const facts = [
    [t('itemEinkauf.col.sku'), supplier.sku],
    [t('itemEinkauf.pack'), pack === null || pack.unit === '' ? null : `${pack.unit}, ${qtyWith(pack.factor, unit)}`],
    [t('itemEinkauf.fact.validTo'), supplier.validTo === null ? null : formatDate(supplier.validTo)],
  ].filter((f): f is [string, string] => f[1] !== null);
  return (
    <div className="einkauf-open">
      {facts.length === 0 ? null : (
        <dl className="einkauf-facts">
          {facts.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="einkauf-tables">
        {supplier.prices.length === 0 ? null : <Prices prices={supplier.prices} name={supplier.name} unit={unit} fresh={fresh} />}
        {supplier.orders.length === 0 ? null : <Orders itemId={itemId} supplier={supplier} unit={unit} />}
      </div>
      {act}
    </div>
  );
}

/** `fresh`: the price just stored, tinted for a moment. */
function Prices({ prices: all, name, unit, fresh }: { prices: DatedPrice[]; name: string; unit: string; fresh: string }) {
  const t = useT();
  // The newest first, like the orders below: what holds today is what a buyer looks for.
  const prices = useMemo(() => [...all].sort((a, b) => b.from.localeCompare(a.from)), [all]);
  const breaks = prices.some((p) => p.minQty > 1);
  const columns = useMemo<TableColumn<DatedPrice>[]>(
    () => [
      { key: 'from', header: t('itemEinkauf.col.from'), kind: 'date', name: true, render: (p) => formatDate(p.from) },
      { key: 'to', header: t('itemEinkauf.col.to'), kind: 'date', render: (p) => (p.to === null ? '' : formatDate(p.to)) },
      ...(breaks ? [{ key: 'minQty', header: t('itemEinkauf.col.minQty'), kind: 'number', render: (p) => qtyWith(p.minQty, unit) } satisfies TableColumn<DatedPrice>] : []),
      ...priceColumns(t, unit, prices),
    ],
    [t, unit, prices, breaks],
  );
  const list = useTableList<DatedPrice>({ id: 'item-einkauf-prices', name: t('itemEinkauf.prices'), columns, rows: prices, rowKey: priceKey, loads: 'all' });
  return (
    <section className="einkauf-prices">
      <h3>{t('itemEinkauf.prices')}</h3>
      <ItemTable inner list={list} rowKey={priceKey} caption={`${t('itemEinkauf.prices')}, ${name}`} rowClassName={(p) => (fresh !== '' && p.key.startsWith(`${fresh}:`) ? 'einkauf-fresh' : undefined)} />
    </section>
  );
}

/** What one row's price is for, in words: «je Rolle», «je 100 m». */
const perWord = (t: ReturnType<typeof useT>, per: NonNullable<OrderRow['per']>, unit: string): string => t('itemEinkauf.per', { unit: per.n > 1 ? qtyWith(per.n, per.unit ?? unit) : (per.unit ?? unit) });

function Orders({ itemId, supplier, unit }: { itemId: string; supplier: Supplier; unit: string }) {
  const t = useT();
  const many = useSetting(useWorkspaceId(), 'goods_receipts.multi_po') !== false;
  const orders = useOrders(itemId, supplier.id, supplier.orders, many);
  const tight = useTight();
  // Every price in whole Rappen for one of the item's own unit: then the head says it once. Otherwise each row says its own.
  const plain = orders.rows.every((o) => o.per === null && o.price !== null && o.price.micro % MICRO === 0);
  const packs = orders.rows.some((o) => o.packs !== null);
  // Nothing has come yet: no row has days to say.
  const arrived = orders.rows.some((o) => o.days !== null);
  const columns = useMemo<TableColumn<OrderRow>[]>(
    () => [
      { key: 'number', header: t('itemEinkauf.col.order'), name: true, render: (o) => <Two under={tight ? formatDate(o.day) : ''}><Link to={purchaseOrderHref(o.poId)}>{o.number}</Link></Two> },
      ...(tight ? [] : [{ key: 'day', header: t('itemEinkauf.col.ordered'), kind: 'date', render: (o) => formatDate(o.day) } satisfies TableColumn<OrderRow>]),
      {
        key: 'arrived',
        header: t('itemEinkauf.col.arrived'),
        kind: 'date',
        render: (o) => {
          const waits = o.waits === 0 ? '' : t('itemEinkauf.open.waits', { n: o.waits >= o.qty ? '' : ` ${qtyWith(o.waits, unit)}` });
          if (o.arrived === null) {
            if (o.open === null) return null;
            if (tight && o.open.day !== null) return <Two under={t('itemEinkauf.open.due', { day: '' }).trim()}>{formatDate(o.open.day)}</Two>;
            return <span className="einkauf-open-qty">{o.open.day === null ? t('itemEinkauf.open.noDay') : t('itemEinkauf.open.due', { day: formatDate(o.open.day) })}</span>;
          }
          const rest = `${waits}${waits === '' || o.open === null ? '' : ','}${o.open === null ? '' : t('itemEinkauf.open.rest', { n: qtyWith(o.open.qty, unit) })}`;
          return tight ? <Two under={rest.trim()}>{formatDate(o.arrived)}</Two> : <>{formatDate(o.arrived)}{rest === '' ? null : <span className="einkauf-open-qty">{rest}</span>}</>;
        },
      },
      { key: 'qty', header: t('itemEinkauf.col.qty'), kind: 'number', render: (o) => qtyWith(o.qty, unit) },
      ...(packs ? [{ key: 'packs', header: t('itemEinkauf.col.packs'), value: (o) => (o.packs === null ? '' : o.packs.unit === '' ? qtyWith(o.packs.n, '') : `${qtyWith(o.packs.n, '')} × ${o.packs.unit}`) } satisfies TableColumn<OrderRow>] : []),
      plain
        ? { key: 'price', header: priceHead(t, unit), kind: 'amount', value: (o) => (o.price === null ? null : { minor: o.price.micro / MICRO, currency: o.price.currency }) }
        : {
            key: 'price',
            header: t('itemEinkauf.col.price'),
            kind: 'number',
           
            value: (o) => o.price?.micro ?? null,
            render: (o) => o.price === null ? <span className="einkauf-main">{t('states.priceMissing')}</span> : (
              <>
                <Micro micro={o.price.micro} currency={o.price.currency} />
                {o.per === null ? null : <span className="einkauf-main"> {perWord(t, o.per, unit)}</span>}
              </>
            ),
          },
      ...(arrived ? [{ key: 'days', header: t('itemEinkauf.col.days'), kind: 'number' } satisfies TableColumn<OrderRow>] : []),
    ],
    [t, unit, plain, packs, arrived, tight],
  );
  const list = useTableList<OrderRow>({ id: 'item-einkauf-orders', name: t('itemEinkauf.orders'), columns, rows: orders.rows, rowKey: orderKey, loads: orders.loads });
  // Only a framework agreement stands behind the supplier: its call-offs are the orders, and there is none yet.
  if (!orders.loading && orders.error === undefined && orders.rows.length === 0) return null;
  return (
    <section className="einkauf-orders">
      <h3>{t('itemEinkauf.orders')}</h3>
      {orders.error !== undefined ? (
        <ErrorBanner error={orders.error} context="read" onRetry={orders.reload} />
      ) : (
        <>
          {orders.failed === null ? null : <ErrorBanner error={orders.failed} context="read" onRetry={orders.reload} />}
          <ItemTable inner list={list} rowKey={orderKey} loading={orders.loading} skeletonRows={2} caption={`${t('itemEinkauf.orders')}, ${supplier.name}`} />
        </>
      )}
    </section>
  );
}

/** Puts one supplier first; the others keep their order. The way back writes the order that stood before, as long as this one stands. */
function MakeMain({ itemId, supplier }: { itemId: string; supplier: Supplier }) {
  const t = useT();
  const home = useHome();
  const suppliersNow = useSuppliersNow(itemId);
  const write = useWrite();
  return (
    <div className="einkauf-act">
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        disabled={write.rests}
        onClick={() =>
          void write
            .run({
              name: `${supplier.name}, ${t('itemEinkauf.makeMain')}`,
              why: (e) => refusalText(t, e, { own: 'itemEinkauf.errors' }),
              act: async ({ key, send }) => {
                const now = await suppliersNow();
                if ('ok' in now) return { refused: now };
                const first = (order: readonly string[]) => [supplier.id, ...order.filter((id) => id !== supplier.id)];
                let before = rankedNow(now);
                const put = (its: string) => send('supplier_price_rank_set', { itemId, supplierContactIds: first(before), expected: before, idempotencyKey: its });
                let res = await put(key);
                // Another order stands: one without a price here is in it, or somebody chose meanwhile. This one still goes to its head.
                const stands = refused(res) && res.error === 'value_changed' ? (res.changed as { now?: string[] }[] | undefined)?.[0]?.now : undefined;
                if (stands !== undefined) {
                  before = stands;
                  res = await put(crypto.randomUUID());
                }
                if (refused(res)) return { refused: res };
                const next = first(before);
                const back = crypto.randomUUID();
                return {
                  done: {
                    text: t('itemEinkauf.done', { name: supplier.name }),
                    // Only while this order stands: nobody's later choice is taken back with it.
                    undo: async ({ send }) => {
                      const r = await send('supplier_price_rank_set', { itemId, supplierContactIds: before, expected: next, idempotencyKey: back });
                      return refused(r) ? r : null;
                    },
                  },
                };
              },
            })
            .then((ended) => {
              if (ended === 'done') home();
            })
        }
      >
        {t('itemEinkauf.makeMain')}
      </button>
      {write.error === null ? null : (
        <p className="field-error" role="alert">
          {refusalText(t, write.error, { own: 'itemEinkauf.errors' })}
        </p>
      )}
    </div>
  );
}
