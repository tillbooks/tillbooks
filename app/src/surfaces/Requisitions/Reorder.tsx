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
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner } from '../../components/states';
import { refusalText } from '../../components/states/refusalText';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import { IconButton } from '../../components/IconButton';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Field } from '../../components/Field';
import { Segmented } from '../../components/Segmented';

interface ReorderLine {
  itemId: string;
  itemName: string;
  sku: string | null;
  unit: string | null;
  locationId: string | null;
  onHandQty: number;
  incomingQty: number;
  reorderPointQty: number;
  suggestedQty: number;
  unitPriceRappen: number | null;
  currency: string | null;
}

interface SupplierGroup {
  supplierContactId: string;
  supplierName: string | null;
  lines: ReorderLine[];
  estimatedTotalRappen: number;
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
    itemName: str(r.itemName) ?? r.itemId,
    sku: str(r.sku),
    unit: str(r.unit),
    locationId: str(r.locationId),
    onHandQty: num(r.onHandQty),
    incomingQty: num(r.incomingQty),
    reorderPointQty: num(r.reorderPointQty),
    suggestedQty: num(r.suggestedQty),
    unitPriceRappen: typeof r.unitPriceRappen === 'number' ? r.unitPriceRappen : null,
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
      estimatedTotalRappen: num(g.estimatedTotalRappen),
    }));
  const unassigned = Array.isArray(b.unassigned) ? b.unassigned.map(parseLine).filter((l): l is ReorderLine => l !== null) : [];
  return { groups, unassigned };
}

/** Tomorrow plus 30 days, the hide horizon: the item comes back by itself if it is still short then. */
function hideUntil(): string {
  const d = new Date();
  d.setDate(d.getDate() + 30);
  return d.toISOString().slice(0, 10);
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
      setDone(group.supplierName ?? group.supplierContactId);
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

  const columns = (withHide: boolean): DataTableColumn<ReorderLine>[] => [
    { key: 'item', header: t('requisitions.reorder.col.item'), render: (l) => l.itemName },
    { key: 'onHand', header: t('requisitions.reorder.col.onHand'), numeric: true, render: (l) => String(l.onHandQty) },
    { key: 'incoming', header: t('requisitions.reorder.col.incoming'), numeric: true, render: (l) => String(l.incomingQty) },
    { key: 'point', header: t('requisitions.reorder.col.point'), numeric: true, render: (l) => String(l.reorderPointQty) },
    { key: 'qty', header: t('requisitions.reorder.col.qty'), numeric: true, render: (l) => `${l.suggestedQty}${l.unit ? ` ${l.unit}` : ''}` },
    {
      key: 'price',
      header: t('requisitions.reorder.col.price'),
      numeric: true,
      render: (l) => (l.unitPriceRappen === null ? '' : formatMoney(l.unitPriceRappen * l.suggestedQty, l.currency ?? 'CHF')),
    },
    ...(withHide
      ? [
          {
            key: 'hide',
            header: '',
            render: (l: ReorderLine) => (
              <>
                <IconButton icon="edit" context={t('requisitions.reorder.policy', { item: l.itemName })} disabled={!canWrite} onClick={() => void openPolicy(l)} />
                <IconButton icon="hide" context={t('requisitions.reorder.hide', { item: l.itemName })} disabled={!canWrite} onClick={() => void hide(l)} />
              </>
            ),
          },
        ]
      : []),
  ];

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
        <section key={g.supplierContactId} className="req-reorder-group" aria-label={g.supplierName ?? g.supplierContactId}>
          <header className="req-reorder-head">
            <h3 className="req-lines-title">{g.supplierName ?? g.supplierContactId}</h3>
            <span className="t-num req-muted">{formatMoney(g.estimatedTotalRappen, g.lines[0]?.currency ?? 'CHF')}</span>
            <button type="button" className="btn btn--primary" disabled={!canWrite} onClick={() => void order(g)}>
              {t('requisitions.reorder.order')}
            </button>
          </header>
          <DataTable
            columns={columns(true)}
            rows={g.lines}
            rowKey={(l) => `${l.itemId}:${l.locationId ?? ''}`}
            caption={t('requisitions.reorder.caption', { supplier: g.supplierName ?? '' })}
            loading={false}
          />
        </section>
      ))}
      {(data?.unassigned.length ?? 0) > 0 && (
        <section className="req-reorder-group" aria-label={t('requisitions.reorder.noSupplier')}>
          <header className="req-reorder-head">
            <h3 className="req-lines-title">{t('requisitions.reorder.noSupplier')}</h3>
          </header>
          <DataTable
            columns={columns(true)}
            rows={data?.unassigned ?? []}
            rowKey={(l) => `${l.itemId}:${l.locationId ?? ''}`}
            caption={t('requisitions.reorder.noSupplier')}
            loading={false}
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
