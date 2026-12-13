/**
 * THE LAGER PAGE (area 8: D01 and J00 to J06), built to the owner's layout pick of 25.11.2026
 * (`docs/planning/artifacts/ui-pass-2511/areas/lager.js`).
 *
 *  - Layout A «Vier Aufgaben» (the default): one page with the tabs Bestand, Inventur, Bewertung, Lagerorte und
 *    Chargen. An item opens BELOW its row (the shared `DataTable` expand) with its figures, its lots and serial
 *    numbers, its last movements, and the acts Bewegung, Umlagern, Korrigieren.
 *  - Layout C «Lagerorte zuerst»: the location tree on the left with the number of items per node, the chosen
 *    location on the right with Bestand, Bewegungen, Inventur and Bewertung.
 *  - The person setting `inventory.page_layout` picks the layout; it is the first row of the page gear
 *    («Seite zeigen als»), with the stock list's columns (`inventory.columns`) and its zero rows
 *    (`inventory.zero_rows`). Every behaviour a setting with the pick as default (D172).
 *
 * The tab is the query (`/inventory?tab=inventur`), so a reload and a link land on the same tab.
 *
 * THE FIGURES. Quantities are `inventory_balance_by_location`'s; the value of a row and the page head's total are
 * J06's (`inventory_valuation_report` without a method: every item under its own J03 method, the figure a
 * valuation run posts). The page formats integer Rappen, it adds up only the engine's lines.
 *
 * Inventur mounts the J05 count surface and Lagerorte the J00/J01 surfaces embedded, so every verb, refusal and
 * test of theirs holds here unchanged. The engine is the real gate; an act the person may not do is absent.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useWorkspaceId } from '../../app/workspace';
import { useI18n, formatMoney, formatDate } from '../../i18n';
import { usePref } from '../../lib/prefs';
import { useCan, CAP } from '../../lib/capabilities';
import { csvText, downloadCsv } from '../../lib/csv';
import { parseStockQty } from '../../lib/stockInput';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { PageViewMenu } from '../../components/PageViewMenu';
import { Tabs } from '../../components/Tabs';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { DetailDrawer } from '../../components/DetailDrawer';
import { FilterBar } from '../../components/FilterBar';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Status, type StatusKind } from '../../components/Status';
import { IconButton } from '../../components/IconButton';
import { WarnTriangleGlyph } from '../../components/icons';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, useSkeletonHold, refusalText } from '../../components/states';
import { CycleCounts } from '../CycleCounts/CycleCounts';
import { Warehouses } from '../Warehouses/Warehouses';
import { LotSerial } from '../LotSerial/LotSerial';
import { MovementDialog, type Reason } from './Inventory';
import { ValuationSteps } from './ValuationSteps';
import { ITEM_UNITS } from '../Items/model';
import { bookToday } from '../../lib/bookDay';

export type LagerTab = 'bestand' | 'bewegungen' | 'inventur' | 'bewertung' | 'lagerorte';
const TABS_A: readonly LagerTab[] = ['bestand', 'inventur', 'bewertung', 'lagerorte'];
const TABS_C: readonly LagerTab[] = ['bestand', 'bewegungen', 'inventur', 'bewertung'];

const today = (): string => bookToday();
const newKey = (): string => crypto.randomUUID();

interface BalanceRow {
  itemId: string;
  itemName: string;
  locationId: string;
  locationName: string;
  warehouseId: string | null;
  qty: number;
}
interface ItemInfo {
  id: string;
  name: string;
  sku: string | null;
  unit: string | null;
  reorderPointQty: number | null;
  trackStock: boolean;
}
interface ValueLine {
  itemId: string;
  locationId: string | null;
  qty: number;
  unitCostRappen: number | null;
  valueRappen: number;
}
interface Warehouse {
  id: string;
  name: string;
  isDefault: boolean;
}
interface Loc {
  id: string;
  name: string;
  warehouseId: string | null;
  parentId: string | null;
  depth: number;
  active: boolean;
}
/** One row of the stock list: an item, its quantity over the locations in scope, its J06 value. */
export interface StockRow {
  itemId: string;
  number: string;
  name: string;
  unit: string;
  qty: number;
  locations: { id: string; name: string; qty: number }[];
  valueRappen: number;
  unitCostRappen: number | null;
  reorderPointQty: number | null;
  low: boolean;
}

function rec(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => v !== null && typeof v === 'object') : [];
}
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** The tab the location names, kept inside the layout's own tabs (Lagerorte is A's, Bewegungen C's). */
export function tabOf(search: string, layout: 'tasks' | 'locations'): LagerTab {
  const raw = new URLSearchParams(search).get('tab');
  const tabs = layout === 'locations' ? TABS_C : TABS_A;
  return tabs.includes(raw as LagerTab) ? (raw as LagerTab) : 'bestand';
}

