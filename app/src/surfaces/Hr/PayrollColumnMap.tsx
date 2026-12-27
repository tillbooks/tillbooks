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
 *
 * The unit of the amounts is what the file proves (a header naming Rappen, or decimals in the figures); where it proves
 * nothing («6000»), the person says it for this file, seeing the first amount read both ways. A saved mapping is no answer.
 * A refused preview leaves the step open with every choice in place.
 */
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { useClient } from '../../lib/client-context';
import { isErr, type Err } from '../../lib/client';
import { useCan } from '../../lib/capabilities';
import { useWorkspaceId } from '../../app/workspace';
import { formatMoney, useT } from '../../i18n';
import { Select } from '../../components/Select';
import { IconButton } from '../../components/IconButton';
import { Field } from '../../components/Field';
import { Modal } from '../../components/Modal';
import { ErrorBanner, ownsWording, refusalText } from '../../components/states';
import { PageExplain } from '../../components/PageExplain';

/** The columns the step offers. `debit` and `credit` become the engine's columns by the unit (`columnMapOf`). */
export const MAPPABLE_COLUMNS = ['account_number', 'debit', 'credit', 'cost_center', 'description', 'date', 'project', 'wage_month'] as const;
export const REQUIRED_COLUMNS = ['account_number', 'debit', 'credit'] as const;

/** The unit of the amounts: `''` while neither the file nor a person has said it. */
export type AmountUnit = 'francs' | 'rappen' | '';

/** A wage file as the step reads it: its header line and the rows below, cell by cell. */
export interface WageTable {
  headers: string[];
  rows: string[][];
}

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

/** UTF-16 by its first bytes, valid UTF-8, anything else Windows-1252, as the engine reads it (`src/core/payroll/wageFileReader.ts`). */
export function decodeWageFile(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  if (view[0] === 0xff && view[1] === 0xfe) return new TextDecoder('utf-16le').decode(view);
  if (view[0] === 0xfe && view[1] === 0xff) return new TextDecoder('utf-16be').decode(view);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(view); } catch { return new TextDecoder('windows-1252').decode(view); }
}

function splitLine(line: string, separator: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; } else if (ch === '"') quoted = false; else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === separator) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** The semicolons and tabs of a line, outside quotes. */
function marks(line: string): string[] {
  const outside = line.replace(/"(?:[^"]|"")*"/g, '');
  return [';', '\t'].filter((c) => outside.includes(c));
}

/** «#;Konto;Soll;Haben» is a header with a running number, no remark; in a comma file only in quotes. */
function isNumberedHeader(line: string): boolean {
  const separator = marks(line)[0] ?? ',';
  const [first, ...names] = splitLine(line, separator);
  return first === '#' && names.filter((n) => n !== '').length >= 3 && (separator !== ',' || line.trimStart().startsWith('"'));
}

/**
 * A wage file as headers and rows, without empty lines and `#` rows. The header shows the separator: a semicolon or a tab, else
 * a comma; with both the file has no columns, and the engine says why. Tested on the engine's own table of files.
 */
