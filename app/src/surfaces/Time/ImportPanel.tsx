/**
 * D239 pj-io-import-time: hours from another program's CSV. Pick the file, read the preview (`time_import_preview`:
 * every line as the entry it makes or the reason it refuses), then import the importable lines under the
 * preview's hash (`time_import_commit`, one transaction). The person's own user id is the default person.
 */
import { useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT } from '../../i18n';
import { refusalText } from '../../components/states';
import { Modal } from '../../components/Modal';
import { formatMinutes } from './model';

interface PreviewLine {
  line: number;
  ok: boolean;
  error?: string;
}

interface Preview {
  lines: PreviewLine[];
  importable: number;
  refused: number;
  totalMinutes: number;
  previewSha256: string;
}

export interface ImportPanelProps {
  workspaceId: string;
  me: string;
  keyFor: (slot: string) => string;
  saving: boolean;
  onImported: () => void;
  onClose: () => void;
}

export function ImportPanel({ workspaceId, me, keyFor, saving, onImported, onClose }: ImportPanelProps) {
  const t = useT();
  const client = useClient();
  const [csv, setCsv] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [done, setDone] = useState<number | null>(null);

  const read = async (file: File) => {
    setError(null);
    setDone(null);
    const text = await file.text();
    setCsv(text);
    const { body } = await client.call('time_import_preview', { workspaceId, csv: text, userId: me });
    if (isErr(body)) {
      setError(body);
      setPreview(null);
      return;
    }
    setPreview(body as unknown as Preview);
  };

  const commit = async () => {
    if (csv === null || preview === null) return;
    const { body } = await client.call('time_import_commit', {
      workspaceId,
      csv,
      userId: me,
      expectPreviewSha256: preview.previewSha256,
      idempotencyKey: keyFor(`import:${preview.previewSha256}`),
    });
    if (isErr(body)) {
      setError(body);
      return;
    }
    setDone((body as unknown as { importedCount: number }).importedCount);
    setPreview(null);
    onImported();
  };

  return (
    <Modal open onClose={onClose} title={t('time.import.title')} closeLabel={t('time.import.close')}>
      <label className="time-field">
        <span>{t('time.import.file')}</span>
        <input
          className="field"
          type="file"
          accept=".csv,text/csv,text/plain"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file !== undefined) void read(file);
          }}
        />
      </label>
      {error !== null && (
        <p className="time-hint" role="alert">
          {refusalText(t, error, { own: 'time.error', known: ['import_line_refused', 'preview_stale', 'nothing_to_import'], params: { line: String((error as { line?: unknown }).line ?? '') } })}
        </p>
      )}
      {preview !== null && (
        <section aria-label={t('time.import.preview')}>
          <p>
            {preview.importable} · {formatMinutes(preview.totalMinutes)}
          </p>
          {preview.lines
            .filter((l) => !l.ok)
            .map((l) => (
              <p key={l.line} className="time-notes">
                {t('time.import.refused', { line: String(l.line), error: l.error ?? '' })}
              </p>
            ))}
          <button type="button" className="btn btn--secondary btn--sm" disabled={saving || preview.importable === 0} onClick={() => void commit()}>
            {t('time.import.commit', { count: String(preview.importable) })}
          </button>
        </section>
      )}
      {done !== null && <p role="status">{t('time.import.done', { count: String(done) })}</p>}
    </Modal>
  );
}
