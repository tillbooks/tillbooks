/**
 * I04, Einkauf -> Abgleich-Ausnahmen (`/three-way-match`): the Procurement Match Exceptions list.
 *
 * The open exceptions (posted, unmatched bills whose live three-way evaluation is a variance or
 * nothing-received) with the supplier, the amount at risk and the age. Opening a row raises the
 * bill's embedded `ThreeWayMatchPanel`: the per-line comparison plus Confirm / Override.
 *
 * ## BUILT ON THE SHARED UI PRIMITIVES (D118 money-path wave)
 *
 * The exception list is the shared `DataTable` (frame overflow, sticky header, density and the five
 * states in one place); the amount-at-risk column is a numeric, right-aligned `.t-num` cell, and the
 * open row washes selected through the `rowClassName` hook. The page header is the shared
 * `SurfaceHeader`, and the detail is the shared `DetailDrawer`, which adds the focus trap, Escape and
 * scrim the old side-by-side panel lacked; its trap yields (`trapActive={false}`) while the panel's
 * confirm alertdialog is open. The permission gate is a CONVENIENCE and the engine is the real gate
 * (the standing Studio rule). Every figure renders VERBATIM from the read verbs.
 *
 * Round 2 (D137): the states are Status words, the bordered and success-edged badges are gone
 * (K-22); the open exception is the current-row pill instead of a background wash (K-24); sizes are
 * tokens (K-37). The amount-at-risk figure and its formatting are untouched.
 */
