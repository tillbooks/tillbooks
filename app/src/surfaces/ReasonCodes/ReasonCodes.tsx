/**
 * J05, Inventory -> Reason Codes / Korrekturgründe (`/inventory-reason-codes`): the master-data surface
 * over the adjustment reason catalog. The list shows every code (code, name, category, requires-note
 * marker, active state); the drawer creates a new code or edits an existing one, and an active code can
 * be archived (soft: it disappears from adjustment pickers but stays queryable for history).
 *
 * State is shown as glyph + label, never colour alone (WCAG 2.2 AA); no new colour token (design-canon).
 *
 * THE PERMISSION GATE HERE IS A CONVENIENCE (the standing Studio rule): capabilities fail open and the
 * engine is the real gate. Write controls disable behind `manage_master_data`; a click that slips
 * through still surfaces the engine's own `permission_denied`.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 B2 / D46 UX pass)
 *
 * The catalog list is the shared `DataTable` (frame overflow, sticky header, density and the five
 * states in one place); an archived row dims through the `rowClassName` hook while its badge still
 * carries the state. The page header and the show-archived toggle are the shared `SurfaceHeader`, and
 * the create/edit form is the shared `DetailDrawer`, which adds the focus trap, Escape and scrim the
 * bespoke panel lacked. The per-surface CSS that duplicated the list table, the header, the drawer
 * chrome and the button set is gone; what remains is genuinely ReasonCodes-specific: the state and
 * category badges, the show-archived toggle and the drawer form fields.
 *
 * No `Provenance` (C3): the reason read model carries no author/timestamp to show. No `ConsequenceLine`
 * (C4): the reason verbs carry no engine consequence sentence to render.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

import { useClient } from '../../lib/client-context';
import { useKept, useKeptForm } from '../../lib/useKeptForm';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { EmptyState, ErrorBanner, NoWorkspaceState, PermissionDenied, refusalText } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import type { OverflowMenuItem } from '../../components/OverflowMenu';
import { Status } from '../../components/Status';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { KeptMark, KeptScope } from '../../components/KeptMark';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { PageExplain } from '../../components/PageExplain';
import './ReasonCodes.css';

/** The §H-ENUM reason categories, mirrored from `src/core/inventory/reason.ts`. */
const CATEGORIES = [
  'shrinkage',
  'damage',
  'found',
  'count_variance',
  'obsolescence',
  'theft',
  'quality',
  'correction',
  'reversal',
  'system',
  'other',
] as const;
type Category = (typeof CATEGORIES)[number];

/** The J05 reason rejection codes with a surface-scoped message. Others fall through to the global map. */
const REASON_ERROR_CODES = new Set(['duplicate_code']);

const reasonKey = (r: { id: string }): string => r.id;
const newKey = (): string => crypto.randomUUID();

interface Reason {
  id: string;
  code: string;
  name: string;
  description: string | null;
  category: string;
  requiresNote: boolean;
  defaultForStocktake: boolean;
  isActive: boolean;
}

function parseReason(raw: unknown): Reason | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string') return null;
  return {
    id: r.id,
    code: String(r.code ?? ''),
    name: String(r.name ?? ''),
    description: typeof r.description === 'string' ? r.description : null,
    category: String(r.category ?? 'other'),
    requiresNote: r.requiresNote === true,
    defaultForStocktake: r.defaultForStocktake === true,
    isActive: r.isActive !== false,
  };
}

interface Draft {
  id: string | null;
  code: string;
  name: string;
  category: Category;
  requiresNote: boolean;
  defaultForStocktake: boolean;
  description: string;
}
const emptyDraft = (): Draft => ({
  id: null,
  code: '',
  name: '',
  category: 'shrinkage',
  requiresNote: false,
  defaultForStocktake: false,
  description: '',
});

