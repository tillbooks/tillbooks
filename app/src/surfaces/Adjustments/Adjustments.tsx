/**
 * J05, Inventory -> Adjustments / Bestandeskorrekturen (`/inventory-adjustments`): the surface over the
 * reason-coded manual adjustment ledger. The list shows every adjustment (date, item, location, signed
 * quantity, reason, note, reverse action). A "New adjustment" drawer posts a single reason-coded change
 * through `inventory_adjust`, which mints ONE J02 movement (movement_type adjustment) and records its
 * reason; a Reverse action posts the linked opposite-sign correction through `inventory_adjust_reverse`.
 *
 * On-hand is never written here: every quantity change is a J02 movement, and this surface only ever
 * calls the J05 verbs (never a stock table). Signed quantity is shown as glyph + sign, never colour
 * alone (WCAG 2.2 AA); no new colour token (design-canon). The reason picker shows only active codes and
 * marks the ones that require a note.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 Phase 2, 2026-08-24)
 *
 * The ledger is the shared `DataTable` (frame overflow, sticky header, density and the five states in
 * one place); the signed quantity is a numeric, right-aligned `.t-num` cell and a reversed row dims and
 * strikes through the `rowClassName` hook. The page header and the primary action are the shared
 * `SurfaceHeader`; the create form is the shared `DetailDrawer` (focus trap, Escape, scrim) and the
 * reverse confirm is the shared `Modal`. A `FilterBar` searches the ledger client-side over item,
 * location, reason and note, so a long adjustment history stays findable and a filtered-empty list is
 * never a dead end. The per-surface CSS that duplicated the table, the drawer chrome and the button set
 * is gone; what remains is genuinely Adjustments-specific: the signed-quantity weight, the reversed-row
 * state, the reason badge and the drawer form fields.
 *
 * No `Provenance` (C3): the J05 read model carries no created-by/created-at line to show. No
 * `ConsequenceLine` (C4): the J05 verbs carry no engine consequence sentence to render.
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): capabilities fail open and the
 * engine is the real gate. Write controls disable behind `manage_master_data`; a click that slips
 * through still surfaces the engine's own `permission_denied`.
 */
import { allLots } from '../../lib/lotPages';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptDay, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { DateField } from '../../components/DateField';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { Link } from 'react-router-dom';
import { TableGear, useAllRows, useTableList, type RowPage, type TableColumn } from '../../components/TableList';
import { DetailDrawer } from '../../components/DetailDrawer';
import { Modal } from '../../components/Modal';
import { FilterBar } from '../../components/FilterBar';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { Status } from '../../components/Status';
import './Adjustments.css';
import { parseStockQty } from '../../lib/stockInput';
import { bookToday } from '../../lib/bookDay';

/** The J05 rejection codes with a surface-scoped message. Others fall through to the global mapping. */
const J05_ERROR_CODES = new Set([
  'reason_inactive',
  'no_active_reasons',
  'note_required',
  'insufficient_stock',
  'invalid_qty',
  'period_locked',
  'already_reversed',
]);

const newKey = (): string => crypto.randomUUID();
/** The most the verb answers in one page. */
const PAGE = 500;
const adjustmentKey = (a: Adjustment): string => a.id;

interface Reason {
  id: string;
  code: string;
  name: string;
  requiresNote: boolean;
}
interface Named {
  id: string;
  name: string;
}
interface Adjustment {
  id: string;
  batchId: string | null;
  itemName: string;
  locationName: string;
  qtyDelta: number;
  reasonCode: string;
  reasonName: string;
  note: string | null;
  effectiveDate: string;
  reversesAdjustmentId: string | null;
  reversedByAdjustmentId: string | null;
}

function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v : fallback;
}
function parseReason(raw: unknown): Reason | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return { id: r.id, code: str(r.code), name: str(r.name), requiresNote: r.requiresNote === true };
}
function parseNamed(raw: unknown): Named | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return { id: r.id, name: str(r.name, r.id) };
}
function parseAdjustment(raw: unknown): Adjustment | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    batchId: typeof r.batchId === 'string' ? r.batchId : null,
    itemName: str(r.itemName, str(r.itemId)),
    locationName: str(r.locationName, str(r.locationId)),
    qtyDelta: typeof r.qtyDelta === 'number' ? r.qtyDelta : 0,
    reasonCode: str(r.reasonCode),
    reasonName: str(r.reasonName),
    note: typeof r.note === 'string' ? r.note : null,
    effectiveDate: str(r.effectiveDate),
    reversesAdjustmentId: typeof r.reversesAdjustmentId === 'string' ? r.reversesAdjustmentId : null,
    reversedByAdjustmentId: typeof r.reversedByAdjustmentId === 'string' ? r.reversedByAdjustmentId : null,
  };
}

