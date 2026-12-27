/**
 * The tab «Gespeicherte Ansichten»: the views saved over one kind of record, the shared ones told apart from the
 * person's own, each with its delete. A shared view needs the right to publish; a personal one is the person's own.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { CAP, useCapabilities } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { DataTable } from '../../components/DataTable';
import { Field } from '../../components/Field';
import { Select } from '../../components/Select';
import { useTableList, type TableColumn } from '../../components/TableList';
import { EmptyState, refusalText } from '../../components/states';
import type { UndoToast } from '../../components/UndoToast';
import { SavedViewPicker, type SavedViewDto } from './SavedViewPicker';

const NONE: readonly SavedViewDto[] = [];

export function SavedViews({ entityKind, kinds, onKind, toast }: { entityKind: string; kinds: readonly string[]; onKind: (kind: string) => void; toast: UndoToast }) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const caps = useCapabilities();
  const canShare = caps.can(CAP.manageSavedViews);
  const [views, setViews] = useState<readonly SavedViewDto[] | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (workspaceId === null) return;
    const { body } = await client.call('list_saved_views', { workspaceId, entityKind });
    if (isErr(body)) return setError(body);
    setError(null);
    setViews((body as unknown as { savedViews?: readonly SavedViewDto[] }).savedViews ?? []);
  }, [client, workspaceId, entityKind]);
  useEffect(() => {
    setViews(null);
    setSelected(null);
    void load();
  }, [load]);

  const columns = useMemo<TableColumn<SavedViewDto>[]>(
    () => [
      { key: 'name', header: t('customization.views.colName'), name: true },
      { key: 'scope', header: t('customization.views.colScope'), kind: 'category', value: (view) => t(view.shared ? 'customization.views.shared' : 'customization.views.personal') },
    ],
    [t],
  );
  const list = useTableList<SavedViewDto>({ id: 'saved-views', columns, rows: views ?? NONE, rowKey: (view) => view.viewId, loads: 'all' });

  async function remove(viewId: string) {
    setBusy(true);
    const { body } = await client.call('delete_saved_view', { workspaceId, viewId, idempotencyKey: crypto.randomUUID() });
    setBusy(false);
    if (isErr(body)) return toast.refuse(refusalText(t, body, { own: 'customization.error' }));
    toast.say(t('customization.views.deleted'));
    return load();
  }

  return (
    <div className="customization__panel">
      <div className="customization__views-head">
        <Field label={t('customization.entityKind')} size="name">
          <Select value={entityKind} onChange={onKind} options={kinds.map((kind) => ({ value: kind, label: t(`customization.entity.${kind}`) }))} ariaLabel={t('customization.entityKind')} />
        </Field>
        {views !== null && (
          <SavedViewPicker
            views={views}
            selected={selected}
            label={t('customization.views.title')}
            defaultOptionLabel={t('customization.views.standard')}
            personalGroupLabel={t('customization.views.personal')}
            sharedGroupLabel={t('customization.views.shared')}
            onSelect={setSelected}
          />
        )}
      </div>
      <DataTable
        list={list}
        caption={t('customization.views.title')}
        loading={views === null && error === null}
        error={error ?? undefined}
        onRetry={() => void load()}
        rowActions={(view) => (!view.shared || canShare ? [{ key: 'delete', label: t('customization.views.delete'), danger: true, disabled: busy, onSelect: () => void remove(view.viewId) }] : [])}
        rowActionsLabel={(view) => t('customization.rowActions', { name: view.name })}
        emptyState={<EmptyState title={t('customization.views.empty')} hint="" />}
      />
    </div>
  );
}
