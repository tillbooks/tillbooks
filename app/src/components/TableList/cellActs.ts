/**
 * What happens to the values changed in the cells of one list (`docs/planning/design/cell-edit.md`). The list holds every
 * act; a cell only draws it, because a cell can vanish at any moment, also through the very answer that refuses.
 */
import { UNREADABLE_ANSWER, type Err } from '../../lib/client';
import type { useT } from '../../i18n';
import { isRightRefusal } from '../states/missingRight';
import { refusalText } from '../states/refusalText';
import type { ColumnEdit, EditValue, ReadAgain } from './EditCell';

export interface Act {
  open: boolean;
  /** The value when the card was opened: what a change is measured against, and what it is taken back to. */
  opened: EditValue;
  /** What was typed and refused. */
  draft: string | null;
  busy: boolean;
  /** `refused` and `unreadable`: nothing changed. `unknown`: no answer came, and the rows do not say. */
  said: { kind: 'refused' | 'unreadable' | 'unknown'; words: string } | null;
}

/** Which cell, and its names for a sentence. */
export interface CellOf {
  rowId: string;
  columnKey: string;
  column: string;
  name: string;
}

export interface ActsOf<Row> {
  t: ReturnType<typeof useT>;
  /** What the columns say by now: a page's act may change between a change and its way back. */
  edits: ReadonlyMap<string, ColumnEdit<Row>>;
  again: ReadAgain<Row>;
  rowKey: (row: Row) => string;
  /** The line at the foot. */
  say: (text: string, undo: () => Promise<boolean | 'gone'>) => void;
  refuse: (text: string) => void;
}

/** A row whose cell stays plain text: the page says so, or the field could not show its amount. */
export function editable<Row>(edit: ColumnEdit<Row>, row: Row): boolean {
  if (edit.can?.(row) === false) return false;
  const now = edit.now(row);
  return !(edit.kind === 'amount' && edit.signed !== true && typeof now === 'number' && now < 0);
}

/** The call may have stored all the same: only the rows say what is true. */
const lost = (error: Err): boolean => error.error === 'transport_error' || error.error === 'unexpected_error';

const idOf = (cell: CellOf): string => JSON.stringify([cell.rowId, cell.columnKey]);

/** The list whose card was opened last, of all lists on the page. */
let lastOpened: { makeWay: () => void } | null = null;

export class CellActs<Row> {
  /** Set anew with every drawing of the list. */
  of: ActsOf<Row>;
  /** The list is on the page. */
  here = true;
  private readonly acts = new Map<string, Act>();
  /** The cell of this list whose card was opened last. */
  private opener: CellOf | null = null;
  private readonly drawn = new Map<string, number>();
  private readonly watchers = new Map<string, Set<() => void>>();
  /** What the press or key that is running now brought: the same one may not close it unread. A press lasts until its click. */
  private readonly fresh = new Set<string>();

  constructor(of: ActsOf<Row>) {
    this.of = of;
  }

  at(cell: CellOf): Act | null {
    return this.acts.get(idOf(cell)) ?? null;
  }

  watch(cell: CellOf, changed: () => void): () => void {
    const id = idOf(cell);
    const set = this.watchers.get(id) ?? new Set();
    set.add(changed);
    this.watchers.set(id, set);
    return () => {
      set.delete(changed);
      if (set.size === 0 && this.watchers.get(id) === set) this.watchers.delete(id);
    };
  }

  /** The cell stands in the page, until the answer is called. */
  draws(cell: CellOf): () => void {
    const id = idOf(cell);
    this.drawn.set(id, (this.drawn.get(id) ?? 0) + 1);
    return () => {
      const left = (this.drawn.get(id) ?? 1) - 1;
      if (left > 0) this.drawn.set(id, left);
      else this.drawn.delete(id);
      // After the page is drawn: a cell that is only built anew stands there again by then.
      queueMicrotask(() => this.tell(cell));
    };
  }

  /** Opened by the person, from the value that stands there now. */
  open(cell: CellOf, now: EditValue): void {
    // One open card per page: a second one would take the cursor back when its answer comes.
    if (lastOpened !== null && lastOpened !== this) lastOpened.makeWay();
    else if (this.opener !== null && idOf(this.opener) !== idOf(cell)) this.makeWay();
    lastOpened = this;
    this.opener = cell;
    const act = this.at(cell);
    if (act?.busy === true) return this.put(cell, { ...act, open: true });
    // What was typed and refused after the card was closed stands in the field again.
    return this.put(cell, { open: true, opened: now, draft: act?.draft ?? null, busy: false, said: null });
  }

  /** The next press or key begins (`EditsOfList` hears it before everything else). */
  begins(): void {
    this.fresh.clear();
  }

  /** Another card opens. Words this very press or key brought are not read yet: closed with them, they go to the foot. */
  makeWay(): void {
    const cell = this.opener;
    const act = cell === null ? null : this.at(cell);
    if (cell === null || act?.open !== true) return;
    this.put(cell, act.busy || (act.said !== null && this.fresh.has(idOf(cell))) ? { ...act, open: false } : null);
  }

  close(cell: CellOf): void {
    const act = this.at(cell);
    if (act === null || this.fresh.has(idOf(cell))) return;
    this.put(cell, act.busy ? { ...act, open: false } : null);
  }

  /** Something else is typed: the last refusal is about what stood there before. */
  typing(cell: CellOf): void {
    const act = this.at(cell);
    if (act !== null && act.said !== null) this.put(cell, { ...act, said: null });
  }

