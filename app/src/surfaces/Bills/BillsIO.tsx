/**
 * D237 (kr-io-import, kr-io-export): the CSV import and export of Kreditoren, two glyphs in the header
 * left of "Rechnung erfassen" (DESIGN.md: secondary actions sit to the primary's left), their words on
 * hover.
 *
 *  - Importieren: pick a CSV, and the engine answers a PREVIEW first (`import_vendor_bills` with
 *    `preview:true`, nothing written): how many rows it would import and why each other row is skipped.
 *    Only "Importieren" in that drawer writes, and every row becomes a DRAFT (nothing posts). The
 *    preview and the apply carry one key per file (D153), so a lost answer replays.
 *  - Herunterladen: bills or their payments as the engine's CSV (`export_vendor_bills`), saved under
 *    the filename the engine names. Read-only.
 */
import { useRef, useState, type RefObject } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useT, formatDate } from '../../i18n';
import { IconButton } from '../../components/IconButton';
import { OverflowMenu } from '../../components/OverflowMenu';
import { DetailDrawer } from '../../components/DetailDrawer';
import { ErrorBanner } from '../../components/states';
import { downloadCsv } from '../../lib/csv';
import { fileToText, importReasonKey, parseImport, type ImportAnswer } from './kreditorenModel';
import { kreditorenErrorMessage } from './kreditorenErrors';

/** `ask`: the page starts it from a menu of its own, so no button is drawn here. */
export function BillsImport({ workspaceId, canPost, onImported, ask: askRef }: { workspaceId: string; canPost: boolean; onImported: () => void; ask?: RefObject<(() => void) | null> }) {
  const t = useT();
  const client = useClient();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; csv: string; key: string } | null>(null);
  const [answer, setAnswer] = useState<ImportAnswer | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Err | null>(null);

  const ask = async (csv: string, key: string, preview: boolean) => {
    setBusy(true);
    setFailure(null);
    const response = await client.call('import_vendor_bills', { workspaceId, csv, ...(preview ? { preview: true } : {}), idempotencyKey: key });
    setBusy(false);
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    const parsed = parseImport(response.body);
    setAnswer(parsed);
    if (!preview && parsed !== null && parsed.created.length > 0) onImported();
  };

  const close = () => {
    setFile(null);
    setAnswer(null);
    setFailure(null);
  };

  const applied = answer !== null && !answer.preview;
  if (askRef !== undefined) askRef.current = () => input.current?.click();

  return (
    <>
      <input
        ref={input}
        type="file"
        accept=".csv,text/csv"
        className="visually-hidden"
        tabIndex={-1}
        aria-hidden="true"
        data-testid="bills-import-file"
        onChange={(event) => {
          const picked = event.target.files?.[0];
          event.target.value = '';
          if (picked === undefined) return;
          void fileToText(picked).then((csv) => {
            const key = crypto.randomUUID();
            setFile({ name: picked.name, csv, key });
            setAnswer(null);
            void ask(csv, key, true);
          });
        }}
      />
      {askRef === undefined && (
        <IconButton icon="import" name={t('bills.io.import')} context={t('bills.io.importContext')} disabled={!canPost} onClick={() => input.current?.click()} />
      )}
      {file !== null && (
        <DetailDrawer
          open
          onClose={close}
          title={t('bills.io.importTitle', { file: file.name })}
          closeLabel={t('bills.close')}
          footer={
            applied ? undefined : (
              <button
                type="button"
                className="btn btn--primary"
                disabled={busy || answer === null || answer.importable === 0 || !canPost}
                onClick={() => void ask(file.csv, file.key, false)}
              >
                {t('bills.io.apply', { n: answer?.importable ?? 0 })}
              </button>
            )
          }
        >
          {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}
          {answer !== null && (
            <>
              <p className="bill-frozen" role="status">
                {applied
                  ? t('bills.io.created', { n: answer.created.length })
                  : t('bills.io.importable', { n: answer.importable })}
              </p>
              {answer.skipped.length > 0 && (
                <table className="bills-io-table">
                  <caption className="visually-hidden">{t('bills.io.skippedCaption')}</caption>
                  <thead>
                    <tr>
                      <th scope="col" className="t-num">{t('bills.io.line')}</th>
                      <th scope="col">{t('bills.io.reasonHead')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {answer.skipped.map((row) => {
                      const words = importReasonKey(row.reason);
                      return (
                        <tr key={`skip-${row.line}`}>
                          <td className="t-num">{row.line}</td>
                          <td title={row.reason}>{words === null ? row.reason : t(words.key, words.params)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
              {answer.refused.length > 0 && (
                <ul className="bills-detail-list" aria-label={t('bills.io.refusedCaption')}>
                  {answer.refused.map((row) => (
                    <li key={`refused-${row.line}`}>
                      <span className="t-num">{t('bills.io.lineN', { n: row.line })}</span>
                      <span>{kreditorenErrorMessage(t, { ok: false, error: row.error })}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </DetailDrawer>
      )}
    </>
  );
}

/** `day`: the past day the list shows. The file is then that day's, and the engine puts the day in its name. */
export function BillsExport({ workspaceId, day, ask: askRef }: { workspaceId: string; day: string | null; ask?: RefObject<((what: 'bills' | 'payments') => void) | null> }) {
  const t = useT();
  const client = useClient();
  const [failure, setFailure] = useState<Err | null>(null);
  const [last, setLast] = useState<string | null>(null);

  const fetchCsv = async (what: 'bills' | 'payments') => {
    setFailure(null);
    const response = await client.call('export_vendor_bills', { workspaceId, what, ...(day === null ? {} : { openAsOf: day }) });
    if (isErr(response.body)) {
      setFailure(response.body);
      return;
    }
    const body = response.body as { csv?: unknown; filename?: unknown };
    if (typeof body.csv !== 'string') return;
    const name = typeof body.filename === 'string' ? body.filename : `kreditoren-${what}.csv`;
    downloadCsv(name, body.csv);
    setLast(name);
  };
  if (askRef !== undefined) askRef.current = (what) => void fetchCsv(what);

  return (
    <>
      {askRef === undefined && <OverflowMenu
        icon="download"
        label={t('bills.io.export')}
        tooltip={day === null ? t('bills.io.exportContext') : t('bills.io.exportDay', { date: formatDate(day) })}
        items={[
          { key: 'bills', label: t('bills.io.exportBills'), onSelect: () => void fetchCsv('bills') },
          { key: 'payments', label: t('bills.io.exportPayments'), onSelect: () => void fetchCsv('payments') },
        ]}
      />}
      {last !== null && (
        <span className="visually-hidden" role="status">
          {t('bills.io.exported', { file: last })}
        </span>
      )}
      {failure !== null && <ErrorBanner error={failure} message={kreditorenErrorMessage(t, failure)} />}
    </>
  );
}
