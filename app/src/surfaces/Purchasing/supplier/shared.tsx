/**
 * D236 Einkauf (supplier slice): the small Studio helpers its components share. A setting read, the
 * refusal words of the slice, and the one CSV import control (choose a file, check, import), so the
 * price list import and the PO import look and behave alike. The engine is the gate: the control only
 * shows what `preview` answered and sends `apply`.
 */
import { useEffect, useRef, useState } from 'react';

import { useClient } from '../../../lib/client-context';
import { isErr, type Err } from '../../../lib/client';
import { useWorkspaceId } from '../../../app/workspace';
import { useT } from '../../../i18n';
import { ErrorBanner, refusalText } from '../../../components/states';
import { IconButton } from '../../../components/IconButton';

export const newKey = () => crypto.randomUUID();

/** One workspace setting's value (null while unknown, or when the read fails). */
export function useSetting(key: string): string | number | boolean | null {
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const [value, setValue] = useState<string | number | boolean | null>(null);
  useEffect(() => {
    if (workspaceId === null) return undefined;
    let live = true;
    void client.call('settings_get', { workspaceId, key }).then(
      ({ body }) => {
        const setting = !isErr(body) && body !== null && typeof body === 'object' ? (body as { setting?: { value?: unknown } }).setting : undefined;
        const v = setting?.value;
        if (live) setValue(typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' ? v : null);
      },
      () => {
        if (live) setValue(null);
      },
    );
    return () => {
      live = false;
    };
  }, [client, workspaceId, key]);
  return value;
}

const KNOWN = ['price_breaks_off', 'price_valid_to_off', 'price_import_off', 'po_import_off', 'import_has_errors', 'import_order_refused', 'invalid_reference', 'invalid_input', 'agreement_in_use'];

/** The slice's refusal words (`sup.error.<code>`), the shared catalogue after them. */
export function useSupRefusal(): (error: Err) => string {
  const t = useT();
  return (error: Err) => refusalText(t, error, { own: 'sup.error', known: KNOWN });
}

interface ImportProps {
  verb: 'supplier_price_import' | 'po_import';
  /** Extra input for both calls (a fixed supplier, a mapping). */
  extra?: Record<string, unknown>;
  label: string;
  onDone: () => void;
}

/**
 * The CSV import control: a file is read in the browser, `preview` names what it would do, `apply`
 * writes it. Hidden behind one icon until used.
 */
export function CsvImport({ verb, extra, label, onDone }: ImportProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const words = useSupRefusal();
  const input = useRef<HTMLInputElement | null>(null);
  const [csv, setCsv] = useState<string | null>(null);
  const [preview, setPreview] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<Err | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const call = async (mode: 'preview' | 'apply', text: string) => {
    if (workspaceId === null) return;
    setError(null);
    const res = await client.call(verb, { workspaceId, csv: text, mode, ...(extra ?? {}), ...(mode === 'apply' ? { idempotencyKey: newKey() } : {}) });
    if (isErr(res.body)) {
      setError(res.body);
      return;
    }
    const body = res.body as Record<string, unknown>;
    if (mode === 'preview') setPreview(body);
    else {
      setPreview(null);
      setCsv(null);
      const n = typeof body.added === 'number' ? body.added : typeof body.created === 'number' ? body.created : 0;
      setDone(body.alreadyImported === true ? t('sup.import.already') : t('sup.import.done', { n }));
      onDone();
    }
  };

  const counts = preview?.counts as Record<string, number> | undefined;
  const refusedRows = Array.isArray(preview?.rows)
    ? (preview.rows as { line: number; status: string; error?: string }[]).filter((r) => r.status === 'refused')
    : Array.isArray(preview?.orders)
      ? (preview.orders as { ref: string; problems: { line: number; error: string }[] }[]).flatMap((o) => o.problems)
      : [];

  return (
    <div className="sup-import">
      <IconButton icon="import" name={label} context={t('sup.import.file')} onClick={() => input.current?.click()} />
      <input
        ref={input}
        type="file"
        accept=".csv,text/csv"
        hidden
        aria-label={t('sup.import.file')}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file === undefined) return;
          setDone(null);
          void file.text().then((text) => {
            setCsv(text);
            void call('preview', text);
          });
          e.target.value = '';
        }}
      />
      {error !== null && <ErrorBanner message={words(error)} />}
      {done !== null && <span role="status">{done}</span>}
      {preview !== null && csv !== null && counts !== undefined && (
        <div className="sup-import-preview" role="status">
          <span>
            {'new' in counts
              ? t('sup.import.counts', { new: counts.new ?? 0, duplicate: counts.duplicate ?? 0, refused: counts.refused ?? 0 })
              : t('sup.import.orderCounts', { orders: counts.orders ?? 0, refused: counts.refused ?? 0 })}
          </span>
          {refusedRows.length > 0 && (
            <ul>
              {refusedRows.slice(0, 10).map((r, i) => (
                <li key={i}>
                  {t('sup.import.line', { line: r.line })}: {words({ ok: false, error: r.error ?? 'invalid_input' } as Err)}
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="btn btn--primary btn--sm" disabled={refusedRows.length > 0} onClick={() => void call('apply', csv)}>
            {t('sup.import.apply')}
          </button>
        </div>
      )}
    </div>
  );
}