import { useMemo, useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { billHref, purchaseOrderHref } from '../../lib/addresses';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { EmptyState, NoWorkspaceState } from '../../components/states';
import { DataTable } from '../../components/DataTable';
import { TableGear, useTableList, type TableColumn } from '../../components/TableList';
import { SurfaceHeader } from '../../components/SurfaceHeader';
import { FilterBar } from '../../components/FilterBar';
import { DetailDrawer } from '../../components/DetailDrawer';
import { SurfaceHelp } from '../../components/SurfaceHelp';
import { ThreeWayMatchPanel, MATCH_STATUS_KIND } from './ThreeWayMatchPanel';
import { Status } from '../../components/Status';
import { IconButton } from '../../components/IconButton';
import './ThreeWayMatch.css';

interface Exception {
  billId: string;
  /** D236 ek-match-exceptions: the supplier's bill number and the order number, so both can be opened. */
  billNumber?: string | null;
  poId: string | null;
  poNumber?: string | null;
  supplierId: string;
  status: string;
  valueVarianceRappen: number;
  amountAtRiskRappen: number;
  ageDays: number;
}

/** `embedded`: a tab of the Einkauf page, which carries the title and the help (UI pass 25.11.2026). */
export function ThreeWayMatch({ embedded = false }: { embedded?: boolean } = {}) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const navigate = useNavigate();

  const [exceptions, setExceptions] = useState<Exception[]>([]);
  const [names, setNames] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const keep = useCallback(
    (r: Exception) => `${names[r.supplierId] ?? ''} ${r.billNumber ?? ''} ${r.poNumber ?? ''}`.toLowerCase().includes(needle),
    [needle, names],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<Err | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    setLoading(true);
    setError(null);
    const [exc, contacts] = await Promise.all([
      client.call('match_three_way_exceptions', { workspaceId }),
      client.call('list_contacts', { workspaceId }),
    ]);
    setLoading(false);
    if (isErr(exc.body)) {
      setError(exc.body);
      return;
    }
    setExceptions((exc.body as unknown as { exceptions?: Exception[] }).exceptions ?? []);
    if (!isErr(contacts.body)) {
      const raw = (contacts.body as unknown as { contacts?: { id: string; name: string }[] }).contacts ?? [];
      setNames(Object.fromEntries(raw.map((c) => [c.id, c.name])));
    }
  }, [client, workspaceId]);

  useEffect(() => {
    void load();
  }, [load]);

  const supplierName = useCallback((row: Exception) => names[row.supplierId] ?? t('states.nameMissing'), [names, t]);

  const columns = useMemo<TableColumn<Exception>[]>(
    () => [
      { key: 'supplier', name: true, header: t('procurement.match.col.supplier'), value: supplierName },
      {
        key: 'bill',
        header: t('procurement.match.colBill'),
        value: (r) => r.billNumber,
        render: (r) => (
          <span className="twm-ref">
            {r.billNumber ?? ''}
            <IconButton
              icon="open"
              name={t('procurement.match.openBill')}
              context={r.billNumber ?? t('procurement.match.bill')}
              small
              onClick={(e) => {
                e.stopPropagation();
                navigate(billHref(r.billId));
              }}
            />
          </span>
        ),
      },
      {
        key: 'po',
        header: t('procurement.match.colPo'),
        value: (r) => r.poNumber,
        render: (r) =>
          r.poId === null ? (
            ''
          ) : (
            <span className="twm-ref">
              {r.poNumber ?? ''}
              <IconButton
                icon="open"
                name={t('procurement.match.openPo')}
                context={r.poNumber ?? t('procurement.match.po')}
                small
                onClick={(e) => {
                  e.stopPropagation();
                  navigate(purchaseOrderHref(r.poId ?? ''));
                }}
              />
            </span>
          ),
      },
      {
        key: 'status',
        header: t('procurement.match.col.status'),
        kind: 'status',
        value: (r) => t(`procurement.match.status.${r.status}`),
        render: (r) => <Status kind={MATCH_STATUS_KIND[r.status] ?? 'neutral'} label={t(`procurement.match.status.${r.status}`)} />,
      },
      // The amount at risk is in the book currency, Rappen.
      { key: 'atRisk', header: t('procurement.match.col.atRisk'), kind: 'amount', value: (r) => ({ minor: r.amountAtRiskRappen, currency: 'CHF' }) },
      { key: 'age', header: t('procurement.match.col.age'), kind: 'number', value: (r) => r.ageDays },
    ],
    [t, navigate, supplierName],
  );
  const list = useTableList<Exception>({ id: 'match-exceptions', columns, rows: exceptions, rowKey: (r) => r.billId, loads: 'all', keep });

  if (workspaceId === null) return <NoWorkspaceState body={t('procurement.match.noWorkspace')} />;

  const noneForSearch = (
    <EmptyState title={t('procurement.match.emptyTitle')} filtered={{ onClear: () => setSearch(''), clearLabel: t('procurement.match.clearSearch') }} />
  );
  const selectedRow = exceptions.find((e) => e.billId === selected) ?? null;
  const closeDetail = () => {
    setSelected(null);
    setDialogOpen(false);
  };

  return (
    <div className="twm-surface">
      {embedded ? null : <SurfaceHeader title={t('procurement.match.exceptions')} help={<SurfaceHelp surface="ThreeWayMatch" />} {...list.count} actions={<TableGear />} />}

      <FilterBar
        searchValue={search}
        onSearchChange={setSearch}
        searchLabel={t('procurement.match.search')}
        searchPlaceholder={t('procurement.match.search')}
      />

      <DataTable
        list={list}
        caption={t('procurement.match.exceptions')}
        loading={loading}
        error={error ?? undefined}
        onRetry={() => void load()}
        skeletonRows={4}
        onRowClick={(r) => setSelected(r.billId)}
        rowLabel={supplierName}
        isRowCurrent={(r) => r.billId === selected}
        emptyState={search.trim() !== '' ? noneForSearch : (
          <EmptyState title={t('procurement.match.emptyTitle')} hint={t('procurement.match.emptyHint')} action={{ label: t('procurement.match.toBills'), to: '/bills' }} />
        )}
        noMatch={search.trim() !== '' && list.view.activeCount === 0 ? noneForSearch : undefined}
      />

      {selectedRow !== null && (
        <DetailDrawer
          open
          // Seven figures and words per line: they do not fit the 480px of a record's fields.
          width="wide"
          onClose={closeDetail}
          title={supplierName(selectedRow)}
          closeLabel={t('procurement.match.close')}
          headerExtra={
            <Status kind={MATCH_STATUS_KIND[selectedRow.status] ?? 'neutral'} label={t(`procurement.match.status.${selectedRow.status}`)} />
          }
          trapActive={!dialogOpen}
        >
          <ThreeWayMatchPanel
            billId={selectedRow.billId}
            onDialogOpenChange={setDialogOpen}
            onMatched={() => {
              // Refresh the list so the now matched bill drops out of the exceptions behind the
              // drawer; keep the drawer mounted on its success confirmation.
              void load();
            }}
          />
        </DetailDrawer>
      )}
    </div>
  );
}

export default ThreeWayMatch;