/** Every location id under `rootId` (a warehouse id or a location id), the root included. */
function descendants(rootId: string, locs: readonly Loc[]): Set<string> {
  const out = new Set<string>();
  for (const l of locs) if (l.warehouseId === rootId && l.parentId === null) out.add(l.id);
  if (locs.some((l) => l.id === rootId)) out.add(rootId);
  let grew = true;
  while (grew) {
    grew = false;
    for (const l of locs) {
      if (l.parentId !== null && out.has(l.parentId) && !out.has(l.id)) {
        out.add(l.id);
        grew = true;
      }
    }
  }
  return out;
}

export default function Lager() {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const location = useLocation();
  const navigate = useNavigate();
  const canMove = useCan(CAP.manageMasterData);
  const [layoutPref] = usePref<string>('inventory.page_layout');
  const [zeroPref] = usePref<string>('inventory.zero_rows');
  const layout: 'tasks' | 'locations' = layoutPref === 'locations' ? 'locations' : 'tasks';
  const tab = tabOf(location.search, layout);

  const [balance, setBalance] = useState<BalanceRow[]>([]);
  const [items, setItems] = useState<ItemInfo[]>([]);
  const [values, setValues] = useState<ValueLine[]>([]);
  const [placeValues, setPlaceValues] = useState<ValueLine[]>([]);
  const [totalRappen, setTotalRappen] = useState<number | null>(null);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [locs, setLocs] = useState<Loc[]>([]);
  const [baseCurrency, setBaseCurrency] = useState('CHF');
  const [loading, setLoading] = useState(true);
  const showSkeleton = useSkeletonHold(loading);
  const [error, setError] = useState<Err | null>(null);
  const [denied, setDenied] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [dialog, setDialog] = useState<{ kind: 'move'; itemId?: string; reason: Reason } | { kind: 'transfer'; itemId: string } | null>(null);
  const [place, setPlace] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    setLoading(true);
    setError(null);
    setDenied(false);
    const [bal, itemsRes, valRes, whRes, locRes, profile, byLoc] = await Promise.all([
      client.call('inventory_balance_by_location', { workspaceId, includeZero: zeroPref === 'show' }),
      client.call('list_items', { workspaceId }),
      client.call('inventory_valuation_report', { workspaceId, asOf: today() }),
      client.call('warehouse_list', { workspaceId }),
      client.call('location_list', { workspaceId }),
      client.call('get_company_profile', { workspaceId }),
      // Layout C values a place: J03's per-location rows of the same figure (a weighted-average item's rows are its
      // allocated shares, so they sum to the item's J06 value by construction).
      layout === 'locations' ? client.call('inventory_valuation_preview', { workspaceId, asOf: today(), valueByLocation: true }) : Promise.resolve(undefined),
    ]);
    if (isErr(bal.body)) {
      if (bal.body.error === 'permission_denied' || bal.status === 403) setDenied(true);
      else setError(bal.body);
      setLoading(false);
      return;
    }
    setBalance(
      rec(bal.body.rows).map((r) => ({
        itemId: String(r.itemId ?? ''),
        itemName: String(r.itemName ?? ''),
        locationId: String(r.locationId ?? ''),
        locationName: String(r.locationName ?? ''),
        warehouseId: str(r.warehouseId),
        qty: num(r.qty) ?? 0,
      })),
    );
    if (!isErr(itemsRes.body)) {
      setItems(
        rec(itemsRes.body.items).map((r) => ({
          id: String(r.id ?? ''),
          name: String(r.name ?? ''),
          sku: str(r.sku),
          unit: str(r.unit),
          reorderPointQty: num(r.reorderPointQty),
          trackStock: r.trackStock === true,
        })),
      );
    }
    if (!isErr(valRes.body)) {
      setValues(
        rec(valRes.body.lines).map((r) => ({
          itemId: String(r.itemId ?? ''),
          locationId: str(r.locationId),
          qty: num(r.qty) ?? 0,
          unitCostRappen: num(r.unitCostRappen),
          valueRappen: num(r.valueRappen) ?? 0,
        })),
      );
      setTotalRappen(num(valRes.body.totalValueRappen));
    } else {
      setValues([]);
      setTotalRappen(null);
    }
    if (!isErr(whRes.body)) {
      setWarehouses(
        rec(whRes.body.warehouses)
          .filter((w) => w.active !== false)
          .map((w) => ({ id: String(w.id ?? ''), name: String(w.name ?? ''), isDefault: w.isDefault === true })),
      );
    }
    if (!isErr(locRes.body)) {
      setLocs(
        rec(locRes.body.locations).map((l) => ({
          id: String(l.id ?? ''),
          name: String(l.name ?? ''),
          warehouseId: str(l.warehouseId),
          parentId: str(l.parentId),
          depth: num(l.depth) ?? 0,
          active: l.active !== false,
        })),
      );
    }
    if (!isErr(profile.body)) setBaseCurrency(str(profile.body.baseCurrency) ?? 'CHF');
    setPlaceValues(
      byLoc === undefined || isErr(byLoc.body)
        ? []
        : rec(byLoc.body.items)
            .filter((r) => typeof r.locationId === 'string')
            .map((r) => ({
              itemId: String(r.itemId ?? ''),
              locationId: str(r.locationId),
              qty: num(r.qtyOnHand) ?? 0,
              unitCostRappen: num(r.unitCostMinor),
              valueRappen: num(r.totalValueMinor) ?? 0,
            })),
    );
    setLoading(false);
  }, [client, workspaceId, zeroPref, layout]);

  useEffect(() => {
    void load();
  }, [load]);

  // The tree's first node is the default warehouse (or the first one), so layout C opens on a place.
  useEffect(() => {
    if (place !== null || warehouses.length === 0) return;
    setPlace((warehouses.find((w) => w.isDefault) ?? warehouses[0])!.id);
  }, [warehouses, place]);

  const scope = useMemo(() => (layout === 'locations' && place !== null ? descendants(place, locs) : null), [layout, place, locs]);
  // An item's unit is a code (`piece`, `m2`): the list shows the Artikel page's word for it.
  const shownItems = useMemo(
    () => items.map((i) => ({ ...i, unit: i.unit !== null && (ITEM_UNITS as readonly string[]).includes(i.unit) ? t(`item.unit.${i.unit}`) : i.unit })),
    [items, t],
  );
  const rows = useMemo(() => stockRows(balance, shownItems, scope === null ? values : placeValues, scope), [balance, shownItems, values, placeValues, scope]);
  const allRows = useMemo(() => stockRows(balance, shownItems, values, null), [balance, shownItems, values]);

  const setTab = (next: string) => navigate(next === 'bestand' ? location.pathname : `${location.pathname}?tab=${next}`);

  if (workspaceId === null) return <NoWorkspaceState />;
  if (denied) return <PermissionDenied />;

  const activeLocs = locs.filter((l) => l.active);
  const openMove = (itemId?: string, reason: Reason = 'receipt') =>
    setDialog(itemId === undefined || itemId === '' ? { kind: 'move', reason } : { kind: 'move', itemId, reason });

  const gear = (
    <PageViewMenu keys={['inventory.page_layout', 'inventory.columns', 'inventory.zero_rows']} allHref="/my-settings?area=inventory" />
  );
  const exportList = () => {
    const head = [t('lager.col.number'), t('lager.col.item'), t('lager.col.location'), t('lager.col.onHand'), t('lager.col.unit'), t('lager.col.value')];
    const body = allRows.map((r) => [r.number, r.name, r.locations.map((l) => l.name).join(', '), r.qty, r.unit, (r.valueRappen / 100).toFixed(2)]);
    downloadCsv(`inventarliste-${today()}.csv`, csvText([head, ...body]));
  };
  const header = (
    <SurfaceHeader
      title={t('lager.title')}
      help={<SurfaceHelp surface="Inventory" />}
      titleAside={
        totalRappen !== null && !showSkeleton && error === null ? (
          <span className="lager__total" title={t('lager.totalHint')}>
            {formatMoney(totalRappen, baseCurrency)}
          </span>
        ) : undefined
      }
      actions={
        <>
          <IconButton icon="download" name={t('lager.export')} context={t('lager.title')} onClick={exportList} disabled={allRows.length === 0} />
          {gear}
          {canMove && !showSkeleton && error === null && (tab === 'bestand' || tab === 'bewegungen') ? (
            <button type="button" className="btn btn--primary" onClick={() => openMove()} disabled={items.length === 0 || activeLocs.length === 0}>
              {t('lager.action.move')}
            </button>
          ) : null}
        </>
      }
    />
  );

  if (showSkeleton) {
    return (
      <div className="lager">
        {header}
        <DataTable columns={[]} rows={[]} rowKey={() => ''} loading skeletonRows={6} />
      </div>
    );
  }
  if (error !== null) {
    return (
      <div className="lager">
        {header}
        <ErrorBanner error={error} onRetry={() => void load()} context="read" />
      </div>
    );
  }

  const stock = (
    <StockList
      rows={rows}
      currency={baseCurrency}
      showLocation={layout === 'tasks'}
      hasItems={items.some((i) => i.trackStock)}
      canMove={canMove && activeLocs.length > 0}
      onMove={(id) => openMove(id)}
      onCorrect={(id) => openMove(id, 'adjust')}
      onTransfer={(id) => setDialog({ kind: 'transfer', itemId: id })}
      onAddLocation={() => setTab('lagerorte')}
      wantsLocation={activeLocs.length === 0}
    />
  );
  const pane: Record<LagerTab, () => ReactNode> = {
    bestand: () => stock,
    bewegungen: () => <PlaceMovements locationIds={scope} items={items} locs={locs} onMove={canMove && activeLocs.length > 0 ? () => openMove() : null} />,
    inventur: () => <CycleCounts embedded />,
    bewertung: () => <ValuationSteps currency={baseCurrency} />,
    lagerorte: () => (
      <>
        <Warehouses embedded />
        <LotSerial embedded />
      </>
    ),
  };
  const tabLabel = (id: LagerTab): string =>
    id === 'bestand' ? `${t('lager.tab.bestand')} ${rows.length}` : id === 'lagerorte' ? `${t('lager.tab.lagerorte')} ${activeLocs.length}` : t(`lager.tab.${id}`);
  const tabs = (
    <Tabs label={t('lager.tabs')} activeId={tab} onChange={setTab} tabs={(layout === 'locations' ? TABS_C : TABS_A).map((id) => ({ id, label: tabLabel(id) }))}>
      {pane[tab]()}
    </Tabs>
  );

  const placeName = place === null ? null : (warehouses.find((w) => w.id === place)?.name ?? locs.find((l) => l.id === place)?.name ?? null);
  return (
    <div className={`lager lager--${layout}`}>
      {header}
      {toast !== null && (
        <div className="lager__toast" role="status">
          <span>{toast}</span>
          <IconButton icon="close" small name={t('lager.toastClose')} context={t('lager.title')} onClick={() => setToast(null)} />
        </div>
      )}
      {layout === 'locations' ? (
        <div className="lager__split">
          <LocationTree warehouses={warehouses} locs={activeLocs} balance={balance} current={place} onPick={setPlace} onAdd={() => navigate('/warehouses')} />
          <div className="lager__pane">
            {placeName !== null ? (
              <div className="lager__place">
                <b>{placeName}</b>
                <span className="lager__placeFigures">
                  {t('lager.placeFigures', { n: String(rows.length), value: formatMoney(rows.reduce((s, r) => s + r.valueRappen, 0), baseCurrency) })}
                </span>
              </div>
            ) : null}
            {tabs}
          </div>
        </div>
      ) : (
        tabs
      )}
      {dialog?.kind === 'move' && (
        <MovementDialog
          items={items.filter((i) => i.trackStock).map((i) => ({ id: i.id, name: i.name }))}
          locations={activeLocs.map((l) => ({ id: l.id, name: l.name }))}
          {...(dialog.itemId !== undefined ? { initialItemId: dialog.itemId } : {})}
          initialReason={dialog.reason}
          onClose={() => setDialog(null)}
          onSaved={async () => {
            setDialog(null);
            setToast(t('stock.movement.saved'));
            await load();
          }}
          onError={(e) => setToast(refusalText(t, e, { own: 'stock.error' }))}
        />
      )}
      {dialog?.kind === 'transfer' && (
        <TransferDialog
          item={rows.find((r) => r.itemId === dialog.itemId) ?? allRows.find((r) => r.itemId === dialog.itemId) ?? null}
          locations={activeLocs}
          onClose={() => setDialog(null)}
          onSaved={async () => {
            setDialog(null);
            setToast(t('lager.transfer.saved'));
            await load();
          }}
          onError={(e) => setToast(refusalText(t, e, { own: 'stock.error' }))}
        />
      )}
    </div>
  );
}

