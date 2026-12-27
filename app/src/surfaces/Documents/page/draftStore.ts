/**
 * One open draft (D315): every entry is stored the moment its field is left, or after a short rest while typing. The
 * store holds two things and never mixes them: the engine's last answer (`view`: every amount on the page comes from
 * it) and the ENTRIES of the person, by their place (`line:<id>:price`, `set:dueDate`). An answer replaces the first
 * and never the second, so the field in use keeps its text and its cursor.
 *
 * AN ENTRY KNOWS ITSELF. Typed or chosen, it carries its name in words, what was typed and why it is not stored, and it
 * is open from the first key until the engine's answer confirms that very text. It needs no field for that: a line that
 * is removed, a card that is closed, a kind that has no such field take the field away, never the entry. `open()` is the
 * one place that says what is open, and whoever asks (the list, issuing, leaving, the other editor) asks there. It ends
 * in two ways: the engine has it, or the person lets it go (`forget`).
 *
 * ONE WAY TO THE ENGINE. A new document is made bare, with its kind alone, when its first entry goes out; that entry
 * then goes the way of every other. So a refusal has one place, too: `refuse`.
 *
 * ONE DOOR BACK. Every answer that carries the document comes in through `adopt`; an older version never replaces a
 * newer one, however late it arrives.
 *
 * ONE ACT AT A TIME. What a person does waits in a queue; each act has its own key. An answer that never came is asked
 * again with the same key and the same ops until the engine says something: the act then happened once, whatever the
 * network did.
 *
 * THE LAST WORD COUNTS. What a person says at a place last is what ends up stored, whatever is under way: an entry is
 * compared with what the engine holds only while nothing that touches its place waits for an answer (`underway`). An act
 * that depends on where things stand (a step with the arrow keys, an undo) is worked out when its turn comes.
 *
 * A ROW ON ITS WAY. What a person adds stands on screen at once under a name of this page (`coming`), and can be written
 * into. With the answer the row gets its id and everything said about it goes along; no field is drawn anew for that.
 *
 * TWO WRITERS. A line is named by its id. An answer carries the whole draft, so another person's or an agent's change
 * is on screen with it; between two acts `check()` reads the draft again (the page calls it on a timer and on focus).
 */
import { isErr, type Err, type OkFields, type RestResponse } from '../../../lib/client';
import { idemKey } from '../model';
import { NEW_LINE, NEW_PART, toldOf, viewOf, type Coming, type DraftView, type EditOp, type PageLine, type PagePart, type Told } from './draftTypes';

export interface Caller {
  call: (action: string, input?: Record<string, unknown>) => Promise<RestResponse>;
}

/** A text turned into acts; `null`: not a value yet (a half typed number), nothing is sent. */
export type ToOps = (text: string) => EditOp[] | null;
/** An entry's name in words; one of a line says at which position it stands, wherever that is by then. */
export type Name = string | ((n: number) => string);

/**
 * When an entry is stored: after a `rest` in the typing; when its field is `left` (a date: half of one can be another
 * date); when it is left, as `words` that become a line of their own; at once, as a `choice`; or with the `press` it
 * was typed for (the popup of Ausstellen), by another verb than the draft's own.
 */
export type When = 'rest' | 'left' | 'words' | 'choice' | 'press';

interface Entry {
  name: Name;
  /** The position its line had last. */
  n: number;
  text: string;
  when: When;
  toOps: ToOps | null;
  /** What was chosen, as its control shows it. */
  value?: unknown;
  /** When it was typed, among everything typed here. */
  at: number;
  /** Counts the keys; an answer settles an entry only when nothing was typed since. */
  rev: number;
  /** The last text given to the engine, and the last one it confirmed. */
  sentRev: number;
  storedRev: number;
  /** What the engine said to the text as it stands. */
  error: Err | null;
  focused: boolean;
  /** Left once with a text that is no value: it says so until the text changes. */
  left: boolean;
  /** What the choice sends. */
  ops: EditOp[] | null;
  /** The word said here before this one, while its answer is out: Escape goes back to that, not to what the engine holds. */
  before: { rev: number; ops: EditOp[]; text: string; value: unknown; when: When } | null;
}

/**
 * Why an entry is not stored as it stands: nothing in it, not a value, the engine's own refusal, its press waits, or that
 * press has no place for it any more (the address of a customer who is not on the document now): nothing stores it then.
 */
export type Why = 'missing' | 'unread' | 'refused' | 'press' | 'gone';

export interface EntryState {
  key: string;
  name: string;
  text: string;
  when: When;
  /** Null: stored, on its way, or still being typed. */
  why: Why | null;
  error: Err | null;
  value?: unknown;
}

