/**
 * How the cost centre screens store (docs/planning/design/asset-cost-centre-store-paper.md, second version with its five
 * corrections). ONE desk per company holds what the editor of an opened asset and the table «Verteilschlüssel» know
 * and what they asked the book to do. `step` is pure: an event of the person or an answer of the book goes in, the
 * next state and what to send come out. The screens draw the state and hand events in; they decide nothing.
 *
 * The rules, in the paper's numbers: R1 a field shows `draft ?? book`, never a copy. R2 only an act of the person makes
 * a write, one at most. R3 after every write the book is read again before a row opens. R4 an answer names its request.
 * R5 a choice of day is an act and takes its turn. R6 an undo is sent only against the book its store left.
 */
import { sharesOn, startDay, type Share, type SharesAnswer } from './costCenterShares';

export type ViewKind = 'editor' | 'table';

/** What the book says about one asset in one view. The editor holds the whole list; the table the row of its day. */
export type Book = { kind: 'list'; answer: SharesAnswer } | { kind: 'row'; shares: Share[]; row: unknown; own?: string | null };

export interface RowState {
  book: Book | null;
  /** The read of this row failed: it offers «Neu laden». */
  failed: boolean;
  /** What the person typed, as the screen keeps it; null without a draft. */
  draft: unknown;
  /** The draft as shares when it is whole (100 %, every line with a cost centre), else null. */
  content: Share[] | null;
  /** The book refused a store of this draft. */
  refused: string | null;
  /** A write of this draft got no answer and the book does not hold it: «nicht gespeichert». The act to send again. */
  unsaved: Act | null;
}

export interface Amounts {
  day: string;
  shares: Share[];
  amounts: unknown;
}

export interface ViewState {
  kind: ViewKind;
  /** The editor's asset. */
  asset: string | null;
  day: string;
  dayAsked: string | null;
  dayFailed: boolean;
  /** The view's read failed: it offers «Neu laden». */
  failed: boolean;
  rows: Record<string, RowState>;
  /** The editor's month amounts with the day and the shares of their own answer. */
  amounts: Amounts | null;
  amountAsked: number | null;
  /** One read was spent because amounts and book disagreed: after it the row opens without CHF. */
  amountReread: boolean;
  /** The editor opens on the newest set that can still change, else on this first free day; null once it has its day. */
  startFree: string | null;
  /** Closed by the screen while acts of it wait: gone once they ended. */
  closed: boolean;
}

export type ActKind = 'store' | 'undo' | 'day' | 'day+store' | 'read';

export interface Act {
  id: number;
  kind: ActKind;
  view: string;
  asset: string | null;
  day: string;
  content: Share[] | null;
  key: string;
  record: number | null;
}

export interface StoreRecord {
  id: number;
  view: string;
  asset: string;
  day: string;
  before: Share[];
  wrote: Share[];
  undone: boolean;
  /** A later store of this desk for the same asset and day: this one can no longer be taken back. */
  dead: boolean;
}

type Phase = 'pre' | 'write' | 'post';

interface Out {
  act: Act;
  phase: Phase;
  /** The request number the phase waits for (list before an undo, the write). */
  n: number | null;
  /** How the write ended. */
  end: 'ok' | 'refused' | 'lost' | 'none' | null;
  text: string | null;
  before: Share[] | null;
  /** Reads after the write that are still out: request number to view. */
  reads: Record<number, string>;
  /** The list read after an undo. */
  check: number | null;
  /** A read after the write failed, so an unanswered write could not be judged. */
  readFailed: boolean;
}

export interface Desk {
  id: string;
  counter: number;
  views: Record<string, ViewState>;
  out: Out | null;
  queue: Act[];
  records: StoreRecord[];
}

export type Send =
  /** `giveUp`: one line on the asset's own cost centre, as the book just said it: the shares are given up from that day. */
  | { t: 'write'; n: number; act: number; asset: string; day: string; shares: Share[]; key: string; giveUp: boolean }
  | { t: 'read'; n: number; view: string; kind: ViewKind; asset: string | null; day: string }
  | { t: 'list'; n: number; asset: string }
  | { t: 'amount'; n: number; view: string; asset: string; day: string }
  | { t: 'say'; what: 'stored' | 'refused' | 'changed' | 'failed' | 'unsaved'; asset: string; record: number | null; text: string | null }
  | { t: 'done'; act: number; ok: boolean };

