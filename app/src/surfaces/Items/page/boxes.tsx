/**
 * WHAT THE BOXES OF THE FIRST PAGE SAY, each from one read of the engine. A box without a figure says one line; a read that
 * failed says so with «Erneut»; until it is in, the box keeps its place and says nothing.
 */
import { useMemo, type ReactNode } from 'react';

import { formatDate, formatMoney, useI18n, type I18n } from '../../../i18n';
import { bookToday } from '../../../lib/bookDay';
import { usePref } from '../../../lib/prefs';
import { useSetting } from '../../../lib/useSetting';
import { ErrorBanner, Skeleton } from '../../../components/states';
import { supplierPriceText } from '../../Purchasing/supplierPriceText';
import { milliToQtyInput, type Item } from '../model';
import { heldUntil } from './einkauf/model';
import { quantity, unitWord } from './itemFields';
import { readItemStock } from './lager/model';
import { noStandard, perUnit, sharesOn, soldShare, withoutCost, worthText } from './figures/words';
import type { Figures } from './figures/useFigures';
import { columnOf, payersOf } from './preise/model';
import { usePreise, useSheet } from './preise/usePreise';
import { nameOf, sharesOf } from './preise/words';
import { namesOf } from './useItemFacts';
import { rows, useRead, type Read } from './useRead';

export interface FactsProps {
  workspaceId: string;
  item: Item;
  baseCurrency: string;
  seesCosts: boolean;
  /** The engine's price and cost of one main unit today. */
  figures: Figures;
}

const EMPTY: ReadonlyMap<string, string> = new Map();
const amount = (minor: number, currency: string): string => formatMoney(minor, currency).slice(currency.length + 1);
const milli = (n: number): string => {
  const [whole, part] = milliToQtyInput(Math.abs(n)).split('.');
  return `${n < 0 ? '−' : ''}${quantity(Number(whole))}${part === undefined ? '' : `.${part}`}`;
};

export interface Cell {
  key: string;
  head: string;
  /** A figure stands at the right. */
  num?: boolean;
}