  /** What was typed cannot be taken; nothing was sent. */
  unreadable(cell: CellOf, typed: string, words: string): void {
    const act = this.at(cell);
    if (act !== null && !act.busy) this.put(cell, { ...act, open: true, draft: typed, said: { kind: 'unreadable', words } });
  }

  /** Stores one value. `now`: what the row says at this moment, and `shown` the same in words. */
  async set(cell: CellOf, edit: ColumnEdit<Row>, row: Row, next: EditValue, typed: string | null, shown: string): Promise<void> {
    const act = this.at(cell);
    if (act === null || act.busy) return;
    const { t } = this.of;
    const before = act.opened;
    if (next === before) return this.put(cell, null);
    // The row was read again while the card stood open, and says something else than the person saw.
    const now = edit.now(row);
    if (now !== before) return this.put(cell, { ...act, open: true, opened: now, draft: null, said: { kind: 'refused', words: t('dataTable.edit.changedMeanwhile', { value: shown }) } });
    this.put(cell, { ...act, draft: typed, busy: true, said: null });
    const refused = await this.send(edit, row, next);
    const rows = await this.again();
    const outcome = this.outcome(cell, refused, rows, next);
    // A card the person closed meanwhile does not open again: it would take the cursor from where they type by now.
    if (outcome !== null) return this.put(cell, { open: this.at(cell)?.open === true, opened: before, draft: typed, busy: false, said: outcome });
    this.put(cell, null);
    if (!this.here) return undefined;
    const unread = 'error' in rows;
    return this.of.say(t(unread ? 'dataTable.edit.storedUnread' : 'dataTable.edit.stored', { column: cell.column, name: cell.name }), () => this.takeBack(cell, next, before));
  }

  private async takeBack(cell: CellOf, from: EditValue, to: EditValue): Promise<boolean | 'gone'> {
    const { t } = this.of;
    const names = { column: cell.column, name: cell.name };
    // Somebody else may have changed it since this window read the row: read first, then decide.
    const rows = await this.again();
    if ('error' in rows) {
      this.of.refuse(refusalText(t, rows));
      return isRightRefusal(rows) ? 'gone' : false;
    }
    const edit = this.of.edits.get(cell.columnKey);
    const row = this.rowOf(cell, rows);
    if (edit === undefined || row === undefined || !editable(edit, row)) {
      this.of.refuse(t('dataTable.edit.closedSince', names));
      return 'gone';
    }
    const stands = edit.now(row);
    if (stands === to) return 'gone';
    if (stands !== from) {
      this.of.refuse(t('dataTable.edit.changedSince', names));
      return 'gone';
    }
    const refused = await this.send(edit, row, to);
    const read = await this.again();
    const outcome = this.outcome(cell, refused, read, to);
    if (outcome !== null) {
      this.of.refuse(outcome.words);
      // Not reached: it can be tried again. A refusal stands, and may not lie in the way of the change before it.
      return refused !== null && (lost(refused) || refused.error === 'store_busy') ? false : 'gone';
    }
    if ('error' in read) this.of.refuse(t('dataTable.edit.backUnread', names));
    return true;
  }

  /** What an answer means, by the rows read after it. Null: stored. */
  private outcome(cell: CellOf, refused: Err | null, rows: readonly Row[] | Err, wanted: EditValue): Act['said'] {
    if (refused === null) return null;
    const { t, edits } = this.of;
    if (lost(refused)) {
      const row = 'error' in rows ? undefined : this.rowOf(cell, rows);
      const edit = edits.get(cell.columnKey);
      if (row === undefined || edit === undefined) return { kind: 'unknown', words: t('dataTable.edit.unknown', { column: cell.column, name: cell.name }) };
      if (edit.now(row) === wanted) return null;
    }
    return { kind: 'refused', words: refusalText(t, refused) };
  }

  private rowOf(cell: CellOf, rows: readonly Row[]): Row | undefined {
    return rows.find((row) => this.of.rowKey(row) === cell.rowId);
  }

  private async send(edit: ColumnEdit<Row>, row: Row, next: EditValue): Promise<Err | null> {
    try {
      return await edit.store(row, next);
    } catch {
      return UNREADABLE_ANSWER;
    }
  }

  private async again(): Promise<readonly Row[] | Err> {
    try {
      return await this.of.again();
    } catch {
      return UNREADABLE_ANSWER;
    }
  }

  private put(cell: CellOf, act: Act | null): void {
    const id = idOf(cell);
    if (act === null) this.acts.delete(id);
    else this.acts.set(id, act);
    if (act !== null && act.said !== null) this.fresh.add(id);
    this.watchers.get(id)?.forEach((changed) => changed());
    this.tell(cell);
  }

  /** The one place that decides where a word stands: in the card while it is open and drawn, else at the foot. */
  private tell(cell: CellOf): void {
    const id = idOf(cell);
    const act = this.acts.get(id);
    const drawn = this.drawn.has(id);
    if (act === undefined || act.busy || (drawn && (act.open || act.said === null))) return;
    // What was typed waits for the card to be opened again, as long as its cell is there.
    if (drawn && act.draft !== null) this.acts.set(id, { ...act, said: null });
    else this.acts.delete(id);
    this.watchers.get(id)?.forEach((changed) => changed());
    if (act.said === null || !this.here) return;
    const names = { column: cell.column, name: cell.name };
    this.of.refuse(act.said.kind === 'unknown' ? act.said.words : this.of.t('dataTable.edit.refused', { ...names, why: act.said.words }));
  }
}