export type Event =
  | { e: 'open'; view: string; kind: ViewKind; asset: string | null; day: string; free?: string }
  | { e: 'close'; view: string }
  | { e: 'end' }
  | { e: 'type'; view: string; asset: string; draft: unknown; content: Share[] | null }
  /** `blocked`: the day is in a charged month, so leaving stores nothing. */
  /** The person is no longer in this row (`useRowLeave`). */
  | { e: 'leave'; view: string; asset: string; blocked: boolean }
  /** `carry: false`: no draft goes along to the new day (a month of the «Zeitachse»). */
  | { e: 'day'; view: string; day: string; carry?: boolean }
  | { e: 'retry'; view: string; asset: string }
  | { e: 'reload'; view: string }
  | { e: 'undo'; record: number }
  | { e: 'wrote'; n: number; end: 'ok' | 'refused' | 'lost'; text: string | null }
  | { e: 'read'; n: number; ok: boolean; day: string; books: Record<string, Book> }
  | { e: 'listed'; n: number; ok: boolean; answer: SharesAnswer | null }
  | { e: 'amount'; n: number; ok: boolean; shares: Share[]; amounts: unknown };

export interface Stepped {
  desk: Desk;
  send: Send[];
}

export const newDesk = (id: string): Desk => ({ id, counter: 0, views: {}, out: null, queue: [], records: [] });

/** ONE normal form of shares (C3): no cost centre is '', lines of nothing are left out, ordered by cost centre. */
export function normal(shares: readonly Share[]): string {
  return shares
    .filter((s) => s.bp !== 0)
    .map((s) => `${s.costCenterId ?? ''}=${s.bp}`)
    .sort()
    .join('|');
}

/** The shares the book says for the view's day, or null while it is unknown. */
export function bookShares(view: ViewState, asset: string): Share[] | null {
  const book = view.rows[asset]?.book ?? null;
  if (book === null) return null;
  return book.kind === 'row' ? book.shares : sharesOn(book.answer.sets, view.day, book.answer.own ?? null);
}

/** The asset's one cost centre as this book says it; undefined when it does not say. */
const ownIn = (book: Book | null): string | null | undefined => (book === null ? undefined : book.kind === 'list' ? book.answer.own : book.own);
const alone = (shares: readonly Share[], own: string | null | undefined): boolean => own !== undefined && shares.length === 1 && (shares[0]?.costCenterId ?? null) === own;

const emptyRow = (): RowState => ({ book: null, failed: false, draft: null, content: null, refused: null, unsaved: null });

/** An act of this asset is out or waits, in whatever view. */
export const busyAsset = (desk: Desk, asset: string): boolean => desk.out?.act.asset === asset || desk.queue.some((a) => a.asset === asset);
/** A choice of day (or a first read) of this view is out or waits. */
export const busyView = (desk: Desk, view: string): boolean => {
  const mine = (a: Act): boolean => a.view === view && (a.kind === 'day' || a.kind === 'day+store' || a.kind === 'read');
  return (desk.out !== null && mine(desk.out.act)) || desk.queue.some(mine);
};

/** R1: a row that takes no typing. */
export function shut(desk: Desk, view: string, asset: string): boolean {
  const v = desk.views[view];
  const row = v?.rows[asset];
  if (v === undefined || row === undefined || v.closed) return true;
  return row.book === null || busyAsset(desk, asset) || busyView(desk, view);
}

/** R4: the CHF of a row stand only beside the shares of their own answer, on its day, without a draft. */
export function amountsShown(desk: Desk, view: string, asset: string): unknown {
  const v = desk.views[view];
  const row = v?.rows[asset];
  if (v === undefined || row === undefined || row.book === null || row.draft !== null) return null;
  if (busyView(desk, view) || (desk.out !== null && desk.out.act.asset === asset && desk.out.phase !== 'pre')) return null;
  if (row.book.kind === 'row') return row.book.row;
  const mine = bookShares(v, asset);
  if (v.amounts === null || mine === null || v.amounts.day !== v.day || normal(v.amounts.shares) !== normal(mine)) return null;
  return v.amounts.amounts;
}