export function csvTable(text: string): WageTable {
  const filled = text.replace(/^\uFEFF/, '').split(text.includes('\n') ? /\r?\n/ : '\r').filter((l) => l.trim() !== '');
  if (/^"?sep=/i.test(filled[0] ?? '')) filled.shift();
  const remark = (l: string) => /^\s*"?\s*#/.test(l);
  const at = filled.findIndex((l) => !remark(l) || isNumberedHeader(l));
  const head = filled[at];
  if (head === undefined || marks(head).length === 2) return { headers: [], rows: [] };
  const separator = marks(head)[0] ?? ',';
  return { headers: splitLine(head, separator), rows: filled.slice(at + 1).filter((l) => !remark(l)).map((l) => splitLine(l, separator)) };
}

/** The unit the file proves for these two columns: a header naming Rappen, or an amount with decimals (never Rappen). */
export function unitInFile(table: WageTable, debit: string | undefined, credit: string | undefined): AmountUnit {
  const heads = [debit, credit].filter((h): h is string => h !== undefined && h !== '');
  // The same words the engine refuses under francs (`SAYS_RAPPEN` in src/core/payroll/wageFileReader.ts).
  if (heads.some((h) => /rappen|(?:^|[^\p{L}])(?:rp|cts?|centimes)(?:$|[^\p{L}])/iu.test(h) || /\p{Ll}(?:Rp|Cts?)(?:$|[^\p{L}])/u.test(h))) return 'rappen';
  const at = heads.map((h) => table.headers.indexOf(h));
  // `0.00` proves nothing: a file in Rappen can write its empty side like that.
  return table.rows.some((row) => at.some((i) => /[1-9].*[.,](?:\d{1,2}|[-\u2013])$|[.,](?:0?[1-9]|[1-9]\d)$/.test((row[i] ?? '').trim()))) ? 'francs' : '';
}

/** The first amount that is not zero, as the figure it is written with: what the two units would make of it. */
function firstFigure(table: WageTable, debit: string | undefined, credit: string | undefined): number {
  const at = [debit, credit].map((h) => table.headers.indexOf(h ?? '')).filter((i) => i >= 0);
  return table.rows.flatMap((row) => at.map((i) => Number((row[i] ?? '').replace(/\D/g, '')))).find((n) => n > 0) ?? 0;
}

/** The step's columns out of an engine `columnMap`, and the unit it was saved with. */
function columnsOf(columnMap: Record<string, string>): { map: Record<string, string>; unit: AmountUnit } {
  const { debit_rappen: d, credit_rappen: c, ...rest } = columnMap;
  if (d === undefined && c === undefined) return { map: rest, unit: rest.debit === undefined && rest.credit === undefined ? '' : 'francs' };
  return { map: { ...rest, ...(d === undefined ? {} : { debit: d }), ...(c === undefined ? {} : { credit: c }) }, unit: 'rappen' };
}

/** The engine's `columnMap`: the unit stands in the name of the amount columns. */
function columnMapOf(map: Record<string, string>, unit: AmountUnit): Record<string, string> {
  if (unit !== 'rappen') return { ...map };
  return Object.fromEntries(Object.entries(map).map(([c, h]) => [c === 'debit' || c === 'credit' ? `${c}_rappen` : c, h]));
}

/** A header named like the canonical column maps itself. */
function byName(headers: readonly string[]): Record<string, string> {
  const own = ['account_number', 'debit', 'credit', 'debit_rappen', 'credit_rappen', ...MAPPABLE_COLUMNS.slice(3)];
  return columnsOf(Object.fromEntries(own.filter((c) => headers.includes(c)).map((c) => [c, c]))).map;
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

const FILE_REFUSALS: ReadonlySet<string> = new Set([
  'missing_account', 'invalid_date', 'comma_without_quotes', 'row_length', 'text_before_column', 'hash_row', 'invalid_quotes', 'duplicate_column', 'unknown_column', 'separator_unclear', 'amount_unit_conflict',
]);

/** Refusals of a posting that name the line when the row came out of a file. */
const LINE_REFUSALS: ReadonlySet<string> = new Set(['unknown_account', 'unknown_cost_center', 'date_mismatch']);

/** A refusal of the file in words that name the row and the figure it is about. */
export function fileRefusal(t: ReturnType<typeof useT>, error: Err): string {
  const found = error as unknown as Record<string, unknown>;
  const code = error.error;
  const said = (key: string) => (typeof found[key] === 'string' || typeof found[key] === 'number' ? (found[key] as string | number) : '');
  const params = Object.fromEntries(['line', 'header', 'cells', 'columns', 'currency', 'value', 'accountNumber', 'costCenter', 'date'].map((k) => [k, said(k)]));
  const say = (key: string) => refusalText(t, key, { own: 'payroll.err', params });
  if (code === 'invalid_amount' && params.value !== '') return say(found.negative === true ? 'amountNegative' : found.unit === 'rappen' ? 'amountNotRappen' : 'amountNotFrancs');
  if (code === 'unsupported_currency' && params.currency !== '') return say('otherCurrency');
  if (code === 'text_before_column' && /^[-\u2013]$/.test(String(params.value))) return say('dash_before_column');
  // A total row («Total;6000.00;6000.00») has a text where the account belongs: the row is wrong, not the column.
  if (code === 'text_before_column' && found.column === 'account_number') return say('not_an_account');
  if (params.line !== '') {
    if (code === 'invalid_line' && typeof found.sides === 'string') return say(`sides.${found.sides}`);
    if (LINE_REFUSALS.has(code)) return say(`at.${code}`);
  }
  if (FILE_REFUSALS.has(code)) return say(code);
  return refusalText(t, error, { own: ownsWording('payroll.map.err', code) ? 'payroll.map.err' : 'payroll.err' });
}

/** The help beside the upload and beside a refusal: one good file. */
export function WageFileHelp() {
  const t = useT();
  return (
    <PageExplain of="wageFile" help={{ label: t('payroll.help.label'), title: t('payroll.help.title') }} />
  );
}

export interface PayrollColumnMapProps {
  /** The file whose columns are asked for, or null while none are. The same file asked for again keeps its choices. */
  table: WageTable | null;
  /** Runs the preview; a refusal comes back and is shown in the step, which stays open. */
  onApply: (choice: ColumnMapChoice) => Promise<Err | null>;
  /** Closed without a preview, with the refusal it was closed on. */
  onCancel: (refused: Err | null) => void;
}

export function PayrollColumnMap({ table, onApply, onCancel }: PayrollColumnMapProps) {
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
  const [stated, setStated] = useState<AmountUnit>('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Err | null>(null);
  const known = useRef<WageTable | null>(null);
  const refusal = useRef<HTMLDivElement>(null);
  // The latest callback, so a re-render of the card mid-load never cancels the step's decision.
  const onApplyRef = useRef(onApply);
  onApplyRef.current = onApply;

  // The refusal stands above the columns, and the button that caused it below them: bring it into sight.
  useEffect(() => { if (error !== null) refusal.current?.scrollIntoView?.({ block: 'center' }); }, [error]);

  // A new file: decide whether the step is needed, and pre-fill it.
  useEffect(() => {
    if (table === null || workspaceId === null) { setOpen(false); return undefined; }
    if (known.current === table) { setError(null); setOpen(true); return undefined; }
    const { headers } = table;
    // The same columns again (the corrected file after a refusal): they stand. The unit is asked for every file.
    if (known.current !== null && known.current.headers.join('\n') === headers.join('\n')) { known.current = table; setStated(''); setError(null); setOpen(true); return undefined; }
    // No columns to choose from: the engine says what is wrong with the file.
    if (headers.length === 0) { void onApplyRef.current({}); return undefined; }
    let live = true;
    void (async () => {
      const [step, list] = await Promise.all([
        client.call('settings_get', { workspaceId, key: 'payroll.column_map_step' }),
        client.call('list_payroll_mappings', { workspaceId }),
      ]);
      if (!live) return;
      const always = !isErr(step.body) && ((step.body as { setting?: { value?: unknown } }).setting?.value === 'always');
      const own = byName(headers);
      const told = unitInFile(table, own.debit, own.credit);
      // Straight on only when the file names its columns and its unit; `debit` over whole figures still asks, and so does
      // one column in francs beside one in Rappen.
      const ownPair = headers.includes('debit_rappen') === headers.includes('credit_rappen');
      if (REQUIRED_COLUMNS.every((c) => own[c] !== undefined) && ownPair && told !== '' && !always) { void onApplyRef.current({}); return; }
      known.current = table;
      const mappings = isErr(list.body) ? [] : mappingsOf(list.body);
      const fit = mappings.find((m) => fits(m, headers));
      setSaved(mappings);
      setMappingId(fit?.mappingId ?? NONE);
      setMap(fit === undefined ? own : columnsOf(fit.columnMap).map);
      setStated('');
      setNaming(false);
      setName('');
      setError(null);
      setOpen(true);
    })();
    return () => { live = false; };
  }, [table, workspaceId, client]);

  const told = useMemo(() => (table === null ? '' : unitInFile(table, map.debit, map.credit)), [table, map]);
  const unit = told === '' ? stated : told;
  const figure = useMemo(() => (table === null ? 0 : firstFigure(table, map.debit, map.credit)), [table, map]);
  const amountsChosen = (map.debit ?? '') !== '' && (map.credit ?? '') !== '';
  const missing = useMemo(
    () => [...REQUIRED_COLUMNS.filter((c) => (map[c] ?? '') === '').map((c) => t(`payroll.map.col.${c}`)), ...(amountsChosen && unit === '' ? [t('payroll.map.unit')] : [])],
    [map, amountsChosen, unit, t],
  );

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
    if (m === undefined) return;
    setMap(columnsOf(m.columnMap).map);
  }, [saved]);

  const save = useCallback(async () => {
    if (workspaceId === null || name.trim() === '') return;
    setError(null);
    const res = await client.call('payroll_mapping_save', { workspaceId, name: name.trim(), columnMap: columnMapOf(map, unit), idempotencyKey: newKey() });
    if (isErr(res.body)) { setError(res.body); return; }
    const id = String((res.body as Record<string, unknown>).mappingId ?? '');
    setSaved((prev) => [...prev, { mappingId: id, name: name.trim(), columnMap: columnMapOf(map, unit) }]);
    setMappingId(id);
    setNaming(false);
    setName('');
  }, [client, workspaceId, name, map, unit]);

  const apply = useCallback(async () => {
    setError(null);
    setBusy(true);
    // The posting names the saved mapping only while it is read with that mapping's unit.
    const same = columnsOf(saved.find((s) => s.mappingId === mappingId)?.columnMap ?? {}).unit === unit;
    const refused = await onApply({ columnMap: columnMapOf(map, unit), ...(mappingId === NONE || !same ? {} : { mappingId }) });
    setBusy(false);
    setError(refused);
  }, [map, unit, mappingId, saved, onApply]);

  // While the preview runs the step stays: its refusal has to land somewhere.
  const cancel = useCallback(() => {
    if (busy) return;
    setOpen(false);
    onCancel(error);
  }, [onCancel, error, busy]);

  if (table === null) return null;
  const headerOptions = [{ value: NONE, label: t('payroll.map.none') }, ...table.headers.filter((h) => h !== '').map((h) => ({ value: h, label: h }))];

  return (
    <Modal
      open={open}
      onClose={cancel}
      title={t('payroll.map.title')}
      closeLabel={t('payroll.map.cancel')}
      footer={
        <>
          <button type="button" className="btn btn--secondary" disabled={busy} onClick={cancel}>{t('payroll.map.cancel')}</button>
          <button
            type="button"
            className="btn btn--primary"
            disabled={busy || missing.length > 0}
            title={missing.length > 0 ? t('payroll.map.missing', { columns: missing.join(', ') }) : undefined}
            onClick={() => void apply()}
          >
            {t('payroll.map.apply')}
          </button>
        </>
      }
    >
      <div className="form-stack payroll-map">
        {error !== null && (
          <div ref={refusal} className="payroll-map-refusal">
            <ErrorBanner error={error} message={fileRefusal(t, error)} />
            <WageFileHelp />
          </div>
        )}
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
          <Fragment key={c}>
            <Field label={t(`payroll.map.col.${c}`)}>
              <Select value={map[c] ?? NONE} onChange={(h) => pick(c, h)} options={headerOptions} ariaLabel={t(`payroll.map.col.${c}`)} />
            </Field>
            {/* Asked when the file does not prove it: «6000» can be francs or Rappen. */}
            {c === 'credit' && amountsChosen && told === '' && (
              <Field label={t('payroll.map.unit')}>
                <Select
                  value={unit}
                  onChange={(u) => setStated(u as AmountUnit)}
                  options={(['francs', 'rappen'] as const).map((u) => ({ value: u, label: t(`payroll.map.unitOf.${u}`, { amount: formatMoney(figure * (u === 'francs' ? 100 : 1), 'CHF') }) }))}
                  placeholder={t('payroll.map.unitChoose')}
                  ariaLabel={t('payroll.map.unit')}
                />
              </Field>
            )}
          </Fragment>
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
