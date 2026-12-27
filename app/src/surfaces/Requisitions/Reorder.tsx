/**
 * D236 Einkauf (REQ), the "Nachbestellen" tab of Anforderungen (ek-need-list, ek-need-incoming): what is below
 * its reorder point once what is already on order counts, grouped per supplier, one "Bestellung anlegen" per
 * supplier and a hide control per line. The quantities and prices are the engine's (`reorder_list`); the
 * order is a DRAFT made by `po_draft_from_candidates` and never sent from here. Lines without a supplier sit
 * apart: nothing can be ordered for them until the item has a supplier price.
 *
 * DESIGN.md: one list per supplier, numbers right-aligned tabular, the hide control an icon with its words on
 * hover, no helper sentence. The engine is the gate (`manage_master_data`); the disabled state is a courtesy.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner } from '../../components/states';
import { refusalText } from '../../components/states/refusalText';
import { DataTable } from '../../components/DataTable';
import { useTableList, type TableColumn } from '../../components/TableList';
import { SignedAmount } from '../../components/SignedAmount';
import { IconButton } from '../../components/IconButton';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { Segmented } from '../../components/Segmented';
import { addDays, bookToday } from '../../lib/bookDay';
import { ITEM_UNITS } from '../Items/model';

interface ReorderLine {
  itemId: string;
  itemName: string;
  sku: string | null;
  unit: string | null;
  locationId: string | null;
  /** The warehouse the line is for, when it has its own reorder values; null for the item as a whole. */
  warehouseId: string | null;
  warehouseName: string | null;
  onHandQty: number;
  incomingQty: number;
  reorderPointQty: number;
  /** What the stock is filled up to: the point, with the warehouse's safety stock by its setting. */
  levelQty: number;
  safetyStockQty: number | null;
  /** The need in main units, and what is ordered for it: whole purchase units when the supplier sells per carton. */
  suggestedQty: number;
  orderPurchaseQty: number | null;
  purchaseUnit: string | null;
  purchaseFactor: number | null;
  /** The engine's value of what is ordered, never a price times a quantity here. */
  lineValueRappen: number | null;
  currency: string | null;
}

interface SupplierGroup {
  supplierContactId: string;
  supplierName: string | null;
  lines: ReorderLine[];
  /** One total per currency: CHF and EUR are never added. */
  totals: { currency: string; totalRappen: number }[];
  /** Lines without a price: the totals leave them out. */
  unpricedLines: number;
}

const newKey = () => crypto.randomUUID();
const num = (v: unknown): number => (typeof v === 'number' ? v : 0);
const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function parseLine(raw: unknown): ReorderLine | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.itemId !== 'string') return null;
  return {
    itemId: r.itemId,
    itemName: str(r.itemName) ?? '',
    sku: str(r.sku),
    unit: str(r.unit),
    locationId: str(r.locationId),
    warehouseId: str(r.warehouseId),
    warehouseName: str(r.warehouseName),
    onHandQty: num(r.onHandQty),
    incomingQty: num(r.incomingQty),
    reorderPointQty: num(r.reorderPointQty),
    levelQty: typeof r.levelQty === 'number' ? r.levelQty : num(r.reorderPointQty),
    safetyStockQty: typeof r.safetyStockQty === 'number' ? r.safetyStockQty : null,
    suggestedQty: num(r.suggestedQty),
    orderPurchaseQty: typeof r.orderPurchaseQty === 'number' ? r.orderPurchaseQty : null,
    purchaseUnit: str(r.purchaseUnit),
    purchaseFactor: typeof r.purchaseFactor === 'number' ? r.purchaseFactor : null,
    lineValueRappen: typeof r.lineValueRappen === 'number' ? r.lineValueRappen : null,
    currency: str(r.currency),
  };
}

