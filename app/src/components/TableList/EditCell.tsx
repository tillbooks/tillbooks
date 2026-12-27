/**
 * A cell that is changed where it stands (`TableColumn.edit`), in the look the owner picked for open items («In der
 * Tabelle», 25.12.2026): the value with a dotted line, a click opens the list or the one field below it, and it is
 * stored at once. The line at the foot takes it back.
 *
 * The page says what the cell may hold and which verb stores it; the engine decides. What holds for every list (what is
 * stored, what is said and where, how it is taken back) stands in `cellActs.ts`.
 *
 * What is booked is never changed here: `can` leaves such a row as plain text.
 */
import { createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';

import { useT } from '../../i18n';
import type { Right } from '../../lib/capabilities';
import type { Err } from '../../lib/client';
import { parseAmountMinor } from '../../lib/decimalInput';
import { ChoiceCell, type Choice } from '../ChoiceCell';
import { ChoiceDay } from '../ChoiceDay';
import { useStoredOnLeave } from '../choiceLeave';
import { useUndoToast } from '../UndoToast';
import { CellActs, type CellOf } from './cellActs';
import './EditCell.css';

/** What a cell hands to its page: a text, a day (ISO), an entry's value; a number; Rappen. Null: nothing. */
export type EditValue = string | number | null;

interface EditCommon<Row> {
  /** The right the engine asks for. Without it the cell is plain text. */
  needs: Right;
  /** `false` for a row that does not change any more (booked, locked, put away): plain text. */
  can?: (row: Row) => boolean;
  /** What stands there now, as it is stored. */
  now: (row: Row) => EditValue;
  /** Stores this one value, through the same verb as the form. The engine's refusal, or null. The list reads itself again (`again`). */
  store: (row: Row, next: EditValue) => Promise<Err | null>;
  /** The cell may be left empty. */
  empty?: boolean;
}

export type ColumnEdit<Row> = EditCommon<Row> &
  (
    | { kind: 'choice'; options: (row: Row) => readonly { value: string; label: string; end?: string }[] }
    | { kind: 'text'; max?: number }
    | { kind: 'number'; /** Digits after the point. Default 0. */ decimals?: number }
    | { kind: 'amount'; currency: (row: Row) => string; /** An amount below zero can stand here. Without it such a row is plain text. */ signed?: boolean }
    | { kind: 'date'; /** The day must lie after this one. */ after?: (row: Row) => string }
  );

/** Every row of the list as the engine has it now, which the page shows at the same time; or why it could not be read. */
export type ReadAgain<Row> = () => Promise<readonly Row[] | Err>;

type TypedKind = 'text' | 'number' | 'amount';

/** What is typed as the value that is stored: a text, a number, or Rappen. Null: it cannot be read as one. */
export function readTyped(kind: TypedKind, typed: string, { decimals = 0, signed = false }: { decimals?: number | undefined; signed?: boolean | undefined } = {}): string | number | null {
  const text = typed.trim();
  if (kind === 'text') return text;
  const plain = text.replace(/['’\s]/g, '').replace(/^−/, '-');
  if (kind === 'amount') {
    const minus = plain.startsWith('-');
    if (minus && !signed) return null;
    const minor = parseAmountMinor(minus ? plain.slice(1) : plain);
    return minor === null || minor < 0 ? null : minus && minor !== 0 ? -minor : minor;
  }
  const point = plain.replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(point) || (point.split('.')[1] ?? '').length > decimals) return null;
  const read = Number(point);
  return Math.abs(read) <= Number.MAX_SAFE_INTEGER ? read : null;
}

/** The stored value as it stands in the field: 1'234.50 for 123450 Rappen. */
export function typedOf(kind: TypedKind, value: EditValue): string {
  if (value === null) return '';
  if (kind !== 'amount' || typeof value !== 'number') return String(value);
  const minor = Math.abs(value);
  return `${value < 0 ? '-' : ''}${String(Math.floor(minor / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, "'")}.${String(minor % 100).padStart(2, '0')}`;
}

const Acts = createContext<CellActs<never> | null>(null);

/** Around a list with cells that change: it holds what happens to them, and its line at the foot outlives the rows, which are read again. */
export function EditsOfList<Row>({ edits, again, rowKey, children }: { edits: ReadonlyMap<string, ColumnEdit<Row>>; again: ReadAgain<Row>; rowKey: (row: Row) => string; children: ReactNode }) {
  const t = useT();
  const { say, refuse, toast } = useUndoToast();
  const now = { t, edits, again, rowKey, say, refuse };
  const [acts] = useState(() => new CellActs<Row>(now));
  acts.of = now;
  useEffect(() => {
    acts.here = true;
    // On the window and before any card listens: a press that leaves a field begins here.
    const begins = () => acts.begins();
    window.addEventListener('pointerdown', begins, true);
    window.addEventListener('keydown', begins, true);
    return () => {
      acts.here = false;
      window.removeEventListener('pointerdown', begins, true);
      window.removeEventListener('keydown', begins, true);
    };
  }, [acts]);
  return (
    <Acts.Provider value={acts as unknown as CellActs<never>}>
      {children}
      {toast}
    </Acts.Provider>
  );
}

interface TypedFieldProps {
  kind: TypedKind;
  label: string;
  /** The value when the list was opened. */
  start: EditValue;
  /** What was typed and refused: it stands in the field again. */
  draft: string | null;
  read: (typed: string) => string | number | null;
  max?: number | undefined;
  currency?: string | undefined;
  empty: boolean;
  /** It stores: the field keeps its text and the cursor, and takes nothing. */
  busy: boolean;
  onEdit: () => void;
  /** Refused as typed: '' is a needed value left empty. */
  onBad: (typed: string) => void;
  onStore: (next: EditValue, typed: string) => void;
}

function TypedField({ kind, label, start, draft, read, max, currency, empty, busy, onEdit, onBad, onStore }: TypedFieldProps) {
  const [typed, setTyped] = useState(draft ?? typedOf(kind, start));
  const [bad, setBad] = useState(draft !== null);
  /** Something was typed since the list opened. Leaving a field nobody touched stores nothing. */
  const touched = useRef(false);
  const id = useId();
  const done = () => {
    if (typed.trim() === '') {
      if (start === null) return;
      if (empty) return onStore(null, typed);
      setBad(true);
      return onBad('');
    }
    const next = read(typed);
    if (next === null) {
      setBad(true);
      return onBad(typed);
    }
    if (next !== start) onStore(next, typed);
  };
  const settled = useStoredOnLeave(() => {
    if (touched.current) done();
  });
  const input = (
    <input
      id={id}
      className={kind === 'amount' ? 't-num' : kind === 'number' ? 'field t-num table-edit-field' : 'field table-edit-field table-edit-field--text'}
      data-begin
      autoComplete="off"
      inputMode={kind === 'text' ? undefined : 'decimal'}
      maxLength={max}
      aria-invalid={bad || undefined}
      readOnly={busy}
      value={typed}
      onChange={(event) => {
        touched.current = true;
        settled.current = false;
        setBad(false);
        onEdit();
        setTyped(event.target.value);
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        done();
        settled.current = true;
      }}
    />
  );
  return (
    <>
      <label className="choice-cell-typed-label" htmlFor={id}>{label}</label>
      {kind === 'amount' ? (
        <span className="choice-amount" data-invalid={bad || undefined}>
          <span className="choice-amount-unit">{currency}</span>
          {input}
        </span>
      ) : (
        input
      )}
    </>
  );
}

export interface EditCellProps<Row> {
  edit: ColumnEdit<Row>;
  row: Row;
  rowId: string;
  columnKey: string;
  /** The column's name, and the row's. */
  column: string;
  name: string;
  /** The value in words, for a screen reader: the button's name takes the place of what it shows. */
  said: string;
  numeric?: boolean;
  /** The cell at rest. */
  children: ReactNode;
}

/** The cell draws the act the list holds for it (`cellActs.ts`), and hands on what the person does. */
export function EditCell<Row>({ edit, row, rowId, columnKey, column, name, said, numeric = false, children }: EditCellProps<Row>) {
  const t = useT();
  const acts = useContext(Acts) as unknown as CellActs<Row> | null;
  const cell = useMemo<CellOf>(() => ({ rowId, columnKey, column, name }), [rowId, columnKey, column, name]);
  const act = useSyncExternalStore(
    useCallback((changed: () => void) => acts?.watch(cell, changed) ?? (() => undefined), [acts, cell]),
    () => acts?.at(cell) ?? null,
  );
  useLayoutEffect(() => acts?.draws(cell), [acts, cell]);
  // Where no list stands around it (a phone's own rows) nothing could take a change back: the value is plain.
  if (acts === null) return <>{children}</>;

  const now = edit.now(row);
  const opened = act === null ? now : act.opened;
  const busy = act?.busy === true;
  const shown = said === '' ? t('dataTable.edit.none') : said;
  const set = (next: EditValue, typed: string | null = null) => void acts.set(cell, edit, row, next, typed, shown);
  const typing = () => acts.typing(cell);
  const bad = (typed: string) => acts.unreadable(cell, typed, typed.trim() === '' ? t('dataTable.edit.needed') : t('dataTable.edit.unreadable', { typed: typed.trim() }));

  // A text or a figure is emptied in its field; a choice and a day have a line for it.
  const none: Choice[] = edit.empty === true && (edit.kind === 'choice' || edit.kind === 'date') ? [{ key: 'none', label: t('dataTable.edit.none'), checked: now === null, onPick: () => set(null) }] : [];
  const choices: Choice[] =
    edit.kind === 'choice'
      ? [...none, ...edit.options(row).map((o) => ({ key: `v:${o.value}`, label: o.label, ...(o.end === undefined ? {} : { end: o.end }), checked: o.value === now, onPick: () => set(o.value) }))]
      : none;
  const typed = (): ReactNode => {
    if (edit.kind === 'choice') return null;
    if (edit.kind === 'date') {
      return (
        <ChoiceDay
          key={String(opened)}
          label={column}
          start={opened as string | null}
          after={edit.after?.(row) ?? ''}
          disabled={busy}
          onEdit={typing}
          onEmpty={() => { if (opened !== null) { if (edit.empty === true) set(null); else bad(''); } }}
          onBad={(why, text) => (why === 'no_day' ? bad(text) : acts.unreadable(cell, text, t('dataTable.edit.tooEarly')))}
          onStore={(day) => set(day)}
        />
      );
    }
    const kind = edit.kind;
    return (
      <TypedField
        key={String(opened)}
        kind={kind}
        label={column}
        start={opened}
        draft={act?.draft ?? null}
        read={(text) => readTyped(kind, text, { decimals: edit.kind === 'number' ? edit.decimals : undefined, signed: edit.kind === 'amount' ? edit.signed : undefined })}
        max={edit.kind === 'text' ? edit.max : undefined}
        currency={edit.kind === 'amount' ? edit.currency(row) : undefined}
        empty={edit.empty === true}
        busy={busy}
        onEdit={typing}
        onBad={bad}
        onStore={(next, text) => set(next, text)}
      />
    );
  };
  const blank = children === null || children === undefined || children === false || children === '';
  return (
    <ChoiceCell
      className="table-edit"
      label={t('dataTable.edit.label', { column, name, value: shown })}
      value={blank ? <span className="table-edit-none">–</span> : children}
      choices={choices}
      typed={edit.kind === 'choice' ? undefined : typed}
      openState={[act?.open === true, (next) => (next ? act?.open !== true && acts.open(cell, now) : acts.close(cell))]}
      busy={busy}
      refusal={act?.said?.words ?? null}
      numeric={numeric}
    />
  );
}