/** The stock list's rows: one per item, its quantity summed over the locations in `scope` (all when null). */
export function stockRows(balance: readonly BalanceRow[], items: readonly ItemInfo[], values: readonly ValueLine[], scope: Set<string> | null): StockRow[] {
  const byItem = new Map<string, StockRow>();
  const info = new Map(items.map((i) => [i.id, i]));
  for (const b of balance) {
    if (scope !== null && !scope.has(b.locationId)) continue;
    const it = info.get(b.itemId);
    let row = byItem.get(b.itemId);
    if (row === undefined) {
      row = {
        itemId: b.itemId,
        number: it?.sku ?? '',
        name: it?.name ?? b.itemName,
        unit: it?.unit ?? '',
        qty: 0,
        locations: [],
        valueRappen: 0,
        unitCostRappen: null,
        reorderPointQty: it?.reorderPointQty ?? null,
        low: false,
      };
      byItem.set(b.itemId, row);
    }
    row.qty += b.qty;
    row.locations.push({ id: b.locationId, name: b.locationName, qty: b.qty });
  }
  for (const row of byItem.values()) {
    const ids = new Set(row.locations.map((l) => l.id));
    // J06 values an item per location or as a whole (a null location): a whole-item line counts only when the
    // list shows the item over all its locations, so a narrowed place never claims the item's whole value.
    const lines = values.filter((v) => v.itemId === row.itemId && (v.locationId === null ? scope === null : ids.has(v.locationId)));
    row.valueRappen = lines.reduce((s, v) => s + v.valueRappen, 0);
    row.unitCostRappen = lines.find((v) => v.unitCostRappen !== null)?.unitCostRappen ?? null;
    row.low = row.reorderPointQty !== null && row.qty <= row.reorderPointQty;
  }
  return [...byItem.values()].sort((a, b) => a.name.localeCompare(b.name, 'de-CH'));
}

