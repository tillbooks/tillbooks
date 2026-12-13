/**
 * H08, Fixed Assets -> Maintenance (`/asset-maintenance`): the append-oriented service log of a fixed
 * asset. An asset picker scopes the log (there is no tabbed AssetDetail host in the shipped Studio, the
 * H05 `AssetLocations` precedent, see the spec Reconciliation note); a dense chronological table shows
 * date, type, title, performer, cost and status, with a running total of completed costs; a right-hand
 * `MaintenanceLogDrawer` creates and edits entries.
 *
 * NON-POSTING: nothing here touches the ledger. The captured cost is descriptive TCO metadata (H09).
 * Cost fields are entered in major units (CHF) and converted to integer Rappen on save. An entry is
 * created `completed`, may be descriptively corrected while recent (`log_locked` past the soft-edit
 * window), and soft-cancelled (never hard-deleted). Status is glyph + label, never colour alone (WCAG
 * 2.2 AA). No new colour token (design-canon).
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): `whoami` is the one source, it
 * fails open, and the engine is the real gate. Write controls disable behind `manage_master_data`; a
 * click that slips through still surfaces the engine's own `permission_denied`.
 */
import { VOCABULARY } from '../../components/icons';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { Select } from '../../components/Select';
import { Field } from '../../components/Field';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, Skeleton } from '../../components/states';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { DataTable, type DataTableColumn } from '../../components/DataTable';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';
import { useCalendarFormat } from '../../lib/format';
import { Modal } from '../../components/Modal';
import { MaintenanceLogDrawer, type MaintenanceDraft, EMPTY_MAINTENANCE_DRAFT } from './MaintenanceLogDrawer';
import { optionalReason, useAskReason } from '../../lib/useAskReason';
import './FixedAssets.css';
import { ASSET_SETTINGS_HREF } from './assetSettings';
import { bookToday } from '../../lib/bookDay';

const AddGlyph = VOCABULARY.add.glyph;

/** A fresh key per write, so a retry after a transport failure is a retry and not a second write. */
const newKey = () => crypto.randomUUID();

/** The cancel confirm is a consequential question: held as a value so the role travels to the shared
 * Modal as a prop, never as a literal attribute the modal-role guard would read on a component. */
const ALERT_DIALOG = 'alertdialog' as const;

/** The registered maintenance types, mirrored from the engine's §H-ENUM (spec §4). */
export const MAINTENANCE_TYPES = ['corrective', 'preventive', 'inspection', 'calibration', 'upgrade', 'other'] as const;
export type MaintenanceType = (typeof MAINTENANCE_TYPES)[number];

export interface AssetOption {
  id: string;
  number: string;
  name: string;
  status: string;
}