export interface DraftSnapshot {
  view: DraftView | null;
  /** Rows the person added and the engine has not answered yet, in their order. */
  coming: readonly Coming[];
  loading: boolean;
  /** The draft could not be read at all. */
  loadError: Err | null;
  /** The person's entries by their place, the one being typed included. */
  entries: Readonly<Record<string, EntryState>>;
  /** Refused acts that hold nothing a person typed (a move, a removal, an undo): said once, until read. */
  refused: Readonly<Record<string, Err>>;
  /** Something is on its way or waiting. */
  busy: boolean;
  /** An answer did not come; the act is asked again by itself. */
  offline: boolean;
  /** An act waits for its answer longer than anybody expects. */
  slow: boolean;
  /** The engine refuses this person any change. */
  denied: boolean;
  /** Rows another writer changed, with a counter that moves on every such change (the page lights them up). */
  others: { rows: readonly string[]; at: number };
}

export type Outcome = { ok: true; view: DraftView; told: Told } | { ok: false; error: Err };

interface Job {
  kind: 'edit' | 'undo' | 'restore' | 'verb';
  action: string;
  input: Record<string, unknown>;
  /** A function: worked out on the draft as it stands when its turn comes. */
  ops: EditOp[] | LateOps;
  key: string;
  /** The entries it stores; a refusal is theirs. */
  fields: { key: string; rev: number }[];
  /** Where the refusal of an act without an entry is said. */
  at: string;
  /** The field its words came from: refused, they stand there again if it is still empty. */
  back?: string;
  resolve: (o: Outcome) => void;
}
export type LateOps = (view: DraftView) => EditOp[];

export const TYPING_REST_MS = 700;
/** An act without an answer for this long is said to take long. */
export const SLOW_MS = 3000;
/** Pauses before a lost call is made again. */
export const AGAIN_MS = [400, 1200, 3000, 6000, 12000] as const;
export const pauseBefore = (again: number): number => AGAIN_MS[Math.min(again, AGAIN_MS.length - 1)] as number;
const rowsOf = (v: DraftView): Map<string, string> => {
  const out = new Map<string, string>();
  for (const l of v.lines) out.set(l.id, JSON.stringify({ ...l, position: 0 }));
  for (const p of v.parts) out.set(p.id, JSON.stringify(p));
  return out;
};

/** The line or the part a field belongs to: `line:<id>:price`, `part:<id>`. */
export const rowOf = (key: string): string | null => /^(?:line|part):([^:]+)/.exec(key)?.[1] ?? null;
const NOTHING: Entry = { name: '', n: 0, text: '', when: 'rest', toOps: null, at: 0, rev: 0, sentRev: 0, storedRev: 0, error: null, focused: false, left: false, ops: null, before: null };
const blank = (text: string) => text.trim() === '';
/** The place of an act that names none: what it does and to which row. */
const placeOf = (ops: readonly EditOp[] | LateOps): string => {
  const op = typeof ops === 'function' ? undefined : ops[0];
  return op === undefined ? 'edit' : `${op.op}:${String(op.lineId ?? op.partId ?? '')}`;
};
/** What a customer, a day or a currency at the top changes on the lines, too. */
const ASKS_PRICES: ReadonlySet<string> = new Set(['contactId', 'currency', 'supplyDate']);
const NO_STEP = { ok: false, error: 'no_step' } as unknown as Err;
/** «Fällig» and «Gültig bis» say the same of two kinds. */
const DUE = { key: 'set:dueDate', field: 'dueDate' } as const;
const VALID = { key: 'set:validUntil', field: 'validUntil' } as const;

export class DraftStore {
  private snap: DraftSnapshot;
  private listeners = new Set<() => void>();
  private entries = new Map<string, Entry>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private queue: Job[] = [];
  private running = false;
  private closed = false;
  private givenUp = false;
  private wake: (() => void) | null = null;
  /** The steps this page took, for ⌘Z; the engine refuses a step that is no longer the one on top. */
  private undoStack: string[] = [];
  private redoStack: string[] = [];
  documentId: string | null;
  /** Told when a new document got its id, so the page can take its address. */
  onCreated: ((id: string) => void) | null = null;
  /** Told what every answered act did beside the document (a price that moved, hours given back). */
  onTold: ((told: Told, act: { kind: Job['kind']; ops: readonly EditOp[] }) => void) | null = null;
  /** Told when the document is no draft any more (someone issued it). */
  onLeft: (() => void) | null = null;

  constructor(
    private readonly client: Caller,
    private readonly workspaceId: string,
    documentId: string | null,
    /** What a new document is before its first entry. */
    private kind = 'invoice',
  ) {
    this.documentId = documentId;
    this.snap = { view: null, coming: [], loading: documentId !== null, loadError: null, refused: {}, busy: false, offline: false, slow: false, denied: false, others: { rows: [], at: 0 }, entries: {} };
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  get = (): DraftSnapshot => this.snap;

  private set(patch: Partial<DraftSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const fn of [...this.listeners]) fn();
  }

  // --- reading ------------------------------------------------------------------------------------

  async load(): Promise<void> {
    if (this.documentId === null) return;
    const { body } = await this.client.call('get_document', { workspaceId: this.workspaceId, documentId: this.documentId });
    if (this.closed) return;
    if (isErr(body)) this.set({ loading: false, loadError: body });
    else this.adopt(body);
  }