type View = 'all' | 'low';

function StockList({
  rows,
  currency,
  showLocation,
  hasItems,
  canMove,
  wantsLocation,
  onMove,
  onCorrect,
  onTransfer,
  onAddLocation,
}: {
  rows: StockRow[];
  currency: string;
  showLocation: boolean;
  hasItems: boolean;
  canMove: boolean;
  wantsLocation: boolean;
  onMove: (itemId: string) => void;
  onCorrect: (itemId: string) => void;
  onTransfer: (itemId: string) => void;
  onAddLocation: () => void;
}) {
  const { t } = useI18n();
  const [columnsPref] = usePref<string>('inventory.columns');
  const [search, setSearch] = useState('');
  const [view, setView] = useState<View>('all');
  const [openId, setOpenId] = useState<string | null>(null);
  const lowCount = rows.filter((r) => r.low).length;
  const shown = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    return rows.filter((r) => (view === 'all' || r.low) && (needle === '' || r.name.toLocaleLowerCase().includes(needle) || r.number.toLocaleLowerCase().includes(needle)));
  }, [rows, search, view]);

  const qty = (n: number, unit: string) => (unit === '' ? String(n) : `${n} ${unit}`);
  const columns: DataTableColumn<StockRow>[] = [
    { key: 'number', header: t('lager.col.number'), render: (r) => <span className="t-mono">{r.number}</span> },
    {
      key: 'item',
      header: t('lager.col.item'),
      rowHeader: true,
      render: (r) => (
        <span className="lager__item">
          {r.low ? (
            <span className="lager__warn" title={t('lager.low', { n: qty(r.reorderPointQty ?? 0, r.unit) })}>
              <WarnTriangleGlyph size={16} aria-label={t('lager.low', { n: qty(r.reorderPointQty ?? 0, r.unit) })} />
            </span>
          ) : null}
          {r.name}
        </span>
      ),
    },
    ...(showLocation
      ? [{ key: 'location', header: t('lager.col.location'), render: (r: StockRow) => (r.locations.length === 1 ? r.locations[0]!.name : t('lager.locations', { n: String(r.locations.length) })) }]
      : []),
    { key: 'qty', header: t('lager.col.onHand'), numeric: true, render: (r) => qty(r.qty, r.unit) },
    ...(columnsPref === 'all'
      ? [{ key: 'reorder', header: t('lager.col.reorder'), numeric: true, render: (r: StockRow) => (r.reorderPointQty === null ? '–' : qty(r.reorderPointQty, r.unit)) }]
      : []),
    { key: 'value', header: t('lager.col.value'), numeric: true, render: (r) => formatMoney(r.valueRappen, currency) },
  ];

  if (!hasItems) {
    // No stock-tracked item yet: the way forward is the Artikel page, where an item is marked "an Lager".
    return <EmptyState title={t('stock.empty')} action={{ to: '/items', label: t('stock.empty_cta') }} />;
  }
  return (
    <>
      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('lager.search')}
        searchPlaceholder={t('lager.search')}
        facets={[
          {
            key: 'view',
            label: t('lager.view.label'),
            options: [{ value: 'low', label: `${t('lager.view.low')} ${lowCount}` }],
            value: view === 'low' ? 'low' : null,
            onChange: (v) => setView(v === 'low' ? 'low' : 'all'),
          },
        ]}
      />
      <div className="lager__stock">
        <DataTable
          columns={columns}
          rows={shown}
          rowKey={(r) => r.itemId}
          caption={t('lager.tab.bestand')}
          expand={{
            render: (r) => <ItemOpen row={r} currency={currency} canMove={canMove} onMove={onMove} onCorrect={onCorrect} onTransfer={onTransfer} />,
            label: (r) => t('lager.rowOpen', { item: r.name }),
            openKey: openId,
            onOpenChange: setOpenId,
          }}
          emptyState={
            search !== '' || view !== 'all' ? (
              <EmptyState
                title={t('stock.emptyFiltered')}
                filtered={{
                  onClear: () => {
                    setSearch('');
                    setView('all');
                  },
                  clearLabel: t('stock.filter.clear'),
                }}
              />
            ) : wantsLocation ? (
              // Items exist but no location to hold them: the first step is a location.
              <EmptyState title={t('lager.emptyNoLocation')} action={{ label: t('lager.addLocation'), onClick: onAddLocation }} />
            ) : (
              // Items and locations, nothing moved in yet: the first step is a receipt.
              <EmptyState title={t('lager.emptyNoStock')} action={canMove && rows.length === 0 ? { label: t('lager.action.move'), onClick: () => onMove('') } : { to: '/items', label: t('stock.empty_cta') }} />
            )
          }
        />
      </div>
    </>
  );
}

