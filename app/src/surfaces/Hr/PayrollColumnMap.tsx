/**
 * Q05 (D242), lo-imp-columnmap and lo-imp-saved-mapping: the mapping step of the Lohnbuchung card.
 *
 * Between the upload and the preview: the provider file's headers are mapped onto the engine's canonical columns
 * (one shared `Select` per column), optionally from a saved mapping, and a mapping can be saved per provider
 * (`payroll_mapping_save`). `onApply` hands the `columnMap` (canonical -> provider header) and the `mappingId` back to
 * the card, which sends them with `wage_journal_post`. The engine stays the gate (`missing_columns`).
 *
 * Setting `payroll.column_map_step`: `auto` (default) applies straight away, with no map, when the file already
 * carries the three required columns, which is today's flow; `always` opens the step for every file.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { useT } from '../../i18n';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { ErrorBanner, refusalText } from '../../components/states';

/** The engine's `PAYROLL_MAPPING_COLUMNS` (`src/core/payroll/mappings.ts`) the mapping step offers, without `currency`. */
export const MAPPABLE_COLUMNS = ['account_number', 'debit_rappen', 'credit_rappen', 'cost_center', 'description', 'date', 'project', 'wage_month'] as const;
export const REQUIRED_COLUMNS = ['account_number', 'debit_rappen', 'credit_rappen'] as const;

export interface ColumnMapChoice {
  columnMap?: Record<string, string>;
  mappingId?: string;
}

interface SavedMapping {
  mappingId: string;
  name: string;
  columnMap: Record<string, string>;
}

const newKey = () => crypto.randomUUID();
const NONE = '';

/** The header line of a CSV text: the first line that is not empty and not a `#` comment, split on commas. */
export function csvHeaders(text: string): string[] {
  const line = text.replace(/^﻿/, '').split(/\r?\n/).find((l) => l.trim() !== '' && !l.trimStart().startsWith('#'));
  if (line === undefined) return [];
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out.filter((h) => h !== '');
}

/** A header named like the canonical column maps itself. */
function byName(headers: readonly string[]): Record<string, string> {
  const map: Record<string, string> = {};
  for (const c of MAPPABLE_COLUMNS) if (headers.includes(c)) map[c] = c;
  return map;
}

function fits(mapping: SavedMapping, headers: readonly string[]): boolean {
  const used = Object.values(mapping.columnMap);
  return used.length > 0 && used.every((h) => headers.includes(h));
}

function mappingsOf(body: unknown): SavedMapping[] {
  const list = body !== null && typeof body === 'object' ? (body as { mappings?: unknown }).mappings : undefined;
  if (!Array.isArray(list)) return [];
  return list.flatMap((m) => {
    const r = m as Record<string, unknown>;
    if (typeof r.mappingId !== 'string' || typeof r.name !== 'string') return [];
    const cm = r.columnMap !== null && typeof r.columnMap === 'object' ? (r.columnMap as Record<string, string>) : {};
    return [{ mappingId: r.mappingId, name: r.name, columnMap: cm }];
  });
}

export interface PayrollColumnMapProps {
  /** The headers of the file waiting for its preview, or null while no file waits. */
  headers: readonly string[] | null;
  onApply: (choice: ColumnMapChoice) => void;
  onCancel: () => void;
}