  /** Read again between two acts; what someone else did since is shown. */
  async check(): Promise<void> {
    if (this.documentId === null || this.running || this.closed || this.snap.view === null) return;
    const { body } = await this.client.call('get_document', { workspaceId: this.workspaceId, documentId: this.documentId });
    if (this.closed || this.running || isErr(body)) return;
    const [was, now] = [this.snap.view.document, viewOf(body).document];
    if (now.status !== was.status || (now.draftVersion ?? null) !== (was.draftVersion ?? null)) this.adopt(body);
  }

  /** Take a draft another verb answered or changed (a take of item changes, a pull). */
  async reload(): Promise<void> {
    if (this.documentId === null) return;
    const { body } = await this.client.call('get_document', { workspaceId: this.workspaceId, documentId: this.documentId });
    if (!this.closed && !isErr(body)) this.adopt(body);
  }

  /**
   * The one door for a document the engine answered, wherever it was asked. `steps`: how many versions the act that was
   * answered moved it by; more than that means someone else wrote in between, and their rows are lit up. What is older
   * than the state on screen is let go; an issued document is newer than every draft.
   */
  private adopt(body: Record<string, unknown>, steps = 0, own: ReadonlySet<string> = new Set()): DraftView {
    const was = this.snap.view;
    // Only a read says where the document comes from; the answer to an act leaves it out, and it does not change with one.
    const view: DraftView = { ...(was === null ? {} : { originOrder: was.originOrder, replaces: was.replaces }), ...viewOf(body) };
    const draft = view.document.status === 'draft';
    const [before, now] = [was?.document.draftVersion ?? null, view.document.draftVersion ?? null];
    if (was !== null) {
      const wasDraft = was.document.status === 'draft';
      const older = wasDraft === draft ? before !== null && now !== null && now < before : draft;
      if (older) {
        this.set({ loading: false });
        return was;
      }
    }
    const others = before !== null && now !== null && now > before + steps;
    let marks = this.snap.others;
    if (others && was !== null) {
      const before = rowsOf(was);
      const rows = [...rowsOf(view)].filter(([id, sig]) => before.get(id) !== sig && !own.has(id)).map(([id]) => id);
      marks = { rows, at: marks.at + 1 };
      // Someone else's step is on top now: ours are no longer the ones to take back.
      this.undoStack = [];
      this.redoStack = [];
    }
    this.snap = { ...this.snap, view };
    for (const [key, f] of [...this.entries]) {
      const row = rowOf(key);
      f.n = this.positionOf(row) ?? f.n;
      if (row !== null && !this.isOpenEntry(f) && !this.hasRow(row)) this.entries.delete(key);
    }
    this.set({ loading: false, loadError: null, others: marks, entries: this.states() });
    this.tellLeft();
    return view;
  }

  // --- refused acts -------------------------------------------------------------------------------

  private hasRow(id: string): boolean {
    const v = this.snap.view;
    if (this.snap.coming.some((c) => c.id === id)) return true;
    return v !== null && (v.lines.some((l) => l.id === id) || v.parts.some((p) => p.id === id));
  }
  private positionOf(row: string | null): number | undefined {
    const lines = this.snap.view?.lines ?? [];
    const at = this.snap.coming.filter((c) => c.line !== undefined).findIndex((c) => c.id === row);
    return at >= 0 ? lines.length + at + 1 : lines.find((l) => l.id === row)?.position;
  }
  /** The person read it, or acts at that place again. */
  dismiss(key: string): void {
    if (this.snap.refused[key] === undefined) return;
    const { [key]: _, ...rest } = this.snap.refused;
    this.set({ refused: rest });
    this.tellLeft();
  }
  /** The document is no draft any more: the page goes on to it as soon as nothing of the person is left here. */
  tellLeft(): void {
    const status = this.snap.view?.document.status;
    const unread = this.open().length > 0 || Object.values(this.snap.refused).some((e) => e.error === 'document_immutable');
    if (status !== undefined && status !== 'draft' && !unread) this.onLeft?.();
  }

  // --- the entries --------------------------------------------------------------------------------