/** A record that «Rückgängig» may still take back. */
export const alive = (desk: Desk, record: number): boolean => {
  const r = desk.records.find((x) => x.id === record);
  if (r === undefined || r.undone || r.dead) return false;
  return !(desk.out?.act.record === record) && !desk.queue.some((a) => a.record === record);
};

class Work {
  desk: Desk;
  send: Send[] = [];
  constructor(desk: Desk) {
    // A copy two levels deep is enough: every change below replaces a view or a row, never writes into one.
    this.desk = { ...desk, views: { ...desk.views }, queue: [...desk.queue], records: [...desk.records], out: desk.out === null ? null : { ...desk.out, reads: { ...desk.out.reads } } };
  }
  next(): number {
    this.desk.counter += 1;
    return this.desk.counter;
  }
  view(id: string): ViewState | undefined {
    return this.desk.views[id];
  }
  setView(id: string, patch: Partial<ViewState>): void {
    const v = this.desk.views[id];
    if (v !== undefined) this.desk.views[id] = { ...v, ...patch };
  }
  setRow(view: string, asset: string, patch: Partial<RowState>): void {
    const v = this.desk.views[view];
    if (v === undefined) return;
    this.desk.views[view] = { ...v, rows: { ...v.rows, [asset]: { ...(v.rows[asset] ?? emptyRow()), ...patch } } };
  }
  act(kind: ActKind, view: string, asset: string | null, day: string, content: Share[] | null, record: number | null = null): Act {
    const id = this.next();
    return { id, kind, view, asset, day, content, key: `${this.desk.id}:${id}`, record };
  }
  /**
   * A view nobody shows any more. It stays, closed, while anything still names it: its own act, or a read that another
   * view's act sent for it. So its name is known as taken when a screen opens again, and a late answer finds the
   * closed view, never the new one (check 2 of the rebuild, finding 2).
   */
  shutView(id: string): void {
    const { out, queue } = this.desk;
    const named = queue.some((a) => a.view === id) || (out !== null && (out.act.view === id || Object.values(out.reads).includes(id)));
    if (named) this.setView(id, { closed: true });
    else delete this.desk.views[id];
  }
  dropDrafts(asset: string): void {
    for (const [id, v] of Object.entries(this.desk.views)) if (v.rows[asset] !== undefined) this.setRow(id, asset, { draft: null, content: null, refused: null, unsaved: null });
  }
  /** Every view that shows this asset. */
  showing(asset: string): string[] {
    return Object.entries(this.desk.views)
      .filter(([, v]) => !v.closed && (v.kind === 'editor' ? v.asset === asset : true))
      .map(([id]) => id);
  }
  /**
   * Whether the row of this view can carry the word of a store that did not go through: the view is shown and no
   * choice of day waits that would wipe the word before the person saw it. Else the toast says it.
   */
  marks(id: string): boolean {
    const v = this.view(id);
    return v !== undefined && !v.closed && !this.desk.queue.some((a) => a.view === id && (a.kind === 'day' || a.kind === 'day+store'));
  }
  askAmounts(id: string): void {
    const v = this.view(id);
    if (v === undefined || v.kind !== 'editor' || v.asset === null || v.closed) return;
    const n = this.next();
    this.setView(id, { amountAsked: n, amounts: null });
    this.send.push({ t: 'amount', n, view: id, asset: v.asset, day: v.day });
  }
  /** A draft the book already holds is no draft (H4, S5). */
  tidy(view: string, asset: string): void {
    const v = this.view(view);
    const row = v?.rows[asset];
    if (v === undefined || row === undefined || row.draft === null || row.content === null) return;
    const book = bookShares(v, asset);
    if (book !== null && normal(book) === normal(row.content)) this.setRow(view, asset, { draft: null, content: null, refused: null, unsaved: null });
  }
  /** R3: the book of this asset is unknown everywhere and is read again; the reads are the act's last part. */
  readAfter(asset: string): void {
    const out = this.desk.out;
    if (out === null) return;
    out.phase = 'post';
    for (const id of this.showing(asset)) {
      const v = this.view(id);
      if (v === undefined) continue;
      this.setRow(id, asset, { book: null, failed: false });
      if (v.kind === 'editor') this.setView(id, { amounts: null, amountAsked: null });
      const n = this.next();
      out.reads[n] = id;
      this.send.push({ t: 'read', n, view: id, kind: v.kind, asset: v.kind === 'editor' ? v.asset : null, day: v.day });
    }
    this.settle();
  }
  /** The act that is out ends when nothing of it is out any more. */
  settle(): void {
    const out = this.desk.out;
    if (out === null || out.phase !== 'post' || Object.keys(out.reads).length > 0 || out.check !== null) return;
    const { act } = out;
    if (out.end === 'lost' && act.asset !== null) {
      // Not in the book, or not read: shown as not stored, sent again only by the person, with the same key (S4).
      if (act.kind === 'undo') this.send.push({ t: 'say', what: 'failed', asset: act.asset, record: act.record, text: null });
      else if (this.marks(act.view)) this.setRow(act.view, act.asset, { unsaved: act });
      else this.send.push({ t: 'say', what: 'unsaved', asset: act.asset, record: null, text: null });
    }
    this.finish();
  }
  finish(): void {
    const out = this.desk.out;
    if (out === null) return;
    const { act } = out;
    this.desk.out = null;
    if (act.kind === 'undo') {
      this.send.push({ t: 'done', act: act.id, ok: out.end === 'ok' });
      // The person asked for the earlier state: whatever the undo's end, no draft of that row is left standing
      // unstored and unmarked, in no view that shows the asset (I7; the leave paper, F2).
      if (act.asset !== null) this.dropDrafts(act.asset);
    }
    for (const [id, v] of Object.entries(this.desk.views)) {
      if (v.closed && !this.desk.queue.some((a) => a.view === id)) delete this.desk.views[id];
    }
    this.pump();
  }
  /** The write went through: its record, the draft gone (C4), the word to the person. */
  through(out: Out): void {
    const { act } = out;
    if (act.asset === null) return;
    out.end = 'ok';
    if (act.kind === 'undo') {
      const rec = this.desk.records.find((r) => r.id === act.record);
      if (rec !== undefined) {
        this.desk.records = this.desk.records.map((r) => (r.id === rec.id ? { ...r, undone: true } : r));
        if (this.view(rec.view) !== undefined) this.setRow(rec.view, rec.asset, { draft: null, content: null, refused: null, unsaved: null });
      }
      return;
    }
    const id = this.next();
    this.desk.records = [
      ...this.desk.records.map((r) => (r.asset === act.asset && r.day === act.day ? { ...r, dead: true } : r)),
      { id, view: act.view, asset: act.asset, day: act.day, before: out.before ?? [], wrote: act.content ?? [], undone: false, dead: false },
    ];
    if (this.view(act.view) !== undefined) this.setRow(act.view, act.asset, { draft: null, content: null, refused: null, unsaved: null });
    this.send.push({ t: 'say', what: 'stored', asset: act.asset, record: id, text: null });
  }
  /** The next act takes its turn (R2: one act, its write, the read after it, then the next). */
  pump(): void {
    while (this.desk.out === null) {
      const act = this.desk.queue.shift();
      if (act === undefined) return;
      const out: Out = { act, phase: 'pre', n: null, end: null, text: null, before: null, reads: {}, check: null, readFailed: false };
      this.desk.out = out;
      const v = this.view(act.view);
      if (act.kind === 'read') {
        if (v === undefined) {
          this.finish();
          return;
        }
        out.phase = 'post';
        out.end = 'none';
        for (const asset of Object.keys(v.rows)) this.setRow(act.view, asset, { failed: false });
        this.setView(act.view, { failed: false });
        const n = this.next();
        out.reads[n] = act.view;
        this.send.push({ t: 'read', n, view: act.view, kind: v.kind, asset: v.asset, day: v.day });
        return;
      }
      if (act.kind === 'day' || act.kind === 'day+store') {
        if (v === undefined) {
          this.finish();
          return;
        }
        // R5: every draft of the view is dropped; the one that goes along is in the act.
        const rows: Record<string, RowState> = {};
        // (The draft a «Ab» choice carries stays on its row until its store ended: a refused one keeps it, R2.)
        for (const [asset, row] of Object.entries(v.rows)) rows[asset] = act.kind === 'day+store' && asset === act.asset ? { ...row, refused: null, unsaved: null } : { ...row, draft: null, content: null, refused: null, unsaved: null };
        if (v.kind === 'editor') {
          this.setView(act.view, { rows, day: act.day, dayAsked: this.desk.queue.find((a) => a.view === act.view && (a.kind === 'day' || a.kind === 'day+store'))?.day ?? null, dayFailed: false, amountReread: false, amounts: null, amountAsked: null });
          if (act.kind === 'day+store' && act.asset !== null && act.content !== null) {
            if (this.write(out)) return;
            continue;
          }
          out.end = 'none';
          this.askAmounts(act.view);
          this.finish();
          return;
        }
        this.setView(act.view, { rows });
        out.phase = 'post';
        out.end = 'none';
        const n = this.next();
        out.reads[n] = act.view;
        this.send.push({ t: 'read', n, view: act.view, kind: 'table', asset: null, day: act.day });
        return;
      }
      if (act.kind === 'undo') {
        const rec = this.desk.records.find((r) => r.id === act.record);
        if (rec === undefined || rec.undone || rec.dead) {
          out.end = 'none';
          this.finish();
          return;
        }
        const n = this.next();
        out.n = n;
        this.send.push({ t: 'list', n, asset: rec.asset });
        return;
      }
      // store
      if (this.write(out)) return;
    }
  }
  /**
   * A store at its turn: first the book of its view is read (the paper's A3: `before` is what the book said just
   * before the send, and the store is judged against that, not against an older answer). False when it ended at once.
   */
  write(out: Out): boolean {
    const { act } = out;
    const v = this.view(act.view);
    if (act.asset === null || act.content === null || v === undefined) {
      out.end = 'none';
      this.finish();
      return false;
    }
    out.phase = 'pre';
    const n = this.next();
    out.n = n;
    this.setRow(act.view, act.asset, { refused: null, unsaved: null });
    this.send.push({ t: 'read', n, view: act.view, kind: v.kind, asset: v.kind === 'editor' ? v.asset : null, day: v.day });
    return true;
  }
  /** The read before a store came: judged (S5), then sent. */
  judged(out: Out, ok: boolean): void {
    const { act } = out;
    const v = this.view(act.view);
    if (act.asset === null || act.content === null || v === undefined) {
      out.end = 'none';
      return this.finish();
    }
    const book = ok ? bookShares(v, act.asset) : null;
    if (book === null) {
      // The book could not be read: nothing is written blind. The row says so and the person sends it again.
      out.end = 'none';
      if (this.marks(act.view)) this.setRow(act.view, act.asset, { unsaved: act });
      else this.send.push({ t: 'say', what: 'unsaved', asset: act.asset, record: null, text: null });
      if (v.kind === 'editor') this.askAmounts(act.view);
      return this.finish();
    }
    if (normal(book) === normal(act.content)) {
      out.end = 'none';
      this.setRow(act.view, act.asset, { draft: null, content: null, refused: null, unsaved: null });
      if (v.kind === 'editor') this.askAmounts(act.view);
      return this.finish();
    }
    out.before = book;
    out.phase = 'write';
    const n = this.next();
    out.n = n;
    this.send.push({ t: 'write', n, act: act.id, asset: act.asset, day: act.day, shares: act.content, key: act.key, giveUp: alone(act.content, ownIn(v.rows[act.asset]?.book ?? null)) });
  }
  /** An answer of a read, taken into its view. `dayAct`: the read of a chosen day of the table. */
  takeRead(id: string, event: Extract<Event, { e: 'read' }>, dayAct: Act | null): void {
    const v = this.view(id);
    if (v === undefined) return;
    const waiting = this.desk.queue.find((a) => a.view === id && (a.kind === 'day' || a.kind === 'day+store'))?.day ?? null;
    if (!event.ok) {
      if (dayAct !== null) this.setView(id, { dayAsked: waiting, dayFailed: true });
      else {
        for (const [asset, row] of Object.entries(v.rows)) if (row.book === null) this.setRow(id, asset, { failed: true });
        this.setView(id, { failed: true });
      }
      return;
    }
    if (dayAct !== null) this.setView(id, { day: dayAct.day, dayAsked: waiting, dayFailed: false });
    const fresh = this.view(id)!;
    const rows: Record<string, RowState> = {};
    const names = fresh.kind === 'editor' ? Object.keys(fresh.rows) : Object.keys(event.books);
    for (const asset of names) {
      const book = event.books[asset] ?? null;
      rows[asset] = { ...(fresh.rows[asset] ?? emptyRow()), book, failed: book === null };
    }
    const first = fresh.kind === 'editor' && fresh.startFree !== null && fresh.asset !== null ? rows[fresh.asset]?.book : undefined;
    // The editor's first answer says the day it opens on.
    this.setView(id, { rows, failed: false, startFree: null, ...(first?.kind === 'list' ? { day: startDay(first.answer.sets, fresh.startFree ?? fresh.day) } : {}) });
    for (const asset of names) this.tidy(id, asset);
  }
}