export function PayrollColumnMap({ headers, onApply, onCancel }: PayrollColumnMapProps) {
  const t = useT();
  const client = useClient();
  const workspaceId = useWorkspaceId();
  const canSave = useCan('post');

  const [open, setOpen] = useState(false);
  const [saved, setSaved] = useState<SavedMapping[]>([]);
  const [mappingId, setMappingId] = useState(NONE);
  const [map, setMap] = useState<Record<string, string>>({});
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState('');
  const [error, setError] = useState<Err | null>(null);
  const applied = useRef<readonly string[] | null>(null);
  // The latest callback, so a re-render of the card mid-load never cancels the step's decision.
  const onApplyRef = useRef(onApply);
  onApplyRef.current = onApply;

  // A new file: decide whether the step is needed, and pre-fill it.
  useEffect(() => {
    if (headers === null || workspaceId === null) { setOpen(false); return undefined; }
    if (applied.current === headers) return undefined;
    let live = true;
    void (async () => {
      const [step, list] = await Promise.all([
        client.call('settings_get', { workspaceId, key: 'payroll.column_map_step' }),
        client.call('list_payroll_mappings', { workspaceId }),
      ]);
      if (!live) return;
      applied.current = headers;
      const always = !isErr(step.body) && ((step.body as { setting?: { value?: unknown } }).setting?.value === 'always');
      const complete = REQUIRED_COLUMNS.every((c) => headers.includes(c));
      if (complete && !always) { onApplyRef.current({}); return; }
      const mappings = isErr(list.body) ? [] : mappingsOf(list.body);
      const fit = mappings.find((m) => fits(m, headers));
      setSaved(mappings);
      setMappingId(fit?.mappingId ?? NONE);
      setMap(fit !== undefined ? { ...fit.columnMap } : byName(headers));
      setNaming(false);
      setName('');
      setError(null);
      setOpen(true);
    })();
    return () => { live = false; };
  }, [headers, workspaceId, client]);

  const missing = useMemo(() => REQUIRED_COLUMNS.filter((c) => (map[c] ?? '') === ''), [map]);

  const pick = useCallback((column: string, header: string) => {
    setMappingId(NONE);
    setMap((prev) => {
      const next: Record<string, string> = {};
      for (const [c, h] of Object.entries(prev)) if (c !== column && h !== header) next[c] = h;
      if (header !== NONE) next[column] = header;
      return next;
    });
  }, []);

  const pickSaved = useCallback((id: string) => {
    setMappingId(id);
    const m = saved.find((s) => s.mappingId === id);
    if (m !== undefined) setMap({ ...m.columnMap });
  }, [saved]);

  const save = useCallback(async () => {
    if (workspaceId === null || name.trim() === '') return;
    setError(null);
    const res = await client.call('payroll_mapping_save', { workspaceId, name: name.trim(), columnMap: map, idempotencyKey: newKey() });
    if (isErr(res.body)) { setError(res.body); return; }
    const id = String((res.body as Record<string, unknown>).mappingId ?? '');
    setSaved((prev) => [...prev, { mappingId: id, name: name.trim(), columnMap: { ...map } }]);
    setMappingId(id);
    setNaming(false);
    setName('');
  }, [client, workspaceId, name, map]);

  const apply = useCallback(() => {
    setOpen(false);
    onApply({ columnMap: map, ...(mappingId === NONE ? {} : { mappingId }) });
  }, [map, mappingId, onApply]);

  const cancel = useCallback(() => {
    setOpen(false);
    onCancel();
  }, [onCancel]);

  if (headers === null) return null;
  const headerOptions = [{ value: NONE, label: t('payroll.map.none') }, ...headers.map((h) => ({ value: h, label: h }))];

  return (
    <Modal
      open={open}
      onClose={cancel}
      title={t('payroll.map.title')}
      closeLabel={t('payroll.map.cancel')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" onClick={cancel}>{t('payroll.map.cancel')}</button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={missing.length > 0}
            title={missing.length > 0 ? t('payroll.map.missing', { columns: missing.map((c) => t(`payroll.map.col.${c}`)).join(', ') }) : undefined}
            onClick={apply}
          >
            {t('payroll.map.apply')}
          </button>
        </>
      }
    >
      <div className="form-stack payroll-map">
        {error !== null && <ErrorBanner error={error} message={refusalText(t, error, { own: 'payroll.map.err' })} />}
        {saved.length > 0 && (
          <Field label={t('payroll.map.saved')}>
            <Select
              value={mappingId}
              onChange={pickSaved}
              options={[{ value: NONE, label: t('payroll.map.none') }, ...saved.map((s) => ({ value: s.mappingId, label: s.name }))]}
              ariaLabel={t('payroll.map.saved')}
            />
          </Field>
        )}
        {MAPPABLE_COLUMNS.map((c) => (
          <Field key={c} label={t(`payroll.map.col.${c}`)}>
            <Select value={map[c] ?? NONE} onChange={(h) => pick(c, h)} options={headerOptions} ariaLabel={t(`payroll.map.col.${c}`)} />
          </Field>
        ))}
        {canSave && !naming && (
          <IconButton icon="add" context={t('payroll.map.save')} onClick={() => setNaming(true)} disabled={missing.length > 0} />
        )}
        {canSave && naming && (
          <div className="payroll-map-save">
            <Field label={t('payroll.map.name')}>
              <input className="field" value={name} onChange={(e) => setName(e.target.value)} aria-label={t('payroll.map.name')} />
            </Field>
            <button type="button" className="btn btn--secondary" disabled={name.trim() === ''} onClick={() => void save()}>
              {t('payroll.map.saveCta')}
            </button>
          </div>
        )}
      </div>
    </Modal>
  );
}

export default PayrollColumnMap;