  /** THE question whether an entry is stored: it is not until the engine confirmed it as it stands. */
  private isOpenEntry(f: Entry): boolean {
    return f.rev !== f.storedRev;
  }
  /** What keeps every entry at this place out, whatever it says: its row is gone, or the document is issued. */
  private lost(key: string): Err | null {
    const row = rowOf(key);
    const status = this.snap.view?.document.status ?? 'draft';
    const code = status !== 'draft' ? 'document_immutable' : row !== null && this.snap.view !== null && !this.hasRow(row) ? 'row_not_found' : null;
    return code === null ? null : ({ ok: false, error: code } as Err);
  }
  private stateOf(key: string, f: Entry): EntryState {
    const error = f.error ?? this.lost(key);
    const why: Why | null = !this.isOpenEntry(f)
      ? null
      : f.when === 'press'
        ? this.pressing === null || this.pressing.has(key)
          ? 'press'
          : 'gone'
        : error !== null
          ? 'refused'
          : !f.left || f.toOps === null || f.toOps(f.text) !== null
            ? null
            : blank(f.text)
              ? 'missing'
              : 'unread';
    return { key, name: typeof f.name === 'string' ? f.name : f.name(f.n), text: f.text, when: f.when, why, error: why === 'refused' ? error : null, value: f.value };
  }
  private states(): Record<string, EntryState> {
    return Object.fromEntries([...this.entries].map(([key, f]) => [key, this.stateOf(key, f)]));
  }
  private show(): void {
    this.set({ entries: this.states() });
  }

  /** Every entry that is not stored, in the order they were made. */
  open(): EntryState[] {
    return [...this.entries].filter(([, f]) => this.isOpenEntry(f)).map(([key, f]) => this.stateOf(key, f));
  }
  /** What nothing is issued over; what the press of Ausstellen itself stores is not. */
  private holding(): boolean {
    return this.open().some((e) => e.why !== 'press');
  }
  private pressing: ReadonlySet<string> | null = null;
  /** The entries the press of Ausstellen would store now. */
  setPressing(keys: ReadonlySet<string>): void {
    this.pressing = keys;
    if (this.entries.size > 0) this.show();
  }
  /** Something would be lost if the page were gone now: an entry that is not stored, or an act without its answer. */
  hasOpen(): boolean {
    return this.queue.length > 0 || this.asked.size > 0 || this.open().length > 0;
  }
  private asked = new Set<Promise<unknown>>();
  /** Work that ends in an act here but asks another verb first (a new customer): leaving and issuing wait for it, too. */
  async during<T>(work: Promise<T>): Promise<T> {
    this.asked.add(work);
    const said = this.watch();
    try {
      return await work;
    } finally {
      said();
      this.asked.delete(work);
    }
  }
  /** This field holds a text that is not stored: there ⌘Z is the browser's own. */
  isOpen(key: string): boolean {
    const f = this.entries.get(key);
    return f !== undefined && this.isOpenEntry(f);
  }

  /** The field has the cursor: its text is the person's until they leave it. */
  enter(key: string, text: string): void {
    const f = this.entries.get(key);
    if (f !== undefined && f.when !== 'choice') f.focused = true;
    else if (f === undefined) this.entries.set(key, { ...NOTHING, text, focused: true });
    this.show();
  }

  /** Something whose answer is out may change this place: what the engine holds there now is not the last word. */
  private underway(key: string): boolean {
    const row = rowOf(key);
    return this.queue.some(
      ({ kind, fields, ops }) =>
        kind !== 'edit' ||
        fields.some((x) => x.key === key) ||
        (typeof ops !== 'function' &&
          ops.some((op) => (op.op === 'set' ? row === null || Object.keys((op.fields as object | undefined) ?? {}).some((f) => ASKS_PRICES.has(f)) : row !== null && [op.lineId, op.partId, op.ref].some((id) => typeof id === 'string' && this.idOf(id) === this.idOf(row))))),
    );
  }
  private clock = 0;
  private last = new Map<string, number>();
  /** A choice that needs another answer first (a new customer) takes its turn now: `false` once something newer was said. */
  turn(key: string): () => boolean {
    const mine = ++this.clock;
    this.last.set(key, mine);
    return () => this.last.get(key) === mine;
  }

  /** `stored`: what the engine holds there. Typed back to it, there is no entry any more. */
  type(key: string, text: string, toOps: ToOps | null, when: When = 'rest', { name = key, stored }: { name?: Name; stored?: string } = {}): void {
    const was = this.entries.get(key) ?? { ...NOTHING, focused: true };
    this.turn(key);
    const said = this.isOpenEntry(was) && was.sentRev === was.rev && was.error === null && (was.left || was.when === 'choice') ? (was.ops ?? was.toOps?.(was.text) ?? null) : null;
    const before = said === null ? was.before : { rev: was.rev, ops: said, text: was.text, value: was.value, when: was.when };
    const f: Entry = { ...was, name, n: this.positionOf(rowOf(key)) ?? was.n, text, value: undefined, at: this.clock, rev: was.rev + 1, error: null, left: false, toOps, when, focused: was.focused || was.when === 'choice', ops: null, before };
    const held = when === 'words' ? '' : stored;
    // While something is out the engine may hold another one by then: the same text is said to it once more, if it is one.
    const says = when !== 'words' && toOps !== null && toOps(text) !== null;
    if (held !== undefined && (text === held || (blank(text) && blank(held))) && !(says && this.underway(key))) f.sentRev = f.storedRev = f.rev;
    this.stopTimer(key);
    if (this.isOpenEntry(f) || f.focused) this.entries.set(key, f);
    else this.entries.delete(key);
    if (when === 'rest' && this.isOpenEntry(f)) this.timers.set(key, setTimeout(() => this.flushField(key), TYPING_REST_MS));
    this.show();
  }