function parseList(body: unknown): { groups: SupplierGroup[]; unassigned: ReorderLine[] } | null {
  const b = body as { suppliers?: unknown; unassigned?: unknown };
  if (!Array.isArray(b?.suppliers)) return null;
  const groups = b.suppliers
    .filter((g): g is Record<string, unknown> => g !== null && typeof g === 'object' && typeof (g as Record<string, unknown>).supplierContactId === 'string')
    .map((g) => ({
      supplierContactId: g.supplierContactId as string,
      supplierName: str(g.supplierName),
      lines: Array.isArray(g.lines) ? g.lines.map(parseLine).filter((l): l is ReorderLine => l !== null) : [],
      unpricedLines: num(g.unpricedLines),
      totals: (Array.isArray(g.totals) ? (g.totals as Record<string, unknown>[]) : [])
        .filter((x) => typeof x.currency === 'string' && typeof x.totalRappen === 'number')
        .map((x) => ({ currency: x.currency as string, totalRappen: x.totalRappen as number })),
    }));
  const unassigned = Array.isArray(b.unassigned) ? b.unassigned.map(parseLine).filter((l): l is ReorderLine => l !== null) : [];
  return { groups, unassigned };
}

/** The need, and the cartons it is ordered in: `10 Stück → 1 Karton (12)`. An older free-text unit reads as it is stored. */
function qtyText(l: ReorderLine, t: (key: string) => string): string {
  const unit = (ITEM_UNITS as readonly string[]).includes(l.unit ?? '') ? t(`item.unit.${l.unit}`) : l.unit;
  const need = `${l.suggestedQty}${unit ? ` ${unit}` : ''}`;
  return l.purchaseUnit === null || l.orderPurchaseQty === null ? need : `${need} → ${l.orderPurchaseQty} ${l.purchaseUnit} (${l.purchaseFactor ?? 1})`;
}

/** Tomorrow plus 30 days, the hide horizon: the item comes back by itself if it is still short then. */
function hideUntil(): string {
  return addDays(bookToday(), 30);
}

const lineKey = (l: ReorderLine): string => `${l.itemId}:${l.locationId ?? l.warehouseId ?? ''}`;

/** The lines of one block: below the reorder point, for one supplier or for none. */
function ReorderTable({
  id,
  name,
  lines,
  caption,
  filterable = true,
  canWrite,
  onPolicy,
  onHide,
}: {
  id: string;
  name?: string;
  lines: readonly ReorderLine[];
  caption: string;
  filterable?: boolean;
  canWrite: boolean;
  onPolicy: (line: ReorderLine) => Promise<void>;
  onHide: (line: ReorderLine) => Promise<void>;
}) {
  const t = useT();
  const columns = useMemo<TableColumn<ReorderLine>[]>(
    () => [
      { key: 'item', name: true, header: t('requisitions.reorder.col.item'), value: (l) => (l.warehouseName === null ? l.itemName : `${l.itemName} · ${l.warehouseName}`) },
      { key: 'onHand', header: t('requisitions.reorder.col.onHand'), kind: 'number', value: (l) => l.onHandQty },
      { key: 'incoming', header: t('requisitions.reorder.col.incoming'), kind: 'number', value: (l) => l.incomingQty },
      {
        key: 'point',
        header: t('requisitions.reorder.col.point'),
        kind: 'number',
        value: (l) => l.levelQty,
        render: (l) =>
          l.safetyStockQty === null ? (
            String(l.levelQty)
          ) : (
            <span title={t('requisitions.reorder.levelParts', { point: String(l.reorderPointQty), safety: String(l.safetyStockQty) })}>{l.levelQty}</span>
          ),
      },
      { key: 'qty', header: t('requisitions.reorder.col.qty'), kind: 'number', value: (l) => l.suggestedQty, render: (l) => qtyText(l, t) },
      {
        key: 'price',
        header: t('requisitions.reorder.col.price'),
        kind: 'amount',
        value: (l) => (l.lineValueRappen === null ? null : { minor: l.lineValueRappen, currency: l.currency ?? 'CHF' }),
        // Without a supplier there is nothing to price; with one, a missing price says so.
        render: (l) => (l.lineValueRappen !== null ? <SignedAmount minor={l.lineValueRappen} currency={l.currency ?? 'CHF'} plus={false} spaced /> : l.currency === null ? '' : t('states.priceMissing')),
      },
      {
        key: 'hide',
        header: '',
        name: true,
        control: true,
        render: (l) => (
          <>
            <IconButton icon="edit" context={t('requisitions.reorder.policy', { item: l.itemName })} disabled={!canWrite} onClick={() => void onPolicy(l)} />
            <IconButton icon="hide" context={t('requisitions.reorder.hide', { item: l.itemName })} disabled={!canWrite} onClick={() => void onHide(l)} />
          </>
        ),
      },
    ],
    [t, canWrite, onPolicy, onHide],
  );
  const list = useTableList<ReorderLine>({ id, ...(name === undefined ? {} : { name }), columns, rows: lines, rowKey: lineKey, loads: 'all', filterable });
  return <DataTable list={list} caption={caption} loading={false} />;
}