/** The small table of a box: rows of 32 px, the first column takes the room that is left. */
export function BoxTable({ label, cells, lines }: { label: string; cells: readonly Cell[]; lines: readonly { key: string; at: readonly ReactNode[] }[] }) {
  return (
    <table className="ibx-table" aria-label={label}>
      <thead>
        <tr>
          {cells.map((c) => (
            <th key={c.key} scope="col" data-num={c.num === true || undefined}>
              {c.head}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {lines.map((l) => (
          <tr key={l.key}>
            {l.at.map((v, i) => (
              <td key={cells[i]!.key} data-num={cells[i]!.num === true || undefined}>
                {v}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export const None = ({ children }: { children: ReactNode }) => <p className="ibx-none">{children}</p>;

/** The states every read shares; `children` draws the answer. */
function From<T>({ read, again, children }: { read: Read<T>; again: () => void; children: (value: T) => ReactNode }) {
  const { t } = useI18n();
  if (read.at === 'wait') return <Skeleton rows={2} />;
  if (read.at === 'denied') return <None>{t('itemPage.denied')}</None>;
  if (read.at === 'error') return <ErrorBanner error={read.error} onRetry={again} context="read" />;
  return (
    <>
      {read.stale === null ? null : <ErrorBanner error={read.stale} onRetry={again} context="read" />}
      {children(read.value)}
    </>
  );
}

// --- Lager -------------------------------------------------------------------------------------------------------

/** Read as of today, like the tab «Lager»: goods booked for a later day are not here yet. */
const inStock = (body: Record<string, unknown>) => {
  const { onHand, places } = readItemStock(body);
  return { onHand, places: places.filter((p) => p.onHand !== 0) };
};
const housesOf = (body: Record<string, unknown>): ReadonlyMap<string, string> => new Map(rows<{ id: string; name: string }>(body.warehouses).map((w) => [w.id, w.name]));

export function StockFacts({ workspaceId, item, level }: FactsProps & { level: number }) {
  const { t } = useI18n();
  const { read, again } = useRead('item_stock', { workspaceId, itemId: item.id, on: bookToday() }, inStock);
  const { read: houses, again: askHouses } = useRead('warehouse_list', { workspaceId }, housesOf);
  const unit = unitWord(t, item.unit);
  if (read.at === 'ok' && houses.at !== 'ok') return <From read={houses} again={askHouses}>{() => null}</From>;
  const names = houses.at === 'ok' ? houses.value : EMPTY;
  // A place outside every warehouse goes by its own name, here as on the tab «Lager».
  const houseOf = (p: { warehouseId: string | null; name: string }): string => (p.warehouseId === null ? undefined : names.get(p.warehouseId)) ?? p.name;
  return (
    <From read={read} again={again}>
      {({ onHand, places }) => {
        const at = new Map<string, { name: string; qty: number }>();
        // Places outside every warehouse first, each on its own; then one figure per warehouse.
        for (const p of [...places.filter((p) => p.warehouseId === null), ...places.filter((p) => p.warehouseId !== null)]) {
          const key = p.warehouseId ?? p.locationId;
          at.set(key, { name: houseOf(p), qty: (at.get(key)?.qty ?? 0) + p.onHand });
        }
        return (
        <>
          <dl className="ibx-figures">
            <div>
              <dt>{t('itemPage.stock.onHand')}</dt>
              <dd>
                <strong>{quantity(onHand)}</strong> {unit}
              </dd>
              {at.size < 2 || (level >= 2 && places.length > 0) ? null : <dd className="ibx-sub">{[...at.values()].map(({ name, qty }) => `${name} ${quantity(qty)}`).join(' · ')}</dd>}
            </div>
          </dl>
          {level < 2 || places.length === 0 ? null : (
            <BoxTable
              label={t('itemPage.stock.places')}
              cells={[
                { key: 'place', head: t('itemPage.stock.place') },
                { key: 'qty', head: t('itemPage.stock.onHand'), num: true },
              ]}
              lines={places.map((p) => ({ key: p.locationId, at: [houseOf(p) === p.name ? p.name : `${houseOf(p)}, ${p.name}`, `${quantity(p.onHand)} ${unit}`.trim()] }))}
            />
          )}
        </>
        );
      }}
    </From>
  );
}

// --- Einkauf ----------------------------------------------------------------------------------------------------

interface SupplierPrice {
  id: string;
  supplierContactId: string;
  priceRappen: number;
  currency: string;
  validFrom: string;
  validTo: string | null;
  minQty: number;
  rank: number | null;
  /** The unit the price and its quantity are for; none is the item's main unit. */
  purchaseUnit?: string | null;
  purchaseFactor?: number | null;
}
interface SupplierPrices {
  at: string;
  current: SupplierPrice[];
  prices: SupplierPrice[];
}
const supplierPrices = (body: Record<string, unknown>): SupplierPrices => ({ at: String(body.at ?? ''), current: rows(body.current), prices: rows(body.prices) });

/** From how many own units a price holds. */
const fromOf = (row: SupplierPrice): number => (row.minQty > 1 ? row.minQty * Math.max(row.purchaseFactor ?? 1, 1) : 1);

/** One line per supplier: today's price in the order the company buys, then those whose price does not apply today. */
function supplierLines({ at, current, prices }: SupplierPrices, t: I18n['t'], unit: string): { row: SupplierPrice; state: string; off: '' | 'later' | 'over' }[] {
  // Rank 1 is the main supplier, also when their price has run out: the next one is not promoted by that.
  const first = current.find((c) => c.rank === 1);
  const lines = current.map((row) => ({ row, state: t(row === first ? 'itemPage.buy.main' : 'itemPage.buy.valid'), off: '' as '' | 'later' | 'over' }));
  const others = new Map<string, SupplierPrice[]>();
  for (const p of prices) if (!current.some((c) => c.supplierContactId === p.supplierContactId)) others.set(p.supplierContactId, [...(others.get(p.supplierContactId) ?? []), p]);
  for (const own of others.values()) {
    // From a quantity on, or not yet, or no longer: the nearest of them says it.
    const large = own.filter((p) => p.validFrom <= at && (p.validTo === null || p.validTo >= at)).sort((a, b) => fromOf(a) - fromOf(b))[0];
    const next = own.filter((p) => p.validFrom > at).sort((a, b) => a.validFrom.localeCompare(b.validFrom))[0];
    const row = large ?? next ?? own[0]!;
    lines.push({ row, state: large !== undefined ? t('itemPage.from', { from: `${quantity(large.minQty)} ${large.purchaseUnit || unit}`.trim() }) : next !== undefined ? t('itemPage.from', { from: formatDate(next.validFrom) }) : t('itemPage.buy.expired'), off: large !== undefined || next !== undefined ? 'later' : 'over' });
  }
  return lines;
}

/** Without the right to see costs the box names the main supplier and asks for no price list: an answer nobody may see is not fetched. */
export function MainSupplier({ name }: { name: string }) {
  const { t } = useI18n();
  return <BoxTable label={t('itemPage.buy.table')} cells={[{ key: 'who', head: t('itemPage.buy.supplier') }, { key: 'state', head: t('itemPage.buy.state') }]} lines={[{ key: 'main', at: [name, t('itemPage.buy.main')] }]} />;
}

export function SupplierFacts({ workspaceId, item, baseCurrency }: FactsProps) {
  const { t } = useI18n();
  const ends = useSetting(workspaceId, 'purchasing.price_valid_to') === 'on';
  const { read, again } = useRead('supplier_price_list', { workspaceId, itemId: item.id }, supplierPrices);
  const names = useRead('list_contacts', read.at === 'ok' && read.value.prices.length > 0 ? { workspaceId } : null, namesOf).read;
  const unit = unitWord(t, item.unit);
  const known = names.at === 'ok' ? names.value : EMPTY;
  return (
    <From read={read} again={again}>
      {(value) => {
        const lines = supplierLines({ ...value, prices: heldUntil(value.prices, ends), current: heldUntil(value.current, ends) }, t, unit);
        if (lines.length === 0) return <None>{t('itemPage.buy.none')}</None>;
        if (names.at === 'wait') return null;
        const bought = lines.some((l) => Boolean(l.row.purchaseUnit));
        const plain = !bought && lines.every((l) => l.row.currency === baseCurrency);
        // A price per carton stands beside one per piece only where each says what it is for.
        const priceOf = (row: SupplierPrice): string => {
          if (plain) return amount(row.priceRappen, row.currency);
          if (row.purchaseUnit) return supplierPriceText(row);
          const money = formatMoney(row.priceRappen, row.currency);
          return bought && unit !== '' ? t('itemPage.per', { amount: money, unit }) : money;
        };
        return (
          <BoxTable
            label={t('itemPage.buy.table')}
            cells={[
              { key: 'who', head: t('itemPage.buy.supplier') },
              { key: 'price', head: bought ? t('itemPage.price') : perHead(t, plain ? baseCurrency : '', unit), num: true },
              { key: 'state', head: t('itemPage.buy.state') },
            ]}
            lines={lines.map(({ row, state, off }) => ({
              key: row.supplierContactId,
              at: [known.get(row.supplierContactId) ?? t('itemPage.buy.unknown'), priceOf(row), off === '' ? state : <span className={off === 'over' ? 'ibx-warn' : 'ibx-off'}>{state}</span>],
            }))}
          />
        );
      }}
    </From>
  );
}

/** «CHF je m»: the amounts of a column stand without their currency when it is the same for all. */
const perHead = (t: I18n['t'], currency: string, unit: string): string => (unit === '' ? currency || t('itemPage.price') : t('itemPage.per', { amount: currency, unit }).trim());

// --- Preise -----------------------------------------------------------------------------------------------------

/** A box shows the prices of this many; it says how many it left out. */
const PAYERS = 40;

/** What one unit costs today: for everybody, and for each segment and customer with a price of their own. Every price is the engine's answer, as on the tab. */
export function PriceFacts({ item, seesCosts, baseCurrency, figures: { unitPrice, cost: costRead, again: askFigures } }: FactsProps) {
  const { t } = useI18n();
  const [marginView = 'margin'] = usePref<string>('items.margin_view');
  const currency = item.currency ?? baseCurrency;
  const { data, loading, error, reload } = usePreise(item.id);
  const payers = useMemo(() => (data === null ? [] : payersOf(data.rules.filter((r) => (r.from === null || r.from <= data.today) && (r.minQtyMilli ?? 0) <= 1000), data.today)), [data]);
  // What everybody pays says the item's round of figures, the first payer; the others are asked here.
  const others = useMemo(() => payers.slice(1, PAYERS).map((p) => columnOf(p, data?.today ?? null)), [payers, data]);
  const sheet = useSheet(item.id, others);
  const unit = unitWord(t, item.unit);
  // No price stands beside one that is read again, or that could not be.
  if (error?.error === 'permission_denied' || unitPrice.at === 'denied') return <None>{t('itemPage.denied')}</None>;
  if (error !== null) return <ErrorBanner error={error} onRetry={reload} context="read" />;
  if (unitPrice.at === 'error') return <ErrorBanner error={unitPrice.error} onRetry={askFigures} context="read" />;
  if (sheet.error !== null) return <ErrorBanner error={sheet.error} onRetry={sheet.again} context="read" />;
  if (data === null || loading || sheet.cells === null || sheet.reading || unitPrice.at === 'wait' || (seesCosts && costRead.at === 'wait')) return <Skeleton rows={2} />;
  const prices = [unitPrice.value, ...sheet.cells.map((c) => (c.priceMinor === undefined || c.currency === undefined ? null : { minor: c.priceMinor, currency: c.currency }))];
  const cost = seesCosts && costRead.at === 'ok' ? costRead.value : null;
  const unpriced = item.defaultUnitPriceMinor === 0 && item.status === 'draft' && data.rules.every((r) => r.origin === 'item');
  if (unpriced) return <None>{t('itemPage.sell.noPrice')}</None>;
  // The person's «Marge», «Zuschlag» or both, as on the item's other figures.
  const shares = cost === null ? [] : sharesOf(marginView);
  const left = payers.length - Math.min(payers.length, PAYERS);
  return (
    <>
      {seesCosts && costRead.at === 'error' ? <ErrorBanner error={costRead.error} onRetry={askFigures} context="read" /> : null}
      <BoxTable
        label={t('itemPage.sell.table')}
        cells={[{ key: 'who', head: t('itemPage.sell.who') }, { key: 'price', head: perHead(t, currency, unit), num: true }, ...shares.map((s) => ({ key: s, head: t(s === 'markup' ? 'itemPage.sell.markup' : 'item.figures.margin'), num: true }))]}
        lines={payers.slice(0, PAYERS).map((p, i) => {
          const price = prices[i] ?? null;
          return {
            key: p.key,
            at: [
              p.segment !== undefined ? t('itemPage.sell.group', { name: p.segment }) : p.contactId === undefined ? t('itemPage.sell.all') : nameOf(t, data, p.contactId),
              price === null ? '–' : price.currency === currency ? amount(price.minor, price.currency) : formatMoney(price.minor, price.currency),
              ...sharesOn(price, cost, marginView).map((x) => x.text),
            ],
          };
        })}
      />
      {left > 0 ? <p className="ibx-none">{t('itemPage.sell.more', { count: left })}</p> : null}
    </>
  );
}

// --- Verkauf ----------------------------------------------------------------------------------------------------

interface Sales {
  from: string | null;
  to: string;
  costsVisible: boolean;
  quantityMilli: number | null;
  money: { currency: string; netMinor: number; marginMinor?: number | null; marginBp: number | null; uncostedLines?: number }[];
}
const sales = (body: Record<string, unknown>): Sales => {
  const one = rows<{ quantityMilli: number; byCurrency: Sales['money'] }>(body.items)[0];
  const period = body.period as { from: string | null; to: string };
  return { from: period.from, to: period.to, costsVisible: body.costsVisible !== false, quantityMilli: one?.quantityMilli ?? null, money: one?.byCurrency ?? [] };
};

/** The margin in percent; in money where more was credited than sold and a share would say nothing, but only with a cost on every line: else that sum is of a part and the margin is not known (null). */
const shareOf = (m: Sales['money'][number]): string | null => soldShare(m.marginBp) ?? (typeof m.marginMinor === 'number' && m.uncostedLines === 0 ? formatMoney(m.marginMinor, m.currency) : null);

function periodWord({ from, to }: Sales, t: I18n['t']): string {
  if (from === null) return t('itemPage.sales.ever');
  return from.endsWith('-01-01') && from.slice(0, 4) === to.slice(0, 4) ? to.slice(0, 4) : t('itemPage.sales.since', { from: formatDate(from) });
}

export function SalesFacts({ workspaceId, item, seesCosts }: FactsProps) {
  const { t } = useI18n();
  const [period] = usePref<string>('items.stats_period');
  const { read, again } = useRead('item_sales_summary', { workspaceId, itemId: item.id, period }, sales);
  if (read.at === 'denied') return <None>{t('item.figures.denied')}</None>;
  return (
    <From read={read} again={again}>
      {(v) => {
        const when = periodWord(v, t);
        if (v.quantityMilli === null) return <None>{v.from === null ? t('itemPage.sales.never') : t('itemPage.sales.none', { when })}</None>;
        const many = v.money.length > 1;
        const seen = seesCosts && v.costsVisible;
        const left = seen ? v.money.reduce((n, m) => n + (m.uncostedLines ?? 0), 0) : 0;
        return (
          <>
            <BoxTable
              label={t('itemPage.sales.table')}
              cells={[
                { key: 'what', head: '' },
                { key: 'sum', head: when, num: true },
              ]}
              lines={[
                { key: 'qty', at: [t('item.figures.quantity'), `${milli(v.quantityMilli)} ${unitWord(t, item.unit)}`.trim()] },
                ...v.money.map((m) => ({ key: `net-${m.currency}`, at: [t('item.figures.turnover'), formatMoney(m.netMinor, m.currency)] })),
                // Unknown is said, never drawn as a figure: the lines sold carry no cost.
                ...(seen ? v.money.map((m) => ({ key: `margin-${m.currency}`, at: [many ? `${t('item.figures.margin')} ${m.currency}` : t('item.figures.margin'), shareOf(m) ?? t('itemPage.unknown')] })) : []),
              ]}
            />
            {left === 0 ? null : <p className="ibx-none ibx-off">{t(left === 1 ? 'itemVerkauf.leftOne' : 'itemVerkauf.left', { n: String(left) })}</p>}
          </>
        );
      }}
    </From>
  );
}

// --- Kosten -----------------------------------------------------------------------------------------------------

export function CostFacts({ item, figures: { cost: costRead, worth: worthRead, currency, again } }: FactsProps) {
  const { t } = useI18n();
  const lost = [costRead, worthRead].find((r) => r.at === 'error');
  if (lost?.at === 'error') return <ErrorBanner error={lost.error} onRetry={again} context="read" />;
  if ([costRead, worthRead].some((r) => r.at === 'denied')) return <None>{t('itemPage.denied')}</None>;
  if (costRead.at !== 'ok' || worthRead.at !== 'ok') return <Skeleton rows={2} />;
  const [cost, worth] = [costRead.value, worthRead.value];
  const unit = unitWord(t, item.unit);
  if (cost === null && (worth === null || worth.qty === 0)) return <None>{t(worth === null ? 'itemPage.cost.none' : 'itemPage.cost.empty')}</None>;
  const left = worth === null ? 0 : withoutCost(worth);
  return (
    <>
      <dl className="ibx-facts">
        {cost === null ? null : (
          <div>
            <dt>{t(cost.from === 'typed' ? 'itemPage.field.cost.typed_cost' : 'itemPage.cost.unit')}</dt>
            <dd>
              {perUnit(t, formatMoney(cost.minor, cost.currency), unit)}
              {cost.from === 'last' ? ` ${t('itemPage.cost.last')}` : ''}
            </dd>
          </div>
        )}
        {worth === null || worth.qty === 0 ? null : (
          <div>
            <dt>{t('itemPage.cost.value')}</dt>
            <dd>{worthText(worth, currency.at === 'ok' ? currency.value : '')}</dd>
          </div>
        )}
      </dl>
      {worth === null || !noStandard(worth) ? null : <p className="ibx-none ibx-off">{t('itemPage.cost.noStandard')}</p>}
      {left === 0 ? null : <p className="ibx-none ibx-off">{t('itemPage.cost.uncosted', { qty: `${quantity(left)} ${unit}`.trim() })}</p>}
    </>
  );
}
