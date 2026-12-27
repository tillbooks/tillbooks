/**
 * The Kostenstellen of the Konten page (spec A01 §6, US-A01.5), the other side of its switch (audit point accounts-1).
 *
 * It owns cost-centre create/archive/delete. The assignment touch-point lives in A02's journal-line
 * editor (out of scope here). Archive-XOR-Delete is exclusive per row exactly as for accounts: a cost
 * centre with attributed lines offers Archive, one with none offers a confirm-gated Delete.
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { useT } from '../../i18n';
import { DataTable, EmptyState, type DataTableColumn } from '../../components/DataTable';
import type { HeaderFilterView } from '../../components/HeaderFilter';
import type { ColumnsChosen } from '../../components/TableList';
import { AccountConfirm } from './AccountConfirm';
import { Status } from '../../components/Status';
import { idemKey, isInUse, type CostCenter } from './model';

export interface CostCenterTableProps {
  workspaceId: string;
  /** The rows to show, after the search and the column heads. */
  costCenters: CostCenter[];
  head: HeaderFilterView<CostCenter>;
  /** Some cost centre is archived: the state gets its column. */
  hasState: boolean;
  /** The columns the person chose, in their order. */
  of: ColumnsChosen['of'];
  /** The search or a head hides rows: an empty list then offers the way back, not a first cost centre. */
  narrowed: boolean;
  onClear: () => void;
  /** The create form is open; the page's one primary act opens it. */
  creating: boolean;
  onCreating: (open: boolean) => void;
  /** A24 `manage_chart` (F5): create and the Archive-XOR-Delete overflow are absent without it. */
  canManage: boolean;
  onChanged: () => void;
}

export function CostCenterTable({
  workspaceId,
  costCenters,
  head,
  hasState,
  of,
  narrowed,
  onClear,
  creating,
  onCreating: setCreating,
  canManage,
  onChanged,
}: CostCenterTableProps) {
  const t = useT();
  const client = useClient();

  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<CostCenter | null>(null);

  async function create() {
    if (code.trim() === '' || name.trim() === '') return;
    const resp = await client.call('create_cost_center', {
      workspaceId,
      code: code.trim(),
      name: name.trim(),
      idempotencyKey: idemKey('cc'),
    });
    if (!isErr(resp.body)) {
      setCode('');
      setName('');
      setCreating(false);
      onChanged();
    }
  }

  async function archive(costCenter: CostCenter) {
    const resp = await client.call('archive_cost_center', {
      workspaceId,
      costCenterId: costCenter.id,
    });
    if (!isErr(resp.body)) onChanged();
  }

  async function confirmDelete() {
    if (pendingDelete === null) return;
    const resp = await client.call('delete_cost_center', {
      workspaceId,
      costCenterId: pendingDelete.id,
      idempotencyKey: idemKey('cc-del'),
    });
    setPendingDelete(null);
    if (!isErr(resp.body)) onChanged();
  }

  const columns: DataTableColumn<CostCenter>[] = [
    { key: 'code', header: t('costCenter.code'), rowHeader: false, render: (row) => <span className="t-num">{row.code}</span> },
    { key: 'name', header: t('costCenter.name'), fill: true, rowHeader: true, render: (row) => <span title={row.name}>{row.name}</span> },
    ...(hasState
      ? [
          {
            key: 'state',
            header: t('account.state'),
            render: (row: CostCenter) => (row.archived === true ? <Status kind="inactive" label={t('account.archived')} /> : null),
          },
        ]
      : []),
  ];

  return (
    <>
      {creating && (
        <form
          className="cc-create form-line panel"
          aria-label={t('costCenter.new')}
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <input
            className="field acc-input t-num"
            aria-label={t('costCenter.code')}
            placeholder={t('costCenter.code')}
            value={code}
            onChange={(event) => setCode(event.target.value)}
          />
          <input
            className="field acc-input"
            aria-label={t('costCenter.name')}
            placeholder={t('costCenter.name')}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {/* K-08: saving a cost centre is not a money commit, so no accent; and the surface's
              one primary is "Neues Konto" in the header. */}
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setCreating(false)}>
            {t('account.cancel')}
          </button>
          <button type="submit" className="btn btn--secondary btn--sm">
            {t('account.save')}
          </button>
        </form>
      )}

      {costCenters.length === 0 && narrowed ? (
        <EmptyState title={t('costCenter.noMatch')} filtered={{ onClear, clearLabel: t('account.clearSearch') }} />
      ) : (
        <div className="acc-table panel">
          <DataTable
            tableId="accounts.costCenters"
            caption={t('costCenter.title')}
            columns={of(columns)}
            rows={costCenters}
            headerFilter={head}
            rowKey={(row) => row.id}
            rowClassName={(row) => (row.archived === true ? 'acc-row-archived' : undefined)}
            emptyState={
              <EmptyState
                title={t('costCenter.empty')}
                {...(canManage ? { action: { label: t('costCenter.new'), onClick: () => setCreating(true) } } : {})}
              />
            }
            rowActionsLabel={(row: CostCenter) => t('costCenter.rowActions', { code: row.code, name: row.name })}
            rowActions={(row: CostCenter) =>
              !canManage
                ? []
                : isInUse(row)
                  ? [{ key: 'archive', label: t('costCenter.archive'), onSelect: () => void archive(row) }]
                  : [{ key: 'delete', label: t('costCenter.delete'), onSelect: () => setPendingDelete(row), danger: true }]
            }
          />
        </div>
      )}

      {pendingDelete !== null && (
        <AccountConfirm
          title={t('costCenter.confirm.title')}
          message={t('costCenter.confirm.delete')}
          confirmLabel={t('costCenter.delete')}
          onConfirm={confirmDelete}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </>
  );
}
