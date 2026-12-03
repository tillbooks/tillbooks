/**
 * D00 S6 (US-D00.24): the catalog import. Pick a CSV or XLSX file; `items_import_preview` classifies every row
 * (neu, geändert field by field, unverändert, abgelehnt with the reason); "Übernehmen" applies the new and changed
 * rows through `items_import_commit` as one recorded act, whose way back the list then offers. The refused rows can
 * be downloaded as a correction file (the reason in the first column). The template is the header row.
 */

import { useState } from 'react';

import { Modal } from '../../components/Modal';
import { FileDrop } from '../../components/FileDrop';
import { IconButton } from '../../components/IconButton';
import { useT } from '../../i18n';
import { useClient } from '../../lib/client-context';
import { isErr } from '../../lib/client';
import { refusalText } from '../../components/states';

/** The template's headers, in order (the engine's `IMPORT_COLUMNS`). */
export const IMPORT_TEMPLATE_HEADERS = ['Artikelnummer', 'Bezeichnung', 'Verkaufspreis', 'Währung', 'MWST-Code', 'Ertragskonto', 'Kategorie', 'Einheit', 'Art', 'Beschreibung'];

interface PreviewRow {
  line: number;
  kind: 'new' | 'changed' | 'unchanged' | 'refused';
  sku: string | null;
  name: string | null;
  changes: Record<string, { before: unknown; after: unknown }>;
  error: string | null;
}

interface Preview {
  previewId: string;
  counts: { new: number; changed: number; unchanged: number; refused: number };
  rows: PreviewRow[];
  correctionCsv: string;
}

export interface ImportDialogProps {
  workspaceId: string;
  onClose: () => void;
  onDone: (actId: string | null, n: number) => void;
}

function download(name: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

async function fileBody(file: File): Promise<Record<string, string>> {
  if (/\.xlsx$/i.test(file.name)) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let bin = '';
    for (const b of bytes) bin += String.fromCharCode(b);
    return { contentBase64: btoa(bin) };
  }
  return { csv: await file.text() };
}

export function ImportDialog({ workspaceId, onClose, onDone }: ImportDialogProps) {
  const t = useT();
  const client = useClient();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function check(files: File[]) {
    const file = files[0];
    if (file === undefined) return;
    setBusy(true);
    setError(null);
    const resp = await client.call('items_import_preview', { workspaceId, ...(await fileBody(file)) });
    setBusy(false);
    if (isErr(resp.body)) setError(resp.body.error);
    else setPreview(resp.body as unknown as Preview);
  }

  async function apply() {
    if (preview === null) return;
    setBusy(true);
    const resp = await client.call('items_import_commit', { workspaceId, previewId: preview.previewId, idempotencyKey: `import-${preview.previewId}` });
    setBusy(false);
    if (isErr(resp.body)) {
      setError(resp.body.error);
      return;
    }
    const body = resp.body as { actId?: string | null; created?: number; updated?: number };
    onDone(body.actId ?? null, (body.created ?? 0) + (body.updated ?? 0));
  }

  const applicable = preview === null ? 0 : preview.counts.new + preview.counts.changed;

  return (
    <Modal
      open
      onClose={onClose}
      title={t('item.import.title')}
      closeLabel={t('item.bulk.clear')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={onClose}>
            {t('account.cancel')}
          </button>
          <button type="button" className="btn btn--primary" disabled={busy || applicable === 0} onClick={() => void apply()}>
            {t('item.import.apply', { n: applicable })}
          </button>
        </>
      }
    >
      <div className="item-import-head">
        <FileDrop accept=".csv,.txt,.xlsx" onFiles={(files) => void check(files)} disabled={busy} />
        <IconButton icon="download" small name={t('item.import.template')} context={t('item.import.templateContext')} onClick={() => download('artikel-vorlage.csv', `${IMPORT_TEMPLATE_HEADERS.join(';')}\n`)} />
      </div>
      {error !== null && (
        <p className="item-bulk-error" role="alert">
          {refusalText(t, error)}
        </p>
      )}
      {preview !== null && (
        <>
          <dl className="item-bulk-dry" aria-live="polite">
            <dt>{t('item.import.new')}</dt>
            <dd>{preview.counts.new}</dd>
            <dt>{t('item.import.changed')}</dt>
            <dd>{preview.counts.changed}</dd>
            <dt>{t('item.import.unchanged')}</dt>
            <dd>{preview.counts.unchanged}</dd>
            <dt>{t('item.import.refused')}</dt>
            <dd>{preview.counts.refused}</dd>
          </dl>
          <ul className="item-import-rows">
            {preview.rows
              .filter((r) => r.kind === 'changed' || r.kind === 'refused')
              .map((r) => (
                <li key={r.line} data-kind={r.kind}>
                  <b>{r.sku ?? r.name ?? `#${r.line}`}</b>{' '}
                  {r.kind === 'refused'
                    ? refusalText(t, r.error ?? 'refused')
                    : Object.entries(r.changes)
                        .map(([field, c]) => `${field}: ${String(c.before ?? '')} → ${String(c.after ?? '')}`)
                        .join(', ')}
                </li>
              ))}
          </ul>
          {preview.correctionCsv !== '' && (
            <IconButton icon="download" small name={t('item.import.correction')} context={t('item.import.correctionContext', { n: preview.counts.refused })} onClick={() => download('artikel-korrektur.csv', preview.correctionCsv)} />
          )}
        </>
      )}
    </Modal>
  );
}