/** Whether this row holds a whole draft that leaving it would store now. */
export const leavable = (desk: Desk, view: string, asset: string): boolean => {
  const row = desk.views[view]?.rows[asset];
  return row !== undefined && row.refused === null && row.unsaved === null && !shut(desk, view, asset) && storable(desk, view, asset) !== null;
};

/** Whether leaving this row is a store act (R2). */
function storable(desk: Desk, view: string, asset: string): Share[] | null {
  const v = desk.views[view];
  const row = v?.rows[asset];
  if (v === undefined || row === undefined || row.content === null) return null;
  const book = bookShares(v, asset);
  if (book === null || normal(book) === normal(row.content)) return null;
  return row.content;
}

export function step(desk: Desk, event: Event): Stepped {
  const w = new Work(desk);
  const d = (): Desk => w.desk;
  switch (event.e) {
    case 'open': {
      const old = w.view(event.view);
      if (old !== undefined) {
        if (!old.closed) break;
        // A screen that opens again is a NEW view (check 1 of the rebuild, finding 2): what still waits for the closed
        // one keeps its own book and day under a name of its own, and no answer meant for it reaches the new one.
        const gone = `${event.view}#${w.next()}`;
        const moved = (a: Act): Act => (a.view === event.view ? { ...a, view: gone } : a);
        d().views[gone] = { ...old, rows: Object.fromEntries(Object.entries(old.rows).map(([k, r]) => [k, r.unsaved === null ? r : { ...r, unsaved: moved(r.unsaved) }])) };
        delete d().views[event.view];
        d().queue = d().queue.map(moved);
        d().records = d().records.map((r) => (r.view === event.view ? { ...r, view: gone } : r));
        const out = d().out;
        if (out !== null) {
          out.act = moved(out.act);
          for (const n of Object.keys(out.reads)) if (out.reads[Number(n)] === event.view) out.reads[Number(n)] = gone;
        }
      }
      d().views[event.view] = {
        kind: event.kind,
        asset: event.asset,
        day: event.day,
        dayAsked: null,
        dayFailed: false,
        failed: false,
        rows: event.asset === null ? {} : { [event.asset]: emptyRow() },
        amounts: null,
        amountAsked: null,
        amountReread: false,
        startFree: event.free ?? null,
        closed: false,
      };
      d().queue.push(w.act('read', event.view, null, event.day, null));
      w.pump();
      break;
    }
    case 'close': {
      const v = w.view(event.view);
      if (v === undefined) break;
      // Reads and plain day choices of a view nobody shows are not sent; its stores and undos are (S3).
      d().queue = d().queue.filter((a) => a.view !== event.view || a.kind === 'store' || a.kind === 'undo' || a.kind === 'day+store');
      w.shutView(event.view);
      break;
    }
    case 'end': {
      // C2: the company is left. What waited is dropped; what is out ends by its own answers.
      // An undo that waited is answered, else «Rückgängig» would wait for it for good.
      for (const a of d().queue) if (a.kind === 'undo') w.send.push({ t: 'done', act: a.id, ok: false });
      d().queue = [];
      for (const id of Object.keys(d().views)) w.shutView(id);
      break;
    }
    case 'type': {
      if (shut(d(), event.view, event.asset)) break;
      w.setRow(event.view, event.asset, { draft: event.draft, content: event.draft === null ? null : event.content, refused: null, unsaved: null });
      w.tidy(event.view, event.asset);
      break;
    }
    case 'leave': {
      if (event.blocked || shut(d(), event.view, event.asset)) break;
      const left = w.view(event.view)?.rows[event.asset];
      // A refused or unanswered draft is sent again only by «Erneut versuchen» or after a new edit.
      if (left === undefined || left.refused !== null || left.unsaved !== null) break;
      const content = storable(d(), event.view, event.asset);
      const v = w.view(event.view);
      if (content === null || v === undefined) break;
      d().queue.push(w.act('store', event.view, event.asset, v.day, content));
      w.pump();
      break;
    }
    case 'retry': {
      const v = w.view(event.view);
      const row = v?.rows[event.asset];
      if (v === undefined || row === undefined || v.closed || busyAsset(d(), event.asset) || busyView(d(), event.view)) break;
      if (row.unsaved !== null) {
        // The same act again, with its key (S4).
        d().queue.push(row.unsaved);
        w.setRow(event.view, event.asset, { unsaved: null });
        w.pump();
        break;
      }
      if (row.refused === null) break;
      const content = storable(d(), event.view, event.asset);
      if (content === null) break;
      d().queue.push(w.act('store', event.view, event.asset, v.day, content));
      w.pump();
      break;
    }
    case 'day': {
      const v = w.view(event.view);
      if (v === undefined || v.closed) break;
      const asset = v.kind === 'editor' ? v.asset : null;
      const row = asset === null ? undefined : v.rows[asset];
      // R5: a second choice replaces the waiting one, and takes over the draft that one carried.
      // A choice that carries nothing (a month) leaves a waiting `day+store` where it is: it goes first, on its own day.
      const newest = d().queue.filter((a) => a.view === event.view && (a.kind === 'day' || a.kind === 'day+store')).pop();
      const carry = event.carry !== false;
      const waiting = carry && newest?.kind === 'day+store' ? newest : undefined;
      if (newest !== undefined && (waiting !== undefined || newest.kind === 'day')) d().queue = d().queue.filter((a) => a !== newest);
      // C1: in the editor a day chosen with a whole draft carries it along.
      const content = waiting?.content ?? (carry && asset !== null && row !== undefined && row.draft !== null && !busyAsset(d(), asset) ? row.content : null);
      if (event.day === v.day && content === null && !busyView(d(), event.view)) {
        w.setView(event.view, { dayAsked: null });
        break;
      }
      w.setView(event.view, { dayAsked: event.day, dayFailed: false });
      d().queue.push(content !== null ? w.act('day+store', event.view, asset, event.day, content) : w.act('day', event.view, null, event.day, null));
      w.pump();
      break;
    }
    case 'reload': {
      const v = w.view(event.view);
      if (v === undefined || v.closed || busyView(d(), event.view)) break;
      d().queue.push(w.act('read', event.view, null, v.day, null));
      w.pump();
      break;
    }
    case 'undo': {
      if (!alive(d(), event.record)) break;
      const rec = d().records.find((r) => r.id === event.record);
      if (rec === undefined) break;
      d().queue.push(w.act('undo', rec.view, rec.asset, rec.day, rec.before, rec.id));
      w.pump();
      break;
    }
    case 'listed': {
      const out = d().out;
      if (out === null) break;
      if (out.check === event.n) {
        out.check = null;
        const undone = d().records.find((r) => r.id === out.act.record);
        // An undo without an answer is judged by the list read after it (C5); so is a store whose screen is closed.
        if (out.end === 'lost' && out.act.kind !== 'undo') {
          if (event.ok && event.answer !== null && out.act.content !== null && normal(sharesOn(event.answer.sets, out.act.day, event.answer.own ?? null)) === normal(out.act.content)) w.through(out);
        } else if (out.end === 'lost' && undone !== undefined && event.ok && event.answer !== null && normal(sharesOn(event.answer.sets, undone.day, event.answer.own ?? null)) === normal(undone.before)) w.through(out);
        w.settle();
        break;
      }
      if (out.phase !== 'pre' || out.n !== event.n || out.act.kind !== 'undo') break;
      const rec = d().records.find((r) => r.id === out.act.record);
      if (rec === undefined) {
        w.finish();
        break;
      }
      if (!event.ok || event.answer === null) {
        out.end = 'none';
        w.send.push({ t: 'say', what: 'failed', asset: rec.asset, record: rec.id, text: null });
        w.finish();
        break;
      }
      const now = sharesOn(event.answer.sets, rec.day, event.answer.own ?? null);
      if (normal(now) !== normal(rec.wrote)) {
        // R6: the book is no longer what this store left. Nothing is sent.
        out.end = 'none';
        d().records = d().records.map((r) => (r.id === rec.id ? { ...r, dead: true } : r));
        w.send.push({ t: 'say', what: 'changed', asset: rec.asset, record: rec.id, text: null });
        // The screens still show what the store left: they read the book again (check 2, finding 5).
        w.dropDrafts(rec.asset);
        w.readAfter(rec.asset);
        break;
      }
      out.phase = 'write';
      const n = w.next();
      out.n = n;
      w.send.push({ t: 'write', n, act: out.act.id, asset: rec.asset, day: rec.day, shares: rec.before, key: out.act.key, giveUp: alone(rec.before, event.answer.own) });
      break;
    }
    case 'wrote': {
      const out = d().out;
      if (out === null || out.phase !== 'write' || out.n !== event.n || out.act.asset === null) break;
      const { act } = out;
      out.n = null;
      out.end = event.end;
      out.text = event.text;
      if (event.end === 'ok') w.through(out);
      else if (event.end === 'refused') {
        if (act.kind === 'undo' || !w.marks(act.view)) w.send.push({ t: 'say', what: 'refused', asset: act.asset!, record: act.record, text: event.text });
        else w.setRow(act.view, act.asset!, { refused: event.text ?? '' });
      }
      if (act.kind === 'undo' || (event.end === 'lost' && w.view(act.view)?.closed !== false)) {
        // C5: the list is read after the undo as before it. A store without an answer whose screen is closed is judged
        // by the same list: no view is read for it (check 2, finding 4).
        const n = w.next();
        out.check = n;
        w.send.push({ t: 'list', n, asset: act.asset! });
      }
      w.readAfter(act.asset!);
      break;
    }
    case 'read': {
      const out = d().out;
      if (out === null) break;
      const { act } = out;
      if (out.phase === 'pre' && out.n === event.n && act.kind !== 'undo') {
        // The read before a store.
        out.n = null;
        // A failed read before a store changes nothing on screen but the row's own word.
        if (event.ok) w.takeRead(act.view, event, null);
        w.judged(out, event.ok);
        break;
      }
      if (out.reads[event.n] === undefined) break;
      const id = out.reads[event.n]!;
      delete out.reads[event.n];
      const v = w.view(id);
      if (v !== undefined) {
        const dayAct = (act.kind === 'day' || act.kind === 'day+store') && act.view === id && v.kind === 'table' ? act : null;
        w.takeRead(id, event, dayAct);
        if (!event.ok && dayAct === null) out.readFailed = true;
        if (event.ok) {
          // A write without an answer is judged by this read (S4).
          if (out.end === 'lost' && act.view === id && act.asset !== null && act.kind !== 'undo') {
            const book = bookShares(w.view(id)!, act.asset);
            if (book !== null && act.content !== null && normal(book) === normal(act.content)) w.through(out);
          }
          if (v.kind === 'editor') w.askAmounts(id);
        }
      }
      w.settle();
      break;
    }
    case 'amount': {
      const entry = Object.entries(d().views).find(([, v]) => v.amountAsked === event.n);
      if (entry === undefined) break;
      const [id, v] = entry;
      w.setView(id, { amountAsked: null });
      if (!event.ok || v.asset === null) break;
      const mine = bookShares(v, v.asset);
      if (mine === null) break;
      if (normal(mine) === normal(event.shares)) {
        w.setView(id, { amounts: { day: v.day, shares: event.shares, amounts: event.amounts }, amountReread: false });
        break;
      }
      // R4, C3: somebody else changed the book. One read; after it the row opens without CHF.
      if (v.amountReread || busyView(d(), id)) break;
      w.setView(id, { amountReread: true });
      d().queue.push(w.act('read', id, null, v.day, null));
      w.pump();
      break;
    }
  }
  return { desk: w.desk, send: w.send };
}