interface NewDraft {
  itemId: string;
  locationId: string;
  /** lg-adj-lot: the lot a lot-tracked item's correction names ('' for none). */
  lotId: string;
  qtyDelta: string;
  reasonCodeId: string;
  note: string;
  unitCostMinor: string;
}
const emptyNew = (): NewDraft => ({
  itemId: '',
  locationId: '',
  lotId: '',
  qtyDelta: '',
  reasonCodeId: '',
  note: '',
  unitCostMinor: '',
});

interface ReverseDraft {
  adjustmentId: string;
  reasonCodeId: string;
  note: string;
}

export function Adjustments() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);
  const canCancel = canWrite && can(CAP.cancelBookings);

  const [reasons, setReasons] = useState<Reason[]>([]);
  const [items, setItems] = useState<Named[]>([]);
  const [locations, setLocations] = useState<Named[]>([]);
  const [loading, setLoading] = useState(true);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [query, setQuery] = useState('');

  const [newDrawer, setNewDrawer] = useState(false);
  const kept = useKeptForm(workspaceId, 'adjustments.new', { onAct: () => setWriteError(null) });
  const [newDraft, setNewDraft] = useKept<NewDraft>(kept, 'draft', emptyNew);
  const [effectiveDate, setEffectiveDate, seedDate] = useKeptDay(kept, 'effectiveDate', bookToday);
  // lg-adj-lot: the lots of the chosen item (J01 lot_list). Empty for an item without lots, which shows
  // no lot field; a lot item's correction names its lot, as J02 demands (lot_required).
  const [lots, setLots] = useState<{ id: string; number: string }[]>([]);
  useEffect(() => {
    if (workspaceId === null || newDraft.itemId === '') {
      setLots([]);
      return;
    }
    let live = true;
    void allLots(client, { workspaceId, itemId: newDraft.itemId }).then((res) => {
      if (!live) return;
      const rows = isErr(res.body) ? [] : ((res.body as { lots?: unknown }).lots ?? []);
      setLots(
        Array.isArray(rows)
          ? rows
              .filter((r): r is Record<string, unknown> => r !== null && typeof r === 'object')
              .map((r) => ({ id: String(r.id ?? ''), number: String(r.number ?? '') }))
          : [],
      );
    });
    return () => {
      live = false;
    };
  }, [client, workspaceId, newDraft.itemId]);
  const [reverseDraft, setReverseDraft] = useState<ReverseDraft | null>(null);
  // Above every early return (round-2 critic blocker): a hook after `if (denied) return` changes the hook
  // count between renders and blanks the page instead of showing the permission panel.
  const noReasonsId = useId();

  const localError = useCallback(
    (e: Err | null): string | undefined =>
      e !== null && J05_ERROR_CODES.has(e.error) ? refusalText(t, e, { own: 'adjustments.errors' }) : undefined,
    [t],
  );

  // Every page of the ledger, so that a search, a sort and a filter look at all of it.
  const read = useCallback(
    async ({ offset }: { offset: number }): Promise<RowPage<Adjustment> | Err> => {
      const { body } = await client.call('inventory_adjust_list', { workspaceId, limit: PAGE, offset });
      if (isErr(body)) return body;
      const { items: page, total } = body as { items?: unknown; total?: unknown };
      return { rows: Array.isArray(page) ? page.map(parseAdjustment).filter((a): a is Adjustment => a !== null) : [], total: typeof total === 'number' ? total : 0 };
    },
    [client, workspaceId],
  );
  const ledger = useAllRows(workspaceId === null ? null : read);
  const { reload } = ledger;
  const denied = ledger.error?.error === 'permission_denied';
  const failed = ledger.error !== undefined && !denied;

  const seq = useRef(0);
  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    const mine = ++seq.current;
    setLoading(true);
    const [reasonRes, itemRes, locRes] = await Promise.all([
      client.call('inventory_reason_list', { workspaceId, activeOnly: true }),
      client.call('list_items', { workspaceId }),
      // lg-loc-archived: the picker offers active locations only (the engine refuses an inbound booking
      // into an archived one with location_archived).
      client.call('location_list', { workspaceId, active: true }),
    ]);
    if (mine !== seq.current) return; // a newer read, or another company's
    const rsn = isErr(reasonRes.body) ? [] : (reasonRes.body as { reasons?: unknown }).reasons;
    setReasons(Array.isArray(rsn) ? rsn.map(parseReason).filter((r): r is Reason => r !== null) : []);
    const its = isErr(itemRes.body) ? [] : (itemRes.body as { items?: unknown }).items;
    setItems(Array.isArray(its) ? its.map(parseNamed).filter((i): i is Named => i !== null) : []);
    const locs = isErr(locRes.body) ? [] : (locRes.body as { locations?: unknown }).locations;
    setLocations(Array.isArray(locs) ? locs.map(parseNamed).filter((l): l is Named => l !== null) : []);
    setLoading(false);
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const selectedReason = useMemo(
    () => reasons.find((r) => r.id === newDraft.reasonCodeId) ?? null,
    [reasons, newDraft.reasonCodeId],
  );

  const q = query.trim().toLowerCase();
  // Search over the columns a human scans by: item, location, reason and note.
  const keep = useCallback(
    (a: Adjustment) => q === '' || [a.itemName, a.locationName, a.reasonCode, a.reasonName, a.note ?? ''].join(' ').toLowerCase().includes(q),
    [q],
  );
  const columns = useMemo<TableColumn<Adjustment>[]>(
    () => [
      { key: 'date', header: t('adjustments.col.date'), kind: 'date', value: (a) => a.effectiveDate },
      { key: 'item', name: true, header: t('adjustments.col.item'), value: (a) => a.itemName },
      { key: 'location', header: t('adjustments.col.location'), kind: 'category', value: (a) => a.locationName },
      // The sign stands with the number, never colour alone.
      { key: 'qty', header: t('adjustments.col.qty'), kind: 'number', value: (a) => a.qtyDelta, render: (a) => <span className="adj-qty">{a.qtyDelta > 0 ? `+${a.qtyDelta}` : a.qtyDelta}</span> },
      {
        key: 'reason',
        header: t('adjustments.col.reason'),
        kind: 'category',
        value: (a) => `${a.reasonCode} ${a.reasonName}`,
        render: (a) => (
          <>
            <span className="adj-code">{a.reasonCode}</span> {a.reasonName}
          </>
        ),
      },
      { key: 'note', header: t('adjustments.col.note'), value: (a) => a.note, render: (a) => <span className="adj-note">{a.note ?? ''}</span> },
      {
        key: 'state',
        header: t('adjustments.col.state'),
        kind: 'status',
        // A reversed adjustment says so as the one Status word (K-22); a live one has nothing to add.
        value: (a) => (a.reversedByAdjustmentId !== null ? t('adjustments.reversed') : null),
        render: (a) => (a.reversedByAdjustmentId !== null ? <Status kind="inactive" label={t('adjustments.reversed')} /> : null),
      },
    ],
    [t],
  );
  const list = useTableList<Adjustment>({ id: 'stock-adjustments', columns, rows: ledger.rows, rowKey: adjustmentKey, loads: ledger.loads, keep });

  // lg-mv-double: one idempotency key per entry (`lib/keptEntry.ts`; a reversal: per open drawer)
  // and one write in flight at a time, so a double click books once.
  const reverseDrawerKey = useRef(newKey());
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const guarded = async (write: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    try {
      await write();
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  const submitNew = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    // lg-mv-input: whole units, signed; "1,5" is refused, never booked as 1.
    const qty = parseStockQty(newDraft.qtyDelta, { signed: true }) ?? Number.NaN;
    if (!Number.isInteger(qty) || qty === 0) {
      setWriteError({ error: 'invalid_qty' } as Err);
      return;
    }
    const unitCost = newDraft.unitCostMinor.trim() === '' ? undefined : Number.parseInt(newDraft.unitCostMinor, 10);
    const res = await client.call('inventory_adjust', {
      idempotencyKey: kept.key(),
      workspaceId,
      itemId: newDraft.itemId,
      locationId: newDraft.locationId,
      lotId: newDraft.lotId === '' ? undefined : newDraft.lotId,
      qtyDelta: qty,
      reasonCodeId: newDraft.reasonCodeId,
      note: newDraft.note.trim() === '' ? undefined : newDraft.note.trim(),
      unitCostMinor: unitCost,
      effectiveDate,
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    setNewDrawer(false);
    reload();
  }, [client, workspaceId, newDraft, effectiveDate, reload, kept]);

  const submitReverse = useCallback(async () => {
    if (workspaceId === null || reverseDraft === null) return;
    setWriteError(null);
    const res = await client.call('inventory_adjust_reverse', {
      workspaceId,
      adjustmentId: reverseDraft.adjustmentId,
      reasonCodeId: reverseDraft.reasonCodeId,
      note: reverseDraft.note.trim() === '' ? undefined : reverseDraft.note.trim(),
      idempotencyKey: reverseDrawerKey.current,
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    reverseDrawerKey.current = newKey();
    setReverseDraft(null);
    reload();
  }, [client, workspaceId, reverseDraft, reload]);

  if (workspaceId === null) return <NoWorkspaceState body={t('adjustments.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('adjustments.title')} />;

  const noReasons = reasons.length === 0;

  // K-21: Stornieren, a destructive verb, sits behind the row's overflow, never a button on the row.
  const adjustmentActions = (a: Adjustment) =>
    a.reversedByAdjustmentId !== null
      ? []
      : [
          {
            key: 'reverse',
            label: t('adjustments.reverse'),
            danger: true,
            disabled: noReasons,
            onSelect: () => {
              setWriteError(null);
              reverseDrawerKey.current = newKey();
              setReverseDraft({ adjustmentId: a.id, reasonCodeId: '', note: '' });
            },
          },
        ];

  const headerActions = (
    <button
      type="button"
      className="btn btn--primary"
      disabled={!canWrite || noReasons}
      aria-describedby={noReasons && !loading ? noReasonsId : undefined}
      onClick={() => {
        setWriteError(null);
        seedDate(bookToday());
        setNewDrawer(true);
      }}
    >
      {t('adjustments.new')}
    </button>
  );

  return (
    <div className="adj">
      <SurfaceHeader
        title={t('adjustments.title')}
        help={<SurfaceHelp surface="Adjustments" />}
        actions={
          <>
            {headerActions}
            <TableGear />
          </>
        }
        {...(ledger.loading ? {} : list.count)}
      />

      {noReasons && !loading && (
        <p id={noReasonsId} className="lock-note">
          {t('adjustments.noReasonsHint')} <Link to="/inventory-reason-codes">{t('adjustments.noReasonsLink')}</Link>
        </p>
      )}

      {failed && <ErrorBanner context="read" message={t('adjustments.error.transport')} onRetry={reload} />}
      {writeError && reverseDraft === null && !newDrawer && (
        <ErrorBanner error={writeError} message={localError(writeError)} />
      )}

      {ledger.rows.length > 0 && (
        <FilterBar
          searchValue={query}
          onSearchChange={setQuery}
          searchLabel={t('adjustments.search')}
          searchPlaceholder={t('adjustments.searchPlaceholder')}
          onClear={() => setQuery('')}
          clearLabel={t('adjustments.clear')}
        />
      )}

      {/* An unread ledger is not an empty one. */}
      {(!failed || ledger.rows.length > 0) && (
        <DataTable
          list={list}
          caption={t('adjustments.title')}
          loading={ledger.loading}
          skeletonRows={5}
          rowClassName={(a) => (a.reversedByAdjustmentId !== null ? 'adj-row--reversed' : undefined)}
          rowActions={canCancel ? adjustmentActions : undefined}
          rowActionsLabel={(a) => t('adjustments.rowActions', { item: a.itemName })}
          emptyState={
            query.trim() !== '' ? (
              <EmptyState filtered={{ onClear: () => setQuery(''), clearLabel: t('adjustments.clear') }} />
            ) : (
              <EmptyState
                title={t('adjustments.empty.title')}
                hint={t('adjustments.empty.hint')}
                {...(canWrite && !noReasons
                  ? {
                      action: {
                        label: t('adjustments.new'),
                        onClick: () => {
                          setWriteError(null);
                          seedDate(bookToday());
                          setNewDrawer(true);
                        },
                      },
                    }
                  : {})}
              />
            )
          }
        />
      )}

      {newDrawer && (
        <DetailDrawer
          open
          onClose={() => setNewDrawer(false)}
          title={t('adjustments.form.title')}
          closeLabel={t('adjustments.close')}
          kept={kept}
          footer={
            <>
              <button type="button" className="btn btn--secondary" onClick={() => setNewDrawer(false)}>
                {t('adjustments.close')}
              </button>
              <button type="button" className="btn btn--primary" disabled={!canWrite || saving} onClick={() => void guarded(submitNew)}>
                {t('adjustments.post')}
              </button>
            </>
          }
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('adjustments.form.item')}>
            <Select
              id="adj-item"
              value={newDraft.itemId}
              onChange={(value) => setNewDraft({ ...newDraft, itemId: value, lotId: '' })}
              options={[
                { value: '', label: t('adjustments.form.choose') },
                ...items.map((i) => ({ value: i.id, label: i.name })),
              ]}
              ariaLabel={t('adjustments.form.item')}
            />
          </Field>
          <Field label={t('adjustments.form.location')}>
            <Select
              id="adj-loc"
              value={newDraft.locationId}
              onChange={(value) => setNewDraft({ ...newDraft, locationId: value })}
              options={[
                { value: '', label: t('adjustments.form.choose') },
                ...locations.map((l) => ({ value: l.id, label: l.name })),
              ]}
              ariaLabel={t('adjustments.form.location')}
            />
          </Field>
          {(lots.length > 0 || newDraft.lotId !== '') && (
            <Field label={t('adjustments.form.lot')}>
              <Select
                id="adj-lot"
                value={newDraft.lotId}
                onChange={(value) => setNewDraft({ ...newDraft, lotId: value })}
                options={[{ value: '', label: t('adjustments.form.choose') }, ...lots.map((l) => ({ value: l.id, label: l.number }))]}
                ariaLabel={t('adjustments.form.lot')}
              />
            </Field>
          )}
          <Field label={t('adjustments.form.qty')} hint={t('adjustments.form.qtyHint')}>
            <input
              id="adj-qty"
              className="field"
              type="number"
              value={newDraft.qtyDelta}
              onChange={(e) => setNewDraft({ ...newDraft, qtyDelta: e.target.value })}
            />
          </Field>
          <Field
            label={t('adjustments.form.reason')}
            info={selectedReason?.requiresNote ? t('adjustments.form.noteRequiredHint') : undefined}
          >
            <Select
              id="adj-reason"
              value={newDraft.reasonCodeId}
              onChange={(value) => setNewDraft({ ...newDraft, reasonCodeId: value })}
              options={[
                { value: '', label: t('adjustments.form.choose') },
                ...reasons.map((r) => ({ value: r.id, label: `${r.code} · ${r.name}` })),
              ]}
              ariaLabel={t('adjustments.form.reason')}
            />
          </Field>
          <Field label={t('adjustments.form.note')}>
            <input
              id="adj-note"
              className="field"
              value={newDraft.note}
              onChange={(e) => setNewDraft({ ...newDraft, note: e.target.value })}
            />
          </Field>
          <Field label={t('adjustments.form.unitCost')}>
            <input
              id="adj-cost"
              className="field"
              type="number"
              min="0"
              value={newDraft.unitCostMinor}
              onChange={(e) => setNewDraft({ ...newDraft, unitCostMinor: e.target.value })}
            />
          </Field>
          <Field label={t('adjustments.form.date')}>
            <DateField
              draft
              id="adj-date"
              value={effectiveDate || null}
              onChange={(iso) => setEffectiveDate(iso ?? '')}
            />
          </Field>
          </div>
        </DetailDrawer>
      )}

      <Modal
        open={reverseDraft !== null}
        onClose={() => setReverseDraft(null)}
        title={t('adjustments.reverseForm.title')}
        closeLabel={t('adjustments.close')}
        footer={
          <>
            <button type="button" className="btn btn--secondary" onClick={() => setReverseDraft(null)}>
              {t('adjustments.close')}
            </button>
            <button type="button" className="btn btn--primary" disabled={!canCancel || saving} onClick={() => void guarded(submitReverse)}>
              {t('adjustments.reverseForm.confirm')}
            </button>
          </>
        }
      >
        {reverseDraft !== null && (
          <>
            {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
            <div className="form-stack">
            <Field label={t('adjustments.reverseForm.reason')}>
              <Select
                id="adj-rev-reason"
                value={reverseDraft.reasonCodeId}
                onChange={(value) => setReverseDraft({ ...reverseDraft, reasonCodeId: value })}
                options={[
                  { value: '', label: t('adjustments.form.choose') },
                  ...reasons.map((r) => ({ value: r.id, label: `${r.code} · ${r.name}` })),
                ]}
                ariaLabel={t('adjustments.reverseForm.reason')}
              />
            </Field>
            <Field label={t('adjustments.reverseForm.note')}>
              <input
                id="adj-rev-note"
                className="field"
                value={reverseDraft.note}
                onChange={(e) => setReverseDraft({ ...reverseDraft, note: e.target.value })}
              />
            </Field>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}