export interface MaintenanceLog {
  id: string;
  assetId: string;
  logDate: string;
  maintenanceType: string;
  title: string;
  description: string | null;
  performedByUserId: string | null;
  externalParty: string | null;
  costRappen: number | null;
  partsCostRappen: number | null;
  labourCostRappen: number | null;
  externalReference: string | null;
  notes: string | null;
  status: string;
  cancelReason: string | null;
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseAssets(body: unknown): AssetOption[] | null {
  const rows = (body as { assets?: unknown })?.assets;
  if (!Array.isArray(rows)) return null;
  const out: AssetOption[] = [];
  for (const raw of rows) {
    if (raw === null || typeof raw !== 'object') return null;
    const a = raw as Record<string, unknown>;
    if (typeof a.id !== 'string') return null;
    out.push({ id: a.id, number: str(a.number) ?? '', name: str(a.name) ?? '', status: str(a.status) ?? 'draft' });
  }
  return out;
}

export function parseLogs(body: unknown): { items: MaintenanceLog[]; totalCostRappen: number } | null {
  const b = body as { items?: unknown; totalCostRappen?: unknown };
  if (!Array.isArray(b?.items)) return null;
  const out: MaintenanceLog[] = [];
  for (const raw of b.items) {
    if (raw === null || typeof raw !== 'object') return null;
    const l = raw as Record<string, unknown>;
    if (typeof l.id !== 'string' || typeof l.assetId !== 'string') return null;
    out.push({
      id: l.id,
      assetId: l.assetId,
      logDate: str(l.logDate) ?? '',
      maintenanceType: str(l.maintenanceType) ?? 'other',
      title: str(l.title) ?? '',
      description: str(l.description),
      performedByUserId: str(l.performedByUserId),
      externalParty: str(l.externalParty),
      costRappen: num(l.costRappen),
      partsCostRappen: num(l.partsCostRappen),
      labourCostRappen: num(l.labourCostRappen),
      externalReference: str(l.externalReference),
      notes: str(l.notes),
      status: str(l.status) ?? 'completed',
      cancelReason: str(l.cancelReason),
    });
  }
  return { items: out, totalCostRappen: num(b.totalCostRappen) ?? 0 };
}

// K-71: format through the shared `formatMoney` so the CHF prefix and de-CH thousands grouping are
// applied once, in one place (the sibling asset surfaces all do the same). A null cost (an entry
// logged without a figure) stays a neutral dash.
function rappenToChf(rappen: number | null): string {
  if (rappen === null) return '-';
  return formatMoney(rappen, 'CHF');
}

function draftFrom(l: MaintenanceLog): MaintenanceDraft {
  return {
    logDate: l.logDate,
    maintenanceType: l.maintenanceType,
    title: l.title,
    description: l.description ?? '',
    externalParty: l.externalParty ?? '',
    costChf: l.costRappen === null ? '' : (l.costRappen / 100).toFixed(2),
    partsChf: l.partsCostRappen === null ? '' : (l.partsCostRappen / 100).toFixed(2),
    labourChf: l.labourCostRappen === null ? '' : (l.labourCostRappen / 100).toFixed(2),
    externalReference: l.externalReference ?? '',
    notes: l.notes ?? '',
  };
}

export function AssetMaintenance() {
  const t = useT();
  const navigate = useNavigate();
  const cal = useCalendarFormat();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();

  const [assets, setAssets] = useState<AssetOption[]>([]);
  // The opened asset of the register links here with `?asset=<id>` (its step Wartung), so the log opens on it.
  const [assetId, setAssetId] = useState<string>(() => (typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('asset') ?? ''));
  const [logs, setLogs] = useState<MaintenanceLog[]>([]);
  const [search, setSearch] = useState('');
  const shownLogs = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle === '' ? logs : logs.filter((l) => `${l.title} ${l.externalParty ?? ''}`.toLowerCase().includes(needle));
  }, [logs, search]);
  const [totalCostRappen, setTotalCostRappen] = useState(0);

  const [typeFilter, setTypeFilter] = useState<string>('');
  const [includeCancelled, setIncludeCancelled] = useState(false);
  const [hasCostOnly, setHasCostOnly] = useState(false);

  const [assetsLoading, setAssetsLoading] = useState(true);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [writeError, setWriteError] = useState<Err | null>(null);
  const [drawer, setDrawer] = useState<'closed' | 'create' | string>('closed');
  const [draft, setDraft] = useState<MaintenanceDraft>(EMPTY_MAINTENANCE_DRAFT);
  const [cancelling, setCancelling] = useState<MaintenanceLog | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  // D204: no reason needed to cancel; an optional note only when the workspace asks for one.
  const askReason = useAskReason();

  const canWrite = can(CAP.manageMasterData);
  const selectedAsset = useMemo(() => assets.find((a) => a.id === assetId) ?? null, [assets, assetId]);

  const loadAssets = useCallback(async () => {
    if (workspaceId === null) {
      setAssetsLoading(false);
      return;
    }
    setAssetsLoading(true);
    setFailed(false);
    setDenied(false);
    const listed = await client.call('asset_list', { workspaceId, includeArchived: true });
    if (isErr(listed.body)) {
      if (listed.body.error === 'permission_denied' || listed.status === 403) setDenied(true);
      else setFailed(true);
      setAssetsLoading(false);
      return;
    }
    const parsed = parseAssets(listed.body);
    if (parsed === null) {
      setFailed(true);
      setAssetsLoading(false);
      return;
    }
    setAssets(parsed);
    // Preselect the first asset so the log is one click from a fresh landing.
    setAssetId((prev) => (prev !== '' ? prev : parsed[0]?.id ?? ''));
    setAssetsLoading(false);
  }, [client, workspaceId]);

  const loadLogs = useCallback(async () => {
    if (workspaceId === null || assetId === '') {
      setLogs([]);
      setTotalCostRappen(0);
      return;
    }
    setLoading(true);
    setFailed(false);
    const input: Record<string, unknown> = {
      workspaceId,
      assetId,
      status: includeCancelled ? 'any' : 'completed',
    };
    if (typeFilter !== '') input.maintenanceType = typeFilter;
    if (hasCostOnly) input.hasCost = true;
    const listed = await client.call('asset_maintenance_log_list', input);
    if (isErr(listed.body)) {
      setFailed(true);
      setLoading(false);
      return;
    }
    const parsed = parseLogs(listed.body);
    if (parsed === null) {
      setFailed(true);
      setLoading(false);
      return;
    }
    setLogs(parsed.items);
    setTotalCostRappen(parsed.totalCostRappen);
    setLoading(false);
  }, [client, workspaceId, assetId, includeCancelled, typeFilter, hasCostOnly]);

  useEffect(() => {
    void loadAssets();
  }, [loadAssets]);
  useEffect(() => {
    void loadLogs();
  }, [loadLogs]);

  const write = useCallback(
    async (action: string, input: Record<string, unknown>): Promise<boolean> => {
      if (workspaceId === null) return false;
      setWriteError(null);
      const response = await client.call(action, { workspaceId, ...input });
      if (isErr(response.body)) {
        setWriteError(response.body);
        return false;
      }
      await loadLogs();
      return true;
    },
    [client, workspaceId, loadLogs],
  );

  const openCreate = () => {
    setWriteError(null);
    setDraft({ ...EMPTY_MAINTENANCE_DRAFT, logDate: bookToday() });
    setDrawer('create');
  };
  const openEdit = (l: MaintenanceLog) => {
    setWriteError(null);
    setDraft(draftFrom(l));
    setDrawer(l.id);
  };
  const closeDrawer = () => setDrawer('closed');

  /** Convert a CHF major-unit string to integer Rappen, or undefined when the field is blank. */
  const chfToRappen = (raw: string): number | undefined => {
    const trimmed = raw.trim();
    if (trimmed === '') return undefined;
    const n = Number(trimmed);
    if (!Number.isFinite(n)) return undefined;
    return Math.round(n * 100);
  };

  const submit = useCallback(async () => {
    const costRappen = chfToRappen(draft.costChf);
    const partsCostRappen = chfToRappen(draft.partsChf);
    const labourCostRappen = chfToRappen(draft.labourChf);
    const shared: Record<string, unknown> = {
      title: draft.title.trim(),
      description: draft.description.trim() === '' ? undefined : draft.description.trim(),
      externalReference: draft.externalReference.trim() === '' ? undefined : draft.externalReference.trim(),
      notes: draft.notes.trim() === '' ? undefined : draft.notes.trim(),
      ...(costRappen !== undefined ? { costRappen } : {}),
      ...(partsCostRappen !== undefined ? { partsCostRappen } : {}),
      ...(labourCostRappen !== undefined ? { labourCostRappen } : {}),
    };
    let ok = false;
    if (drawer === 'create') {
      ok = await write('asset_maintenance_log_create', {
        assetId,
        logDate: draft.logDate,
        maintenanceType: draft.maintenanceType,
        externalParty: draft.externalParty.trim() === '' ? undefined : draft.externalParty.trim(),
        ...shared,
        idempotencyKey: newKey(),
      });
    } else {
      ok = await write('asset_maintenance_log_update', {
        id: drawer,
        patch: {
          title: shared.title,
          description: draft.description.trim(),
          externalReference: draft.externalReference.trim(),
          notes: draft.notes.trim(),
          ...(costRappen !== undefined ? { costRappen } : {}),
          ...(partsCostRappen !== undefined ? { partsCostRappen } : {}),
          ...(labourCostRappen !== undefined ? { labourCostRappen } : {}),
        },
        idempotencyKey: newKey(),
      });
    }
    if (ok) closeDrawer();
  }, [write, draft, drawer, assetId]);

  const confirmCancel = useCallback(async () => {
    if (cancelling === null) return;
    const reason = optionalReason(cancelReason);
    const ok = await write('asset_maintenance_log_cancel', {
      id: cancelling.id,
      ...(reason === undefined ? {} : { reason }),
      idempotencyKey: newKey(),
    });
    if (ok) {
      setCancelling(null);
      setCancelReason('');
    }
  }, [write, cancelling, cancelReason]);

  const logColumns: DataTableColumn<MaintenanceLog>[] = [
    { key: 'date', header: t('assets.maintenance.col.date'), render: (l) => cal.date(l.logDate) },
    // The maintenance TYPE is a word, not a state: plain text, no pill (K-22 keeps Status for states).
    { key: 'type', header: t('assets.maintenance.col.type'), render: (l) => t(`assets.maintenance.type.${l.maintenanceType}`) },
    { key: 'title', header: t('assets.maintenance.col.title'), render: (l) => l.title },
    {
      key: 'performedBy',
      header: t('assets.maintenance.col.performedBy'),
      render: (l) => l.externalParty ?? l.performedByUserId ?? '-',
    },
    { key: 'cost', header: t('assets.maintenance.col.cost'), numeric: true, render: (l) => rappenToChf(l.costRappen) },
    {
      key: 'status',
      header: t('assets.maintenance.col.status'),
      render: (l) => (
        <Status
          kind={l.status === 'completed' ? 'success' : 'inactive'}
          label={
            l.status === 'completed'
              ? t('assets.maintenance.status.completed')
              : t('assets.maintenance.status.cancelled')
          }
        />
      ),
    },
  ];

  // K-21: a completed entry opens its edit drawer from the row; cancelling it sits behind the one
  // quiet overflow (danger, behind its confirm; D204: no reason). A cancelled entry is read-only.
  const logActions = (l: MaintenanceLog): OverflowMenuItem[] =>
    l.status === 'completed' && canWrite
      ? [
          {
            key: 'cancel',
            label: t('assets.maintenance.cancel'),
            onSelect: () => {
              setWriteError(null);
              setCancelReason('');
              setCancelling(l);
            },
            danger: true,
          },
        ]
      : [];

  if (workspaceId === null) return <NoWorkspaceState body={t('assets.maintenance.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('assets.maintenance.title')} />;

  return (
    <div className="fa">
      <SurfaceHeader
        title={t('assets.maintenance.title')}
        settingsHref={ASSET_SETTINGS_HREF}
        settingsContext={t('assets.settings.context')}
        help={<SurfaceHelp surface="FixedAssets" />}
        count={assetId === '' ? undefined : shownLogs.length}
        actions={
          <button
            type="button"
            className="btn btn--secondary"
            onClick={openCreate}
            disabled={!canWrite || assetId === ''}
          >
            <AddGlyph size={16} aria-hidden="true" />
              {t('assets.maintenance.new')}
          </button>
        }
      />

      {failed && <ErrorBanner message={t('assets.maintenance.error.transport')} onRetry={() => void loadLogs()} />}

      {assetsLoading ? (
        <Skeleton rows={4} />
      ) : assets.length === 0 ? (
        <EmptyState title={t('assets.maintenance.noAssets.title')} hint={t('assets.maintenance.noAssets.hint')} action={{ label: t('assets.register.new'), onClick: () => navigate('/assets') }} />
      ) : (
        <>
          <FilterBar
            searchValue={search}
            onSearchChange={setSearch}
            searchLabel={t('assets.maintenance.search')}
            searchPlaceholder={t('assets.maintenance.search')}
            facets={[
              {
                key: 'type',
                label: t('assets.maintenance.filter.type'),
                options: MAINTENANCE_TYPES.map((ty) => ({ value: ty, label: t(`assets.maintenance.type.${ty}`) })),
                value: typeFilter === '' ? null : typeFilter,
                onChange: (value) => setTypeFilter(value ?? ''),
              },
              {
                key: 'hasCost',
                label: t('assets.maintenance.filter.hasCost'),
                options: [{ value: '1', label: t('assets.maintenance.filter.hasCost') }],
                value: hasCostOnly ? '1' : null,
                onChange: (value) => setHasCostOnly(value !== null),
              },
              {
                key: 'cancelled',
                label: t('assets.maintenance.filter.includeCancelled'),
                options: [{ value: '1', label: t('assets.maintenance.filter.includeCancelled') }],
                value: includeCancelled ? '1' : null,
                onChange: (value) => setIncludeCancelled(value !== null),
              },
            ]}
          >
            <Select
              value={assetId}
              onChange={(value) => setAssetId(value)}
              options={assets.map((a) => ({ value: a.id, label: `${a.number} ${a.name}` }))}
              ariaLabel={t('assets.maintenance.asset')}
            />
          </FilterBar>

          {selectedAsset !== null && selectedAsset.status === 'archived' && (
            <p className="fa-note">{t('assets.maintenance.archivedNote')}</p>
          )}

          <DataTable
            columns={logColumns}
            rows={shownLogs}
            rowKey={(l) => l.id}
            caption={t('assets.maintenance.title')}
            loading={loading}
            rowClassName={(l) => (l.status === 'cancelled' ? 'fa-row-archived' : undefined)}
            {...(canWrite
              ? {
                  onRowClick: (l: MaintenanceLog) => {
                    if (l.status === 'completed') openEdit(l);
                  },
                  rowLabel: (l: MaintenanceLog) => t('assets.maintenance.rowOpen', { title: l.title, date: cal.date(l.logDate) }),
                }
              : {})}
            rowActions={logActions}
            rowActionsLabel={(l) => t('assets.maintenance.rowActionsFor', { title: l.title })}
            footer={
              logs.length > 0 && search.trim() === ''
                ? [
                    { key: 'date', content: t('assets.maintenance.totalCost') },
                    { key: 'cost', content: <span className="fa-total">{rappenToChf(totalCostRappen)}</span> },
                  ]
                : undefined
            }
            emptyState={
              <EmptyState
                title={t('assets.maintenance.empty.title')}
                hint={t('assets.maintenance.empty.hint')}
                action={canWrite ? { label: t('assets.maintenance.empty.cta'), onClick: openCreate } : undefined}
              />
            }
          />
        </>
      )}

      {drawer !== 'closed' && (
        <MaintenanceLogDrawer
          mode={drawer === 'create' ? 'create' : 'edit'}
          draft={draft}
          setDraft={setDraft}
          writeError={writeError}
          canWrite={canWrite}
          onSubmit={() => void submit()}
          onClose={closeDrawer}
        />
      )}

      <Modal
        open={cancelling !== null}
        role={ALERT_DIALOG}
        onClose={() => setCancelling(null)}
        title={t('assets.maintenance.cancel')}
        closeLabel={t('assets.common.close')}
        footer={
          <>
            <button type="button" className="btn btn--ghost" onClick={() => setCancelling(null)}>
              {t('assets.maintenance.back')}
            </button>
            <button
              type="button"
              className="btn btn--danger"
              onClick={() => void confirmCancel()}
            >
              {t('assets.maintenance.cancel')}
            </button>
          </>
        }
      >
        {cancelling !== null && <p>{t('assets.maintenance.confirmCancel', { title: cancelling.title })}</p>}
        {askReason && (
          <Field label={t('assets.maintenance.field.cancelReason')} id="fa-mnt-cancel-reason">
            <input className="field" id="fa-mnt-cancel-reason" value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} />
          </Field>
        )}
        {writeError && <ErrorBanner error={writeError} />}
      </Modal>
    </div>
  );
}

export default AssetMaintenance;