export function Reorder({
  workspaceId,
  canWrite,
  onOrdered,
  onOpenItems,
}: {
  workspaceId: string;
  canWrite: boolean;
  onOrdered?: (poIds: string[]) => void;
  /** The empty list's way forward: the reorder points live on the items (K-33). */
  onOpenItems?: () => void;
}) {
  const t = useT();
  const client = useClient();
  const [data, setData] = useState<{ groups: SupplierGroup[]; unassigned: ReorderLine[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // ek-need-max, ek-need-location, ek-need-mto: the item's Einkauf policy, edited in a drawer.
  const [policyFor, setPolicyFor] = useState<ReorderLine | null>(null);
  const [policy, setPolicy] = useState({ point: '', max: '', multiple: '', buyOnOrder: 'no' as 'no' | 'yes' });

  const load = useCallback(async () => {
    setLoading(true);
    setFailed(false);
    const res = await client.call('reorder_list', { workspaceId });
    if (isErr(res.body)) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setData(parseList(res.body));
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const order = useCallback(
    async (group: SupplierGroup) => {
      setWriteError(null);
      setDone(null);
      const res = await client.call('po_draft_from_candidates', { workspaceId, supplierContactId: group.supplierContactId, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return;
      }
      const made = (res.body as { purchaseOrders?: { poId: string }[] }).purchaseOrders ?? [];
      setDone(group.supplierName ?? t('states.nameMissing'));
      onOrdered?.(made.map((p) => p.poId));
      await load();
    },
    [client, workspaceId, load, onOrdered],
  );

  const hide = useCallback(
    async (line: ReorderLine) => {
      setWriteError(null);
      const res = await client.call('reorder_policy_set', { workspaceId, itemId: line.itemId, dismissedUntil: hideUntil(), idempotencyKey: newKey() });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return;
      }
      await load();
    },
    [client, workspaceId, load],
  );

  const openPolicy = useCallback(
    async (line: ReorderLine) => {
      setWriteError(null);
      const res = await client.call('reorder_policy_list', { workspaceId, itemId: line.itemId });
      const rows = isErr(res.body) ? [] : ((res.body as { policies?: Record<string, unknown>[] }).policies ?? []);
      const row = rows.find((r) => (r.locationId ?? null) === line.locationId);
      const q = (v: unknown) => (typeof v === 'number' ? String(v) : '');
      setPolicy({
        point: line.locationId === null ? '' : q(row?.reorderPointQty ?? line.reorderPointQty),
        max: q(row?.maxQty),
        multiple: q(row?.orderMultiple),
        buyOnOrder: row?.buyOnOrder === true ? 'yes' : 'no',
      });
      setPolicyFor(line);
    },
    [client, workspaceId],
  );

  const savePolicy = useCallback(async () => {
    if (policyFor === null) return;
    const q = (v: string) => (v.trim() === '' ? null : Math.trunc(Number(v)));
    setWriteError(null);
    const res = await client.call('reorder_policy_set', {
      workspaceId,
      itemId: policyFor.itemId,
      ...(policyFor.locationId !== null ? { locationId: policyFor.locationId, reorderPointQty: q(policy.point) } : { buyOnOrder: policy.buyOnOrder === 'yes' }),
      maxQty: q(policy.max),
      orderMultiple: q(policy.multiple),
      idempotencyKey: newKey(),
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    setPolicyFor(null);
    await load();
  }, [client, workspaceId, policyFor, policy, load]);

  const empty = data !== null && data.groups.length === 0 && data.unassigned.length === 0;

  return (
    <div className="req-reorder">
      {failed && <ErrorBanner message={t('requisitions.reorder.failed')} onRetry={() => void load()} context="read" />}
      {writeError !== null && <ErrorBanner error={writeError} message={refusalText(t, writeError, { own: 'requisitions.errors' })} />}
      {done !== null && (
        <p className="req-muted" role="status">
          {t('requisitions.reorder.drafted', { supplier: done })}
        </p>
      )}
      {empty && !loading && (
        <EmptyState title={t('requisitions.reorder.empty')} action={onOpenItems ? { label: t('requisitions.reorder.emptyCta'), onClick: onOpenItems } : undefined} />
      )}
      {(data?.groups ?? []).map((g) => (
        <section key={g.supplierContactId} className="req-reorder-group" aria-label={g.supplierName ?? t('states.nameMissing')}>
          <header className="req-reorder-head">
            <h3 className="req-lines-title">{g.supplierName ?? t('states.nameMissing')}</h3>
            <span className="t-num req-muted">{g.unpricedLines > 0 ? t('states.priceMissing') : g.totals.map((x) => formatMoney(x.totalRappen, x.currency)).join(' · ')}</span>
            <button type="button" className="btn btn--primary" disabled={!canWrite} onClick={() => void order(g)}>
              {t('requisitions.reorder.order')}
            </button>
          </header>
          <ReorderTable
            // Mounted anew when a supplier's block goes: the blocks share one list of columns, offered once in the gear.
            key={data?.groups.length}
            id="requisition-reorder"
            lines={g.lines}
            caption={t('requisitions.reorder.caption', { supplier: g.supplierName ?? '' })}
            // «Bestellung anlegen» orders every line of the supplier: none may be out of sight.
            filterable={false}
            canWrite={canWrite}
            onPolicy={openPolicy}
            onHide={hide}
          />
        </section>
      ))}
      {(data?.unassigned.length ?? 0) > 0 && (
        <section className="req-reorder-group" aria-label={t('requisitions.reorder.noSupplier')}>
          <header className="req-reorder-head">
            <h3 className="req-lines-title">{t('requisitions.reorder.noSupplier')}</h3>
          </header>
          <ReorderTable
            id="requisition-reorder-unassigned"
            name={t('requisitions.reorder.noSupplier')}
            lines={data?.unassigned ?? []}
            caption={t('requisitions.reorder.noSupplier')}
            canWrite={canWrite}
            onPolicy={openPolicy}
            onHide={hide}
          />
        </section>
      )}
      {policyFor !== null && (
        <DetailDrawer
          open
          onClose={() => setPolicyFor(null)}
          title={policyFor.itemName}
          closeLabel={t('requisitions.action.back')}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setPolicyFor(null)}>
                {t('requisitions.action.back')}
              </button>
              <button type="button" className="btn btn--primary" disabled={!canWrite} onClick={() => void savePolicy()}>
                {t('requisitions.action.save')}
              </button>
            </>
          }
        >
          {writeError !== null && <ErrorBanner error={writeError} message={refusalText(t, writeError, { own: 'requisitions.errors' })} />}
          <div className="form-stack">
            {policyFor.locationId !== null && (
              <Field label={t('requisitions.reorder.col.point')}>
                <input className="field" type="number" min={0} value={policy.point} onChange={(e) => setPolicy({ ...policy, point: e.target.value })} />
              </Field>
            )}
            <Field label={t('requisitions.reorder.max')}>
              <input className="field" type="number" min={0} value={policy.max} onChange={(e) => setPolicy({ ...policy, max: e.target.value })} />
            </Field>
            <Field label={t('requisitions.reorder.multiple')}>
              <input className="field" type="number" min={1} value={policy.multiple} onChange={(e) => setPolicy({ ...policy, multiple: e.target.value })} />
            </Field>
            {policyFor.locationId === null && (
              <Field label={t('requisitions.reorder.buyOnOrder')}>
                <Segmented
                  options={[
                    { value: 'no', label: t('requisitions.reorder.fromStock') },
                    { value: 'yes', label: t('requisitions.reorder.perOrder') },
                  ]}
                  value={policy.buyOnOrder}
                  onChange={(v) => setPolicy({ ...policy, buyOnOrder: v })}
                  label={t('requisitions.reorder.buyOnOrder')}
                />
              </Field>
            )}
          </div>
        </DetailDrawer>
      )}
    </div>
  );
}