  /** The cursor left: what was typed is stored now, or says why it cannot be. */
  leave(key: string): void {
    const f = this.entries.get(key);
    if (f === undefined) return;
    f.focused = false;
    f.left = true;
    if (this.isOpenEntry(f)) this.flushField(key);
    else this.entries.delete(key);
    this.show();
  }

  /**
   * Escape over a typed text: the word said before it counts again. That is a choice still on its way (`read`: the value
   * of one that was typed), else `ops`, what the engine holds.
   */
  takeBack(key: string, ops: EditOp[], name: Name, text: string, value: unknown, read: (text: string) => unknown = () => undefined): void {
    const f = this.entries.get(key);
    const was = f?.before ?? null;
    if (f === undefined || was === null || f.storedRev >= was.rev) void this.choose(key, ops, name, text, { value, same: true });
    else void this.choose(key, was.ops, name, was.text, { value: was.when === 'choice' ? was.value : read(was.text) });
  }

  /** The person lets it go: what the engine holds stands there again. */
  forget(key: string): void {
    this.turn(key);
    this.stopTimer(key);
    this.entries.delete(key);
    this.show();
    this.tellLeft();
  }

  /** Texts that are stored already give way to the engine's value (after an undo, also in the field in use). */
  dropStored(): void {
    for (const [key, f] of [...this.entries]) if (!this.isOpenEntry(f)) this.entries.delete(key);
    this.show();
  }

  /** The person lets go of everything that is not stored (the draft was deleted, or they leave without it). */
  discard(): void {
    for (const key of [...this.entries.keys()]) this.stopTimer(key);
    this.entries.clear();
    // The act that is out cannot be taken back; the ones behind it are never made.
    for (const job of this.queue.splice(1)) job.resolve({ ok: false, error: { ok: false, error: 'transport_error' } as Err });
    this.givenUp = true;
    this.wake?.();
    this.set({ entries: {}, refused: {}, coming: [] });
  }

  private stopTimer(key: string): void {
    const timer = this.timers.get(key);
    if (timer !== undefined) clearTimeout(timer);
    this.timers.delete(key);
  }

  private flushField(key: string): Promise<Outcome> | null {
    this.stopTimer(key);
    const f = this.entries.get(key);
    if (f === undefined || f.toOps === null || !this.isOpenEntry(f) || f.rev === f.sentRev || this.lost(key) !== null) return null;
    const ops = f.toOps(f.text);
    if (ops === null) return null;
    if (f.when === 'words') return ops[0]?.op === 'line_add' && ops.length === 1 ? this.add(ops[0], key).done : this.edit(ops, key);
    f.sentRev = f.rev;
    return this.enqueue({ kind: 'edit', action: 'document_edit', input: {}, ops, at: key, fields: [{ key, rev: f.rev }] });
  }

  private settle(fields: Job['fields']): void {
    for (const { key, rev } of fields) {
      const f = this.entries.get(key);
      if (f === undefined) continue;
      f.storedRev = Math.max(f.storedRev, rev);
      if (f.rev !== rev) continue;
      f.error = null;
      if (!f.focused) this.entries.delete(key);
    }
  }

  /**
   * Store everything that is still open and wait for every answer, what was refused included: the engine is asked once
   * more. `false`: something is open all the same, `open()` says what and why. What is typed after this was asked is the
   * person's until they leave it: no answer that comes meanwhile takes it out of their hands.
   */
  async flush(): Promise<boolean> {
    const now = this.clock;
    const meant = (f: Entry) => !f.focused || f.at <= now;
    for (const f of this.entries.values()) if (f.error !== null && f.toOps !== null) f.sentRev = f.storedRev;
    for (;;) {
      const sent = [...this.entries].map(([k, f]) => (meant(f) ? this.flushField(k) : null)).filter((p): p is Promise<Outcome> => p !== null);
      if (sent.length === 0 && !this.running && this.asked.size === 0) break;
      await Promise.all([...sent, ...[...this.asked].map((p) => p.catch(() => undefined))]);
      while (this.running) await new Promise<void>((r) => this.idle.push(r));
    }
    for (const f of this.entries.values()) if (meant(f)) f.left = true;
    this.show();
    return this.queue.length === 0 && !this.holding();
  }
  private idle: (() => void)[] = [];

  // --- acts --------------------------------------------------------------------------------------