interface LotRow {
  lotId: string;
  lotNumber: string;
  qty: number;
  expiryDate: string | null;
  status: string;
}
interface MoveRow {
  id: string;
  movementType: string;
  qty: number;
  effectiveDate: string;
  locationId: string;
  itemId: string;
  description: string | null;
  sourceDocumentType: string | null;
  sourceDocumentId: string | null;
  runningBalance: number | null;
}

const LOT_KIND: Record<string, StatusKind> = { open: 'neutral', held: 'warn', expired: 'danger', closed: 'inactive' };

function parseMoves(body: unknown): MoveRow[] {
  return rec((body as { items?: unknown })?.items).map((r) => ({
    id: String(r.id ?? ''),
    movementType: String(r.movementType ?? 'adjustment'),
    qty: num(r.qty) ?? 0,
    effectiveDate: String(r.effectiveDate ?? ''),
    locationId: String(r.locationId ?? ''),
    itemId: String(r.itemId ?? ''),
    description: str(r.description),
    sourceDocumentType: str(r.sourceDocumentType),
    sourceDocumentId: str(r.sourceDocumentId),
    runningBalance: num(r.runningBalance),
  }));
}

/** The open item: its figures, lots, serial numbers, last six movements and the three acts. */
function ItemOpen({
  row,
  currency,
  canMove,
  onMove,
  onCorrect,
  onTransfer,
}: {
  row: StockRow;
  currency: string;
  canMove: boolean;
  onMove: (itemId: string) => void;
  onCorrect: (itemId: string) => void;
  onTransfer: (itemId: string) => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [lots, setLots] = useState<LotRow[]>([]);
  const [serials, setSerials] = useState<string[]>([]);
  const [moves, setMoves] = useState<MoveRow[] | null>(null);
  const [method, setMethod] = useState<string | null>(null);

  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    void Promise.all([
      client.call('inventory_valuation_preview', { workspaceId, itemIds: [row.itemId] }),
      client.call('inventory_on_hand_by_lot', { workspaceId, itemId: row.itemId }),
      client.call('inventory_available_serials', { workspaceId, itemId: row.itemId }),
      client.call('inventory_movement_list', { workspaceId, itemId: row.itemId, limit: 6 }),
    ]).then(([previewRes, lotRes, serialRes, moveRes]) => {
      if (!live) return;
      setMethod(isErr(previewRes.body) ? null : (str(rec(previewRes.body.items)[0]?.method) ?? null));
      setLots(
        isErr(lotRes.body)
          ? []
          : rec(lotRes.body.rows).map((r) => ({
              lotId: String(r.lotId ?? ''),
              lotNumber: String(r.lotNumber ?? ''),
              qty: num(r.qty) ?? 0,
              expiryDate: str(r.expiryDate),
              status: String(r.status ?? 'open'),
            })),
      );
      setSerials(isErr(serialRes.body) ? [] : rec(serialRes.body.serials).map((s) => String(s.number ?? '')).filter((s) => s !== ''));
      setMoves(isErr(moveRes.body) ? [] : parseMoves(moveRes.body));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, row.itemId]);

  const unit = row.unit;
  const q = (n: number) => (unit === '' ? String(n) : `${n} ${unit}`);
  const methodWord = (m: string | null) => (m === null || m === '' ? '–' : t(`lager.method.${m}`) === `lager.method.${m}` ? m : t(`lager.method.${m}`));
  return (
    <div className="lager__open">
      <div className="lager__figs">
        {row.locations.length > 1
          ? row.locations.map((l) => (
              <div key={l.id}>
                <span className="lager__k">{l.name}</span>
                <span className="lager__v">{q(l.qty)}</span>
              </div>
            ))
          : null}
        <div>
          <span className="lager__k">{t('lager.col.reorder')}</span>
          <span className="lager__v">{row.reorderPointQty === null ? '–' : q(row.reorderPointQty)}</span>
        </div>
        <div>
          <span className="lager__k">{t('lager.fig.method')}</span>
          <span className="lager__v">{methodWord(method)}</span>
        </div>
        <div>
          <span className="lager__k">{t('lager.fig.unitCost')}</span>
          <span className="lager__v">{row.unitCostRappen === null ? '–' : formatMoney(row.unitCostRappen, currency)}</span>
        </div>
      </div>
      {row.low ? (
        <p className="lager__note" role="note">
          <WarnTriangleGlyph size={16} aria-hidden="true" /> {t('lager.low', { n: q(row.reorderPointQty ?? 0) })}
        </p>
      ) : null}
      {lots.length > 0 ? (
        <DataTable
          columns={[
            { key: 'lot', header: t('lager.lot.number'), render: (l: LotRow) => l.lotNumber },
            { key: 'qty', header: t('lager.col.onHand'), numeric: true, render: (l: LotRow) => q(l.qty) },
            { key: 'expiry', header: t('lager.lot.expiry'), render: (l: LotRow) => (l.expiryDate === null ? '–' : formatDate(l.expiryDate)) },
            { key: 'status', header: t('lager.lot.status'), render: (l: LotRow) => <Status kind={LOT_KIND[l.status] ?? 'neutral'} label={t(`lager.lotStatus.${l.status}`)} /> },
          ]}
          rows={lots}
          rowKey={(l) => `${l.lotId}`}
          caption={t('lager.lot.caption')}
        />
      ) : null}
      {serials.length > 0 ? <p className="lager__serials">{t('lager.serials', { list: serials.join(', ') })}</p> : null}
      <h3 className="lager__sub">{t('lager.lastMoves')}</h3>
      <MovementTable moves={moves} unit={unit} emptyAction={canMove ? { label: t('lager.action.move'), onClick: () => onMove(row.itemId) } : undefined} />
      {canMove ? (
        <div className="lager__acts">
          <button type="button" className="btn btn--ghost" onClick={() => onMove(row.itemId)}>
            {t('lager.action.move')}
          </button>
          <button type="button" className="btn btn--ghost" onClick={() => onTransfer(row.itemId)}>
            {t('lager.action.transfer')}
          </button>
          <button type="button" className="btn btn--ghost" onClick={() => onCorrect(row.itemId)}>
            {t('lager.action.correct')}
          </button>
        </div>
      ) : null}
    </div>
  );
}

const MOVE_KIND: Record<string, StatusKind> = { adjustment: 'warn', scrap: 'warn' };

function MovementTable({
  moves,
  unit,
  itemName,
  locationName,
  emptyAction,
}: {
  moves: MoveRow[] | null;
  unit: string;
  itemName?: (id: string) => string;
  locationName?: (id: string) => string;
  /** The way forward from no movement: «Bewegung», for a person who may record one. */
  emptyAction: { label: string; onClick: () => void } | undefined;
}) {
  const { t } = useI18n();
  const q = (n: number) => (unit === '' ? String(n) : `${n} ${unit}`);
  const signed = (n: number) => (n > 0 ? `+${q(n)}` : q(n));
  const columns: DataTableColumn<MoveRow>[] = [
    { key: 'date', header: t('lager.move.date'), render: (m) => formatDate(m.effectiveDate) },
    { key: 'kind', header: t('lager.move.kind'), render: (m) => <Status kind={MOVE_KIND[m.movementType] ?? 'neutral'} label={t(`lager.moveType.${m.movementType}`)} /> },
    ...(itemName !== undefined ? [{ key: 'item', header: t('lager.col.item'), render: (m: MoveRow) => itemName(m.itemId) }] : []),
    ...(locationName !== undefined ? [{ key: 'loc', header: t('lager.col.location'), render: (m: MoveRow) => locationName(m.locationId) }] : []),
    { key: 'ref', header: t('lager.move.ref'), render: (m) => <span className="t-mono">{m.sourceDocumentId ?? '–'}</span> },
    { key: 'qty', header: t('lager.move.qty'), numeric: true, render: (m) => <span className={m.qty < 0 ? 'lager__neg' : undefined}>{signed(m.qty)}</span> },
    ...(itemName === undefined ? [{ key: 'bal', header: t('lager.move.after'), numeric: true, render: (m: MoveRow) => (m.runningBalance === null ? '–' : q(m.runningBalance)) }] : []),
    { key: 'text', header: t('lager.move.text'), render: (m) => m.description ?? '' },
  ];
  return (
    <DataTable
      columns={columns}
      rows={moves ?? []}
      rowKey={(m) => m.id}
      loading={moves === null}
      skeletonRows={3}
      caption={t('lager.lastMoves')}
      emptyState={<EmptyState title={t('lager.noMoves')} action={emptyAction} />}
    />
  );
}

/** Layout C's Bewegungen tab: the movements of the chosen place, newest first. */
function PlaceMovements({
  locationIds,
  items,
  locs,
  onMove,
}: {
  locationIds: Set<string> | null;
  items: ItemInfo[];
  locs: Loc[];
  onMove: (() => void) | null;
}) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [moves, setMoves] = useState<MoveRow[] | null>(null);
  const ids = useMemo(() => (locationIds === null ? [] : [...locationIds].sort()), [locationIds]);
  useEffect(() => {
    if (workspaceId === null) return;
    let live = true;
    setMoves(null);
    void client.call('inventory_movement_list', { workspaceId, limit: 200 }).then((res) => {
      if (!live) return;
      const all = isErr(res.body) ? [] : parseMoves(res.body);
      setMoves(ids.length === 0 ? all : all.filter((m) => ids.includes(m.locationId)));
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, ids]);
  const names = new Map(items.map((i) => [i.id, i.name]));
  const places = new Map(locs.map((l) => [l.id, l.name]));
  return (
    <MovementTable
      moves={moves}
      unit=""
      itemName={(id) => names.get(id) ?? id}
      locationName={(id) => places.get(id) ?? id}
      emptyAction={onMove === null ? undefined : { label: t('lager.action.move'), onClick: onMove }}
    />
  );
}

/** Layout C's tree: warehouses, then their locations by depth, each with the number of items it holds. */
function LocationTree({
  warehouses,
  locs,
  balance,
  current,
  onPick,
  onAdd,
}: {
  warehouses: Warehouse[];
  locs: Loc[];
  balance: BalanceRow[];
  current: string | null;
  onPick: (id: string) => void;
  onAdd: () => void;
}) {
  const { t } = useI18n();
  if (warehouses.length === 0) {
    return (
      <nav className="lager__tree" aria-label={t('lager.tree')}>
        <EmptyState title={t('lager.emptyNoLocation')} action={{ label: t('lager.addLocation'), onClick: onAdd }} />
      </nav>
    );
  }
  const count = (id: string) => {
    const inside = descendants(id, locs);
    return new Set(balance.filter((b) => inside.has(b.locationId) && b.qty !== 0).map((b) => b.itemId)).size;
  };
  const ordered: { id: string; name: string; level: number }[] = [];
  const walk = (parent: string | null, warehouseId: string, level: number) => {
    for (const l of locs.filter((x) => x.warehouseId === warehouseId && x.parentId === parent)) {
      ordered.push({ id: l.id, name: l.name, level });
      walk(l.id, warehouseId, level + 1);
    }
  };
  for (const w of warehouses) {
    ordered.push({ id: w.id, name: w.name, level: 0 });
    walk(null, w.id, 1);
  }
  return (
    <nav className="lager__tree" aria-label={t('lager.tree')}>
      <ul>
        {ordered.map((n) => (
          <li key={n.id}>
            <button
              type="button"
              className={`lager__node lager__node--l${Math.min(n.level, 3)}`}
              aria-current={current === n.id ? 'true' : undefined}
              onClick={() => onPick(n.id)}
            >
              <span className="lager__nodeName" title={n.name}>
                {n.name}
              </span>
              <span className="lager__nodeCount">{count(n.id)}</span>
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

/** «Umlagern»: from one location to another (`inventory_transfer`), the open item's. */
function TransferDialog({
  item,
  locations,
  onClose,
  onSaved,
  onError,
}: {
  item: StockRow | null;
  locations: Loc[];
  onClose: () => void;
  onSaved: () => Promise<void>;
  onError: (error: Err | string) => void;
}) {
  const { t } = useI18n();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const from0 = item?.locations.find((l) => l.qty > 0)?.id ?? locations[0]?.id ?? '';
  const [from, setFrom] = useState(from0);
  const [to, setTo] = useState(locations.find((l) => l.id !== from0)?.id ?? '');
  const [qty, setQty] = useState('');
  const [saving, setSaving] = useState(false);
  if (item === null) return null;
  const save = async () => {
    if (workspaceId === null) return;
    const n = parseStockQty(qty);
    if (n === null || n <= 0) {
      onError('invalid_qty');
      return;
    }
    setSaving(true);
    const res = await client.call('inventory_transfer', {
      workspaceId,
      itemId: item.itemId,
      fromLocationId: from,
      toLocationId: to,
      qty: n,
      effectiveDate: today(),
      idempotencyKey: newKey(),
    });
    setSaving(false);
    if (isErr(res.body)) {
      onError(res.body);
      return;
    }
    await onSaved();
  };
  const options = locations.map((l) => ({ value: l.id, label: l.name }));
  return (
    <DetailDrawer
      open
      onClose={onClose}
      title={`${t('lager.action.transfer')}: ${item.name}`}
      closeLabel={t('stock.toast.dismiss')}
      footer={
        <button type="button" className="btn btn--primary" onClick={() => void save()} disabled={saving || from === '' || to === '' || from === to}>
          {t('stock.dialog.save')}
        </button>
      }
    >
      <div className="form-stack">
        <div className="form-line">
          <Field label={t('lager.transfer.from')} size="short">
            <Select value={from} onChange={setFrom} options={options} ariaLabel={t('lager.transfer.from')} />
          </Field>
          <Field label={t('lager.transfer.to')} size="short">
            <Select value={to} onChange={setTo} options={options} ariaLabel={t('lager.transfer.to')} />
          </Field>
        </div>
        <Field label={t('stock.movement.qty')} size="code">
          <input className="field" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} />
        </Field>
      </div>
    </DetailDrawer>
  );
}