export function ReasonCodes() {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const { can } = useCapabilities();
  const canWrite = can(CAP.manageMasterData);

  const [reasons, setReasons] = useState<Reason[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [denied, setDenied] = useState(false);
  const [showArchived, setShowArchived] = useState(false);

  const [search, setSearch] = useState('');
  const kept = useKeptForm(workspaceId, 'reasonCodes.new', { onAct: () => setWriteError(null) });
  const [addDraft, setAddDraft] = useKept(kept, 'draft', { code: '', name: '' });
  // The category stays for the next code after a save, and alone it is nobody's entry.
  const [addCategory, setAddCategory] = useKept<Category>(kept, 'category', 'shrinkage', { beside: 'stays' });
  const [drawer, setDrawer] = useState(false);
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const [writeError, setWriteError] = useState<Err | null>(null);

  const localError = useCallback(
    (e: Err | null): string | undefined =>
      e !== null && REASON_ERROR_CODES.has(e.error) ? refusalText(t, e, { own: 'reasonCodes.errors' }) : undefined,
    [t],
  );

  const load = useCallback(async () => {
    if (workspaceId === null) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setFailed(false);
    setDenied(false);
    const res = await client.call('inventory_reason_list', { workspaceId, activeOnly: !showArchived });
    if (isErr(res.body)) {
      if (res.body.error === 'permission_denied' || res.status === 403) setDenied(true);
      else setFailed(true);
      setLoading(false);
      return;
    }
    const rows = (res.body as { reasons?: unknown }).reasons;
    setReasons(Array.isArray(rows) ? rows.map(parseReason).filter((r): r is Reason => r !== null) : []);
    setLoading(false);
  }, [client, workspaceId, showArchived]);

  useEffect(() => {
    void load();
  }, [load]);

  const openEdit = useCallback((r: Reason) => {
    setWriteError(null);
    setDraft({
      id: r.id,
      code: r.code,
      name: r.name,
      category: (CATEGORIES as readonly string[]).includes(r.category) ? (r.category as Category) : 'other',
      requiresNote: r.requiresNote,
      defaultForStocktake: r.defaultForStocktake,
      description: r.description ?? '',
    });
    setDrawer(true);
  }, []);

  const submit = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    const description = draft.description.trim() === '' ? undefined : draft.description.trim();
    if (draft.id === null) return;
    const res = await client.call('inventory_reason_update', {
      workspaceId,
      id: draft.id,
      name: draft.name.trim(),
      description: description ?? null,
      requiresNote: draft.requiresNote,
      defaultForStocktake: draft.defaultForStocktake,
      idempotencyKey: newKey(),
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    setDrawer(false);
    await load();
  }, [client, workspaceId, draft, load]);

  /** The one-row add: the same `inventory_reason_create`, the other options keep their defaults. */
  const add = useCallback(async () => {
    if (workspaceId === null) return;
    setWriteError(null);
    const res = await client.call('inventory_reason_create', {
      idempotencyKey: kept.key(),
      workspaceId,
      code: addDraft.code.trim(),
      name: addDraft.name.trim(),
      category: addCategory,
      requiresNote: false,
      defaultForStocktake: false,
      description: undefined,
    });
    if (isErr(res.body)) {
      setWriteError(res.body);
      return;
    }
    await load();
  }, [client, workspaceId, addDraft, addCategory, load, kept]);

  const archive = useCallback(
    async (r: Reason) => {
      if (workspaceId === null) return;
      setWriteError(null);
      const res = await client.call('inventory_reason_archive', { workspaceId, id: r.id, idempotencyKey: newKey() });
      if (isErr(res.body)) {
        setWriteError(res.body);
        return;
      }
      await load();
    },
    [client, workspaceId, load],
  );

  // D311: the shared list. The code and the name name the row; every column sorts and filters by its words. An archived row
  // dims via the rowClassName hook; its Status word still carries the state, so colour is never the only signal.
  const columns = useMemo<TableColumn<Reason>[]>(
    () => [
      { key: 'code', header: t('reasonCodes.col.code'), name: true, render: (r) => <span className="rc-code">{r.code}</span> },
      { key: 'name', header: t('reasonCodes.col.name'), name: true, fill: true },
      { key: 'category', header: t('reasonCodes.col.category'), kind: 'category', value: (r) => t(`reasonCodes.category.${r.category}`) },
      { key: 'note', header: t('reasonCodes.col.note'), kind: 'category', value: (r) => (r.requiresNote ? t('reasonCodes.noteRequiredMark') : null) },
      {
        key: 'state',
        header: t('reasonCodes.col.state'),
        kind: 'status',
        value: (r) => t(r.isActive ? 'reasonCodes.state.active' : 'reasonCodes.state.archived'),
        render: (r) => (
          <Status
            kind={r.isActive ? 'success' : 'inactive'}
            label={t(r.isActive ? 'reasonCodes.state.active' : 'reasonCodes.state.archived')}
          />
        ),
      },
    ],
    [t],
  );
  const needle = search.trim().toLowerCase();
  const keep = useCallback((r: Reason) => needle === '' || `${r.code} ${r.name}`.toLowerCase().includes(needle), [needle]);
  const list = useTableList<Reason>({ id: 'reason-codes', columns, rows: reasons, rowKey: reasonKey, loads: 'all', keep });

  if (workspaceId === null) return <NoWorkspaceState body={t('reasonCodes.noWorkspace')} />;
  if (denied) return <PermissionDenied title={t('reasonCodes.title')} />;

  // K-21: the row's other verbs behind ONE overflow; archiving is the last item and reads as danger.
  const rowActions = (r: Reason): OverflowMenuItem[] =>
    canWrite
      ? [
          { key: 'edit', label: t('reasonCodes.edit'), onSelect: () => openEdit(r) },
          ...(r.isActive
            ? [{ key: 'archive', label: t('reasonCodes.archive'), danger: true, onSelect: () => void archive(r) }]
            : []),
        ]
      : [];

  const drawerFooter: ReactNode = (
    <>
      <button type="button" className="btn btn--secondary" onClick={() => setDrawer(false)}>
        {t('reasonCodes.close')}
      </button>
      <button type="button" className="btn btn--primary" disabled={!canWrite} onClick={() => void submit()}>
        {t('reasonCodes.save')}
      </button>
    </>
  );

  return (
    <div className="rc">
      <SurfaceHeader title={t('reasonCodes.title')} help={<SurfaceHelp surface="ReasonCodes" />} {...list.count} actions={<TableGear />} />

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('reasonCodes.search')}
        searchPlaceholder={t('reasonCodes.search')}
        facets={[
          {
            key: 'archived',
            label: t('reasonCodes.showArchived'),
            options: [{ value: '1', label: t('reasonCodes.showArchived') }],
            value: showArchived ? '1' : null,
            onChange: (value) => setShowArchived(value !== null),
          },
        ]}
      />

      {canWrite && (
        <KeptScope form={kept}>
        <form
          {...kept.mark}
          className="form-line"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <input
            className="field rc-add-code"
            aria-label={t('reasonCodes.form.code')}
            placeholder={t('reasonCodes.form.code')}
            value={addDraft.code}
            onChange={(e) => setAddDraft({ ...addDraft, code: e.target.value })}
          />
          <input
            className="field rc-add-name"
            aria-label={t('reasonCodes.form.name')}
            placeholder={t('reasonCodes.form.name')}
            value={addDraft.name}
            onChange={(e) => setAddDraft({ ...addDraft, name: e.target.value })}
          />
          <Select
            value={addCategory}
            onChange={(value) => setAddCategory(value as Category)}
            options={CATEGORIES.map((c) => ({ value: c, label: t(`reasonCodes.category.${c}`) }))}
            ariaLabel={t('reasonCodes.form.category')}
          />
          <button type="submit" className="btn btn--secondary" disabled={addDraft.code.trim() === '' || addDraft.name.trim() === ''}>
            {t('reasonCodes.add')}
          </button>
          <PageExplain of="reasonCode" size="normal" />
          <KeptMark form={kept} />
        </form>
        </KeptScope>
      )}

      {failed && <ErrorBanner context="read" message={t('reasonCodes.error.transport')} onRetry={() => void load()} />}
      {writeError && !drawer && <ErrorBanner error={writeError} message={localError(writeError)} />}

      <DataTable
        list={list}
        caption={t('reasonCodes.list.caption')}
        loading={loading}
        skeletonRows={4}
        rowClassName={(r) => (r.isActive ? undefined : 'rc-row--archived')}
        onRowClick={canWrite ? openEdit : undefined}
        rowLabel={(r) => `${t('reasonCodes.edit')}: ${r.code}`}
        rowActions={rowActions}
        rowActionsLabel={(r) => t('reasonCodes.rowActions', { code: r.code })}
        emptyState={
          <EmptyState
            title={t('reasonCodes.empty.title')}
            hint={t('reasonCodes.empty.hint')}
            action={canWrite ? { label: t('reasonCodes.add'), onClick: () => document.querySelector<HTMLInputElement>('.rc-add-code')?.focus() } : { to: '/inventory', label: t('invRun.toStock') }}
          />
        }
      />

      {drawer && (
        <DetailDrawer
          open
          onClose={() => setDrawer(false)}
          title={draft.id === null ? t('reasonCodes.form.titleNew') : t('reasonCodes.form.titleEdit')}
          closeLabel={t('reasonCodes.close')}
          footer={drawerFooter}
        >
          {writeError && <ErrorBanner error={writeError} message={localError(writeError)} />}
          <div className="form-stack">
          <Field label={t('reasonCodes.form.code')}>
            <input
              className="field"
              id="rc-code"
              value={draft.code}
              disabled={draft.id !== null}
              onChange={(e) => setDraft({ ...draft, code: e.target.value })}
            />
          </Field>
          <Field label={t('reasonCodes.form.name')}>
            <input className="field" id="rc-name" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </Field>
          <Field label={t('reasonCodes.form.category')}>
            <Select
              id="rc-category"
              value={draft.category}
              disabled={draft.id !== null}
              onChange={(value) => setDraft({ ...draft, category: value as Category })}
              options={CATEGORIES.map((c) => ({ value: c, label: t(`reasonCodes.category.${c}`) }))}
              ariaLabel={t('reasonCodes.form.category')}
            />
          </Field>
          <label className="rc-check">
            <input type="checkbox" checked={draft.requiresNote} onChange={(e) => setDraft({ ...draft, requiresNote: e.target.checked })} />
            <span>{t('reasonCodes.form.requiresNote')}</span>
          </label>
          <label className="rc-check">
            <input
              type="checkbox"
              checked={draft.defaultForStocktake}
              onChange={(e) => setDraft({ ...draft, defaultForStocktake: e.target.checked })}
            />
            <span>{t('reasonCodes.form.defaultForStocktake')}</span>
          </label>
          <Field label={t('reasonCodes.form.description')}>
            <input className="field" id="rc-desc" value={draft.description} onChange={(e) => setDraft({ ...draft, description: e.target.value })} />
          </Field>
          </div>
        </DetailDrawer>
      )}
    </div>
  );
}