  /**
   * Store named acts now; what is typed in a field goes first, so the order is the person's. `from`: the entry whose
   * words became these acts; it is theirs until the engine has them. `at`: where a refusal is said.
   */
  edit(ops: EditOp[] | LateOps, from?: string, at = placeOf(ops)): Promise<Outcome> {
    this.dismiss(at);
    this.flushFields();
    const f = from === undefined ? undefined : this.entries.get(from);
    if (from === undefined || f === undefined) return this.enqueue({ kind: 'edit', action: 'document_edit', input: {}, ops, at, fields: [] });
    // The last line is free for the next words at once.
    const key = from === 'last' ? `last#${++this.words}` : from;
    this.entries.delete(from);
    this.entries.set(key, { ...f, sentRev: f.rev, error: null, left: true, focused: false });
    this.show();
    return this.enqueue({ kind: 'edit', action: 'document_edit', input: {}, ops, at, fields: [{ key, rev: f.rev }], ...(key === from ? {} : { back: from }) });
  }
  private words = 0;
  private names = 0;
  /** Names this page gave, with the id each row got, and back. */
  private made = new Map<string, string>();
  private named = new Map<string, string>();
  /** The row this name means by now. */
  idOf(id: string): string {
    return this.made.get(id) ?? id;
  }
  /** The name a row had on screen first: what is drawn under it stays the same when it gets its id. */
  rowKey(id: string): string {
    return this.named.get(id) ?? id;
  }
  /**
   * Add a row (`line_add`, `part_add`): it is on screen at once as `id`, and whatever is said about it waits for it.
   * `shown`: what it says until the engine answers. `from`: as for `edit`.
   */
  add(op: EditOp, from?: string, shown: Partial<PageLine> = {}): { id: string; done: Promise<Outcome> } {
    const id = `new-${++this.names}`;
    const given = (op.line ?? op.part ?? {}) as Partial<PageLine & PagePart>;
    const row: Coming = op.op === 'part_add' ? { id, part: { ...NEW_PART, ...given, id } as PagePart } : { id, line: { ...NEW_LINE, ...given, priceOpen: given.unitPriceMinor == null, ...shown, id } };
    this.snap = { ...this.snap, coming: [...this.snap.coming, row] };
    return { id, done: this.edit([{ ...op, ref: id }], from) };
  }
  /** The engine answered for a row of this page: it is there, or it is not. */
  private arrive(ops: readonly EditOp[], refs: Readonly<Record<string, string>>): void {
    for (const { ref } of ops) {
      if (typeof ref !== 'string' || !this.snap.coming.some((c) => c.id === ref)) continue;
      this.snap = { ...this.snap, coming: this.snap.coming.filter((c) => c.id !== ref) };
      const id = refs[ref];
      if (id === undefined) continue;
      this.made.set(ref, id);
      this.named.set(id, ref);
      const now = (key: string) => (rowOf(key) === ref ? key.replace(ref, id) : key);
      for (const [key, f] of [...this.entries]) {
        if (now(key) === key) continue;
        const waits = this.timers.has(key);
        this.stopTimer(key);
        this.entries.delete(key);
        // Only looked at: what the engine holds stands there.
        if (!this.isOpenEntry(f)) continue;
        this.entries.set(now(key), f);
        if (waits) this.timers.set(now(key), setTimeout(() => this.flushField(now(key)), TYPING_REST_MS));
      }
      for (const job of this.queue) for (const x of job.fields) x.key = now(x.key);
    }
  }
  /**
   * A choice at the control `key`, `text` in its words: on screen once the engine has it. It takes the place of a text
   * typed there. Refused, the stored value stays on screen and the entry says what was wanted and why not. `value`: what
   * the control shows until then. `same`: it is what the engine holds; that takes an entry back, and is only said to the
   * engine while something that is out could change it.
   */
  choose(key: string, ops: EditOp[], name: Name = key, text = '', { value, same = false }: { value?: unknown; same?: boolean } = {}): Promise<Outcome> | null {
    if (same && (ops.length === 0 || !this.underway(key))) {
      this.forget(key);
      return null;
    }
    this.turn(key);
    this.stopTimer(key);
    this.flushFields();
    const was = this.entries.get(key) ?? NOTHING;
    const rev = was.rev + 1;
    this.entries.delete(key);
    this.entries.set(key, { ...was, name, n: this.positionOf(rowOf(key)) ?? 0, text, value, at: this.clock, when: 'choice', toOps: null, rev, sentRev: rev, error: null, focused: false, ops, before: null });
    this.show();
    return this.enqueue({ kind: 'edit', action: 'document_edit', input: {}, ops, at: key, fields: [{ key, rev }] });
  }
  /** What is typed goes first, except the words of the last line and a date somebody is still typing. */
  private flushFields(): void {
    for (const [key, f] of [...this.entries]) if (f.when === 'rest' || (f.when === 'left' && !f.focused)) void this.flushField(key);
  }

  /** Another verb that changes this draft and answers something else: it takes its turn, then the draft is read. */
  verb(action: string, input: Record<string, unknown>): Promise<Outcome> {
    this.dismiss(action);
    this.flushFields();
    return this.enqueue({ kind: 'verb', action, input, ops: [], at: action, fields: [] });
  }

  restore(revisionId: string): Promise<Outcome> {
    this.dismiss('restore');
    this.flushFields();
    return this.enqueue({ kind: 'restore', action: 'document_restore', input: { revisionId }, ops: [], at: 'restore', fields: [] });
  }

