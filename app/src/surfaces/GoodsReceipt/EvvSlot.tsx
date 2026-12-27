/**
 * D236 ek-ch-evv (I03 US-I03.20): the Veranlagungsverfügung of a posted goods receipt or a posted supplier bill, the
 * BAZG assessment number and its E00 file, the Vorsteuer proof of the Einfuhrsteuer (`evv_get`, `evv_file`; one per
 * record, filing again replaces it). A document fact: it books nothing. Its own hooks live here, so a host surface's
 * hook order never depends on it. Einkauf owns this file; the receipt (I02) and the bill editor (area 07) each mount
 * it with one line.
 */
import { useCallback, useEffect, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT } from '../../i18n';
import { Field } from '../../components/Field';
import { IconButton } from '../../components/IconButton';
import { Select } from '../../components/Select';
import { parseFiles, type StoredFile } from '../Files/model';
import './EvvSlot.css';

/** The record kinds `evv_file` takes (`EVV_ENTITY_KINDS` in the engine). */
export type EvvEntityKind = 'goods_receipt' | 'vendor_bill';

export function EvvSlot({
  workspaceId,
  entityKind,
  entityId,
  canWrite,
  onError,
}: {
  workspaceId: string;
  entityKind: EvvEntityKind;
  entityId: string;
  canWrite: boolean;
  onError: (e: Err) => void;
}) {
  const t = useT();
  const client = useClient();
  const [evv, setEvv] = useState<{ evvNumber: string; fileId: string | null } | null>(null);
  const [files, setFiles] = useState<StoredFile[]>([]);
  const [editing, setEditing] = useState(false);
  const [number, setNumber] = useState('');
  const [fileId, setFileId] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [got, linked] = await Promise.all([
      client.call('evv_get', { workspaceId, entityKind, entityId }),
      client.call('files_list_linked', { workspaceId, entityKind, entityId }),
    ]);
    const row = isErr(got.body) ? null : ((got.body as { evv?: { evvNumber?: unknown; fileId?: unknown } | null }).evv ?? null);
    setEvv(row !== null && typeof row.evvNumber === 'string' ? { evvNumber: row.evvNumber, fileId: typeof row.fileId === 'string' ? row.fileId : null } : null);
    setFiles(isErr(linked.body) ? [] : (parseFiles(linked.body) ?? []));
  }, [client, workspaceId, entityKind, entityId]);

  useEffect(() => {
    void load();
  }, [load]);

  const startEdit = () => {
    setNumber(evv?.evvNumber ?? '');
    setFileId(evv?.fileId ?? '');
    setEditing(true);
  };
  const save = async () => {
    if (number.trim() === '') return;
    setBusy(true);
    const res = await client.call('evv_file', {
      workspaceId,
      entityKind,
      entityId,
      evvNumber: number.trim(),
      ...(fileId !== '' ? { fileId } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
    setBusy(false);
    if (isErr(res.body)) {
      onError(res.body);
      return;
    }
    setEditing(false);
    await load();
  };
  const fileName = (id: string | null) => (id === null ? '' : (files.find((f) => f.id === id)?.title ?? id));

  return (
    <section className="gr-evv" aria-label={t('po.d.evv.title')}>
      <h3 className="gr-evv__title">{t('po.d.evv.title')}</h3>
      {editing ? (
        <form
          className="gr-evv__form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Field label={t('po.d.evv.number')}>
            <input className="field" type="text" value={number} maxLength={100} onChange={(e) => setNumber(e.target.value)} />
          </Field>
          <Field label={t('po.d.evv.file')}>
            <Select
              value={fileId}
              onChange={setFileId}
              ariaLabel={t('po.d.evv.file')}
              options={[{ value: '', label: t('po.d.evv.noFile') }, ...files.map((f) => ({ value: f.id, label: f.title || t('belegPreview.unnamed') }))]}
            />
          </Field>
          <button type="submit" className="btn btn--primary btn--sm" disabled={busy || number.trim() === ''}>
            {t('po.d.evv.save')}
          </button>
          <IconButton icon="close" small name={t('po.d.evv.title')} context={t('po.d.evv.title')} onClick={() => setEditing(false)} />
        </form>
      ) : (
        <p className="gr-evv__value">
          {evv === null ? <span className="gr-evv__dim">{t('po.d.evv.none')}</span> : <span className="t-num">{evv.evvNumber}</span>}
          {evv?.fileId ? <span className="gr-evv__dim"> {fileName(evv.fileId)}</span> : null}
          {canWrite && <IconButton icon="edit" small name={evv === null ? t('po.d.evv.save') : t('po.d.evv.edit')} context={t('po.d.evv.title')} onClick={startEdit} />}
        </p>
      )}
    </section>
  );
}