  /**
   * ⌘Z: the newest step of this page, else the one the engine names on top. `null`: nothing to take back. It takes its
   * turn now and finds its step then: what is said after the keys is not taken back by them.
   */
  undo(revisionId?: string): Promise<Outcome | null> {
    if (revisionId === undefined) this.flushFields();
    return this.back({ revisionId });
  }
  redo(): Promise<Outcome | null> {
    return this.back({ redo: true });
  }
  private async back(input: Record<string, unknown>): Promise<Outcome | null> {
    this.dismiss('undo');
    const done = await this.enqueue({ kind: 'undo', action: 'document_undo', input, ops: [], at: 'undo', fields: [] });
    return !done.ok && done.error === NO_STEP ? null : done;
  }
  private async top(which: 'undoable' | 'redoable'): Promise<string | null> {
    if (this.documentId === null) return null;
    const { body } = await this.client.call('document_history', { workspaceId: this.workspaceId, documentId: this.documentId, limit: 1 });
    return isErr(body) ? null : ((body[which] as string | null | undefined) ?? null);
  }

  private enqueue(job: Omit<Job, 'key' | 'resolve'>): Promise<Outcome> {
    return new Promise((resolve) => {
      this.queue.push({ ...job, key: idemKey(`doc-${job.kind}`), resolve });
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.set({ busy: true });
    while (this.queue.length > 0) {
      const job = this.queue[0] as Job;
      const outcome = await this.perform(job);
      this.queue.shift();
      job.resolve(outcome);
    }
    this.running = false;
    this.set({ busy: false, entries: this.states() });
    for (const r of this.idle.splice(0)) r();
  }

  private waits = 0;
  /** From now until the returned word: after a while the page says that it takes long. */
  private watch(): () => void {
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      this.waits++;
      this.set({ slow: true });
    }, SLOW_MS);
    return () => {
      clearTimeout(timer);
      if (late && --this.waits === 0) this.set({ slow: false });
    };
  }

  /** One act until the engine answers it: the same key and the same words every time. */
  private async ask(action: string, input: Record<string, unknown>): Promise<RestResponse> {
    const said = this.watch();
    try {
      return await this.askAgain(action, input);
    } finally {
      said();
    }
  }
  private async askAgain(action: string, input: Record<string, unknown>): Promise<RestResponse> {
    for (let n = 0; ; n++) {
      const res = await this.client.call(action, { workspaceId: this.workspaceId, ...input });
      if (!isErr(res.body) || res.body.error !== 'transport_error') {
        if (this.snap.offline) this.set({ offline: false });
        return res;
      }
      // The page is gone: a last try was made, nobody waits for more.
      if (this.givenUp || (this.closed && n >= 2)) return res;
      if (!this.snap.offline) this.set({ offline: true });
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, pauseBefore(n));
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  /** The network is back: ask again now instead of at the next turn. */
  retryNow(): void {
    this.wake?.();
  }

  private async perform(job: Job): Promise<Outcome> {
    if (job.kind === 'edit' && this.documentId === null) {
      const refused = await this.birth();
      if (refused !== null) return this.refuse(job, refused);
    }
    if (this.documentId === null) return { ok: false, error: job.kind === 'undo' ? NO_STEP : ({ ok: false, error: 'not_found' } as Err) };
    if (job.kind === 'undo') {
      job.input.revisionId ??= job.input.redo === true ? (this.redoStack[this.redoStack.length - 1] ?? (await this.top('redoable'))) : (this.undoStack[this.undoStack.length - 1] ?? (await this.top('undoable')));
      if (job.input.revisionId === null) return { ok: false, error: NO_STEP };
    }
    const view = this.snap.view;
    if (typeof job.ops === 'function') job.ops = view === null ? [] : job.ops(view);
    if (job.kind === 'edit' && job.ops.length === 0 && view !== null) return { ok: true, view, told: toldOf({}) };
    job.ops = job.ops.map((op) => ({ ...op, ...Object.fromEntries((['lineId', 'partId', 'after'] as const).filter((k) => typeof op[k] === 'string').map((k) => [k, this.idOf(op[k] as string)])) }));
    const { redo, ...input } = job.input;
    const { body } = await this.ask(job.action, { documentId: this.documentId, ...input, ...(job.kind === 'edit' ? { ops: job.ops } : {}), idempotencyKey: job.key });
    if (isErr(body)) return this.refuse(job, body);
    if (job.kind === 'verb') {
      const read = await this.ask('get_document', { documentId: this.documentId });
      if (isErr(read.body)) return this.refuse(job, read.body);
      this.settle(job.fields);
      // Its step is on top now: the next ⌘Z asks the engine which one that is.
      this.undoStack = [];
      this.redoStack = [];
      const view = this.adopt(read.body, 1);
      this.onTold?.(toldOf(body), { kind: 'verb', ops: [] });
      return { ok: true, view, told: { ...toldOf(body), refs: body as unknown as Record<string, string> } };
    }
    return this.answered(job, body, redo === true);
  }

  private answered(job: Job, body: Record<string, unknown> & OkFields, redo = false): Outcome {
    const told = toldOf(body);
    const own = new Set<string>([...Object.values(told.refs), ...told.repriced.map((r) => r.lineId ?? '')]);
    const ops = job.ops as EditOp[];
    for (const op of ops) for (const id of [op.lineId, op.partId]) if (typeof id === 'string') own.add(id);
    this.settle(job.fields);
    this.dismiss(job.at);
    this.arrive(ops, told.refs);
    const view = this.adopt(body, 1, own);
    if (told.revisionId !== null) {
      if (job.kind === 'undo' && !redo) {
        this.undoStack = this.undoStack.filter((id) => id !== job.input.revisionId);
        this.redoStack.push(told.revisionId);
      } else {
        if (job.kind === 'undo') this.redoStack.pop();
        else this.redoStack = [];
        this.undoStack.push(told.revisionId);
      }
    }
    if (job.kind !== 'edit') this.dropStored();
    this.onTold?.(told, { kind: job.kind, ops });
    return { ok: true, view, told };
  }

  private async refuse(job: Job, error: Err): Promise<Outcome> {
    if (error.error === 'permission_denied') this.set({ denied: true });
    const at = (error as unknown as { op?: unknown }).op;
    if (job.kind === 'edit' && error.error === 'row_not_found' && typeof at === 'number' && typeof job.ops !== 'function' && job.ops.length > 1) {
      // One row is gone (someone removed it): the other acts of this step still stand, as a step of their own.
      await this.reload();
      const rest: Job = { ...job, ops: job.ops.filter((_, i) => i !== at), key: idemKey('doc-edit') };
      const again = await this.perform(rest);
      this.set({ refused: { ...this.snap.refused, gone: error } });
      return again;
    }
    if (job.kind === 'undo' && error.error === 'newer_changes') {
      this.undoStack = [];
      this.redoStack = [];
    }
    if (typeof job.ops !== 'function') this.arrive(job.ops, {});
    // An entry says it itself, and one the person has typed over or let go says nothing any more.
    for (const { key, rev } of job.fields) {
      const f = this.entries.get(key);
      if (f?.before?.rev === rev) f.before = null;
      if (f === undefined || f.rev !== rev) continue;
      f.error = error;
      const field = job.back === undefined ? undefined : (this.entries.get(job.back) ?? NOTHING);
      if (job.back === undefined || field === undefined || !blank(field.text)) continue;
      this.entries.delete(key);
      this.entries.set(job.back, { ...f, focused: field.focused });
    }
    this.show();
    if (job.fields.length === 0) this.set({ refused: { ...this.snap.refused, [error.error === 'row_not_found' ? 'gone' : job.at]: error } });
    if (['row_not_found', 'newer_changes', 'document_immutable', 'draft_changed', 'already_billed'].includes(error.error)) await this.reload();
    return { ok: false, error };
  }

  // --- a new document ----------------------------------------------------------------------------

  private born = idemKey('doc-new');
  /** Its first entry makes it: bare, with its kind alone, once under one key however often it is asked. */
  private async birth(): Promise<Err | null> {
    const { body } = await this.ask('create_document', { type: this.kind, idempotencyKey: this.born });
    if (isErr(body)) return body;
    this.documentId = viewOf(body).document.id;
    // The create answers the document without its table: one read gives the page its rows.
    const read = await this.ask('get_document', { documentId: this.documentId });
    this.adopt(isErr(read.body) ? body : read.body);
    this.onCreated?.(this.documentId);
    return null;
  }

  getKind(): string {
    return this.kind;
  }
  /** Before that its kind can change. A day typed for «Fällig» is one for «Gültig bis» then (`name`), and back. */
  setKind(kind: string, name: string): void {
    const [from, to] = kind === 'quote' ? [DUE, VALID] : [VALID, DUE];
    const f = this.entries.get(from.key);
    if (this.documentId !== null || this.queue.length > 0) return;
    this.kind = kind;
    if (kind !== 'order' && f !== undefined && this.isOpenEntry(f)) {
      const { toOps } = f;
      this.entries.delete(from.key);
      this.entries.set(to.key, { ...f, name, toOps: (text) => toOps?.(text)?.map((op) => ({ ...op, fields: { [to.field]: (op.fields as Record<string, unknown>)[from.field] } })) ?? null });
    }
    this.show();
  }

  /** The page closes: what was typed is still stored, and nothing is drawn any more. */
  close(): void {
    for (const key of [...this.entries.keys()]) void this.flushField(key);
    this.closed = true;
    this.listeners.clear();
    this.onCreated = null;
    this.onTold = null;
    this.onLeft = null;
  }
  /** StrictMode mounts twice: the second mount opens what the first closed. */
  reopen(): void {
    this.closed = false;
    this.givenUp = false;
  }
}
