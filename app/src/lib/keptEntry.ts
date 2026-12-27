/**
 * What somebody has typed into a form and not stored yet, without React.
 *
 * ONE ENTRY HAS ONE KEY, from its first letter until it is stored or let go, whatever is changed in it meanwhile. The
 * engine judges the key at its one door for every write (`src/core/store/idempotencyArgs.ts`): the same arguments replay
 * the first act, others are refused `idempotency_key_conflict` and nothing is written. So nothing is compared here, and an
 * entry is booked at most once, however many answers get lost. The paper: `docs/planning/lane-rulings/one-product/kept-design.md`.
 */
import { dropKept, leaveKept, letGoKept, readKept, sameEntry, writeKept, type KeepWhere } from './keptStore';

type Values = Record<string, unknown>;
/** One comparable text per stored value. */
type Texts = Readonly<Record<string, string>>;

/** The form as one save took it, and under which second verb (`draft`), or '' for the entry's own. */
export interface Taken {
  readonly fields: Values;
  readonly beside: Values;
  readonly as: string;
}

/**
 * `typing`: nothing of it can be in the books. `open`: a save went out and had no clear answer. `known`: the engine has
 * this key for another version of the entry.
 */
export type EntryState = 'typing' | 'open' | 'known';

export interface KeptDoc {
  readonly v: 2;
  readonly key: string;
  readonly fields: Values;
  /** What the form shows and nobody typed: its day, the direction the last cash entry left standing. */
  readonly beside: Values;
  readonly sent: Taken | null;
  readonly state: EntryState;
  /** Saves under this key that were not plainly refused, from every window. */
  readonly saves: number;
}

/** The saves of a change to a stored record that have no answer, all under one key, and what this form wrote there before. */
interface RecordSaves {
  readonly key: string;
  /** `before`: what each value replaces, as the save said it. */
  readonly open: readonly { readonly n: number; readonly texts: Texts; readonly before: Texts; readonly fields: Values }[];
  readonly own: Texts;
}
/** Where they lie beside the entry. */
const SAVES = 'saves';

/** How an answer ends a save. Only a plain refusal says that nothing was written; whatever leaves it open is `lost`. */
export type SaveEnd = 'stored' | 'refused' | 'known' | 'lost';

export function saveEnd(response: { status: number; body: { ok: boolean } }): SaveEnd {
  if (response.body.ok) return 'stored';
  const { error, partial, completed } = response.body as { error?: unknown; partial?: unknown; completed?: unknown };
  if (response.status === 0 || response.status >= 500 || error === 'transport_error' || partial === true || completed === true) return 'lost';
  return error === 'idempotency_key_conflict' ? 'known' : 'refused';
}

/** Kept in the storage of one window; a test opens a second one. */
export class KeptWindow {
  private readonly entries = new Map<string, KeptEntry>();
  /** Whose key a save carries. Kept while the entry has it, also after its page was left. */
  private readonly byKey = new Map<string, KeptEntry>();

  /** The entry of a form. `name` null: held by the caller alone, never stored. */
  entry(name: string | null, where: KeepWhere): KeptEntry {
    if (name === null) return new KeptEntry(this, null, where);
    const known = this.entries.get(name) ?? new KeptEntry(this, name, where);
    this.entries.set(name, known);
    known.opened(where);
    return known;
  }

  carries(key: string, entry: KeptEntry): void {
    this.byKey.set(key, entry);
  }

  letGo(key: string): void {
    this.byKey.delete(key);
  }

  /** A window just opened. For tests. */
  anew(): void {
    this.entries.clear();
    this.byKey.clear();
  }

  /** Called by the client with every call: null for one that belongs to no kept entry. */
  sent(idempotencyKey: unknown): ((end: SaveEnd) => void) | null {
    if (typeof idempotencyKey !== 'string') return null;
    // `<key>:draft`: a second verb of the same entry.
    const [key = '', as = ''] = idempotencyKey.split(':', 2);
    return this.byKey.get(key)?.goesOut(as) ?? null;
  }
}

export class KeptEntry {
  private key = '';
  private fields: Values = {};
  private beside: Values = {};
  private taken: Taken | null = null;
  state: EntryState = 'typing';
  /** Saves of this window on their way, by the key they carry: an entry let go and taken back still waits for its own. */
  private readonly out = new Map<string, number>();
  /** What was let go last, until something new begins or the form closes. */
  private gone: KeptDoc | null = null;
  /** The mark its letting go left in the storage, if it lay there. */
  private left: string | null = null;
  private saves = 0;
  /** This window put the entry into the storage. */
  private written = false;
  /** The mounted form: what it shows beside the typed fields, how to redraw it and how to set it back to its start. */
  private readonly besideNow = new Map<string, () => unknown>();
  private readonly screens = new Set<{ redraw: () => void; startOver: (stored: boolean) => void; reopen?: () => void; landed?: () => void }>();

  constructor(
    private readonly win: KeptWindow,
    private readonly name: string | null,
    public where: KeepWhere,
  ) {}

  /** A form opens it: what stands in the storage may be newer (another window), unless a save is out from here. */
  opened(where: KeepWhere): void {
    this.where = where;
    if (this.name === null || this.flying > 0 || this.screens.size > 0) return;
    const doc = readKept(this.name);
    if (doc === null) {
      this.clear();
      return;
    }
    if (this.key !== doc.key) this.win.letGo(this.key);
    ({ key: this.key, fields: this.fields, beside: this.beside, sent: this.taken, state: this.state, saves: this.saves } = doc);
    this.written = true;
    this.win.carries(this.key, this);
  }

  attach(screen: { redraw: () => void; startOver: (stored: boolean) => void; reopen?: () => void; landed?: () => void }): () => void {
    this.screens.add(screen);
    return () => {
      this.beside = this.besideShown();
      this.screens.delete(screen);
      if (this.screens.size > 0) return;
      this.besideNow.clear();
      if (this.left !== null && this.name !== null && letGoKept(this.name) === this.left) dropKept(this.name);
      this.gone = null;
    };
  }

  private get flying(): number {
    return this.out.get(this.key) ?? 0;
  }

  // --- what a form asks ---

  get any(): boolean {
    return Object.keys(this.fields).length > 0;
  }

  /** The names of the fields that differ from their start. */
  get typed(): readonly string[] {
    return Object.keys(this.fields);
  }

  /** Something is held that differs from an empty form. */
  get held(): boolean {
    return this.any || this.state !== 'typing';
  }

  /** What to say in the head: null while nothing is unclear or the answer is still on its way. */
  get doubt(): 'open' | 'known' | null {
    if (this.state === 'known') return 'known';
    return this.state === 'open' && this.flying === 0 ? 'open' : null;
  }

  /** What was let go can be taken back while nothing new has begun. */
  get canUndo(): boolean {
    return this.gone !== null && !this.held;
  }

  field(name: string): unknown {
    return this.fields[name];
  }

  /** What to open with instead of the form's start, or undefined. As the last save took it while the fields are still the same. */
  besideOf(name: string): unknown {
    if (!this.held) return undefined;
    const asSent = this.state !== 'typing' && this.taken !== null && sameEntry(this.fields, this.taken.fields);
    return (asSent && this.taken !== null ? this.taken.beside : this.beside)[name];
  }

  /** A second verb may take the entry unless the first one is in doubt: a draft of a booked entry would lie there to be booked again. */
  offers(as: string): boolean {
    return this.state === 'typing' || (this.state === 'open' && this.taken?.as === as);
  }

  /** The same at the click: another window may have sent the entry since this one was drawn. */
  takes(as: string): boolean {
    this.catchUp();
    this.redraw();
    return this.offers(as);
  }

  /** Is this the entry a save with this key was about? */
  is(key: string): boolean {
    return this.key === key;
  }

  // --- what a form does ---

  /** A field that does not come back with an entry never sent. */
  without(name: string): void {
    const { [name]: _gone, ...rest } = this.fields;
    this.fields = rest;
  }

  /** `undefined`: back at its start value. */
  type(name: string, value: unknown): void {
    this.catchUp();
    const { held } = this;
    this.without(name);
    if (value !== undefined) this.fields = { ...this.fields, [name]: value };
    this.write();
    if (this.held) this.gone = null;
    // Typed back to its start: what lay beside belongs to no entry any more.
    else this.beside = {};
    if (held !== this.held) this.redraw();
  }

  shows(name: string, now: () => unknown): void {
    this.besideNow.set(name, now);
  }

  besideMoved(): void {
    this.catchUp();
    this.write();
  }

  /** The key every save of this entry carries. */
  idempotencyKey(): string {
    if (this.key === '') {
      this.key = crypto.randomUUID();
      this.win.carries(this.key, this);
    }
    return this.key;
  }

  /** «Eingaben verwerfen»: the form begins again. */
  discard(): void {
    this.catchUp();
    this.gone = this.held ? this.doc() : null;
    this.settled = this.lastSave;
    // Nobody knows what the books hold until they are read, and this form shows something all the same.
    if (this.isOpen) {
      this.unknowns += 1;
      this.goneUpTo = this.lastSave;
      for (const flight of this.flights) this.letGoFlights.add(flight);
    }
    // What was let go of may still arrive: the next save goes out under the same key, so that never both are written.
    this.letGoKey = this.saved.key || this.letGoKey;
    this.left = this.gone !== null && this.name !== null ? leaveKept(this.name, this.key) : null;
    this.clear();
    this.startOver(false);
  }

  /** «Rückgängig»: the entry stands as it stood, its key and its doubt with it, and with what another window did to it meanwhile. */
  undo(): void {
    const { gone } = this;
    if (gone === null || this.held) return;
    this.another();
    this.gone = null;
    ({ key: this.key, fields: this.fields, beside: this.beside, sent: this.taken, state: this.state, saves: this.saves } = gone);
    this.win.carries(this.key, this);
    if (this.left !== null && this.name !== null && letGoKept(this.name) !== this.left) {
      this.written = true;
      this.catchUp();
    }
    for (const { reopen } of [...this.screens]) reopen?.();
    this.write();
    this.redraw();
  }

  /** «Neuer Eintrag»: the person says that what stands here is another one than the save in doubt. */
  asNew(): void {
    this.another();
    this.write();
    this.redraw();
  }

  // --- a change of a stored record (`recordSave.ts`) ---

  /** The stored values each kept field changes, where they do not have its name. */
  covers: Readonly<Record<string, readonly string[]>> = {};
  /** Saves of this window still on their way. */
  private readonly flights = new Set<Promise<unknown>>();
  /** The number given last, and the one up to which every save is settled. */
  private lastSave = 0;
  private letGoKey = '';
  private settled = 0;
  /** Saves up to this number were let go of without an answer, and those of them still on their way. */
  private goneUpTo = 0;
  private readonly letGoFlights = new Set<Promise<unknown>>();
  /** How often it became unknown what the books hold, and after how many of these times they were read. */
  private unknowns = 0;
  private readAfter = 0;

  /** What the books hold is not known: the form of this record reads them before it saves anything or closes. */
  get isUnread(): boolean {
    return this.unknowns > this.readAfter;
  }

  /** A form of this record begins, knowing nothing: what its page hands over may be older than any save. */
  begins(): void {
    this.unknowns += 1;
  }

  /** The books are asked now. `counts`: does nothing that happened since stand outside this reading? `known`: to be called once it was shown. */
  reads(): { readonly counts: () => boolean; readonly known: () => void } {
    const { unknowns } = this;
    return { counts: () => unknowns === this.unknowns, known: () => (this.readAfter = Math.max(this.readAfter, unknowns)) };
  }

  private get saved(): RecordSaves {
    const lies = this.beside[SAVES];
    return lies === undefined ? { key: '', open: [], own: {} } : (lies as RecordSaves);
  }

  /** The entry was taken out of the storage meanwhile, with its record or for another person: an answer puts nothing back. */
  private get isTakenOut(): boolean {
    return this.name !== null && this.written && this.screens.size === 0 && readKept(this.name)?.key !== this.key;
  }

  private setSaves(saves: RecordSaves): void {
    if (this.isTakenOut) return this.clear();
    this.beside = { ...this.besideShown(), [SAVES]: saves };
    this.state = saves.open.length > 0 ? 'open' : 'typing';
    this.write();
    this.redraw();
  }

  /** Values without an answer: nobody can say whether the books hold them. */
  get isOpen(): boolean {
    return this.saved.open.length > 0;
  }

  /** Is this stored value open? Then it goes out with every save, also when its field was typed back. */
  opens(value: string): boolean {
    return this.saved.open.some(({ texts }) => value in texts);
  }

  /** Did this form itself write that there? */
  owns(value: string, text: string): boolean {
    const { open, own } = this.saved;
    return own[value] === text || open.some(({ texts }) => texts[value] === text);
  }

  /** A field with an open value stays typed, whatever is typed; and what is typed stays so while nobody knows what it differs from. */
  sticks(name: string): boolean {
    return (this.isUnread && name in this.fields) || (this.covers[name] ?? [name]).some((value) => this.opens(value));
  }

  /** A save goes out. One key for all of them until the books answered one, and `n` with it, so that no two are the same: only one can be written. */
  sends(texts: Texts, before: Texts): { n: number; key: string } {
    const { key: old, open, own } = this.saved;
    const key = old || this.letGoKey || crypto.randomUUID();
    this.lastSave = Math.max(this.lastSave, ...open.map(({ n }) => n)) + 1;
    this.setSaves({ key, open: [...open, { n: this.lastSave, texts, before, fields: this.fields }], own });
    return { n: this.lastSave, key };
  }

  async flies<T>(answer: Promise<T>): Promise<T> {
    this.flights.add(answer);
    try {
      return await answer;
    } finally {
      this.flights.delete(answer);
      this.letGoFlights.delete(answer);
    }
  }

  /** When no save let go of is on its way any more, or after `atMost` milliseconds: a dead connection holds nobody up. */
  async quiet(atMost: number): Promise<void> {
    if (this.letGoFlights.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...this.letGoFlights]), new Promise((go) => (timer = setTimeout(go, atMost)))]);
    clearTimeout(timer);
  }

  /** Is this older than a save the books have answered since, or than «Eingaben verwerfen»? Then its answer says nothing, except that one let go of may stand in the books. */
  isPast(n: number, end: SaveEnd): boolean {
    if (n > this.settled) return false;
    if (n <= this.goneUpTo && (end === 'stored' || end === 'lost')) {
      this.unknowns += 1;
      this.readAgain();
    }
    return true;
  }

  /** The form that shows the record now has to read it. */
  private readAgain(): void {
    for (const { landed } of [...this.screens]) landed?.();
  }

  /** The books took it. The form that sent it, if it is still there, starts from what it sent; any other reads them again. */
  landed(n: number, here: boolean): void {
    const { open, own } = this.saved;
    const { texts: took = {}, fields: went = {} } = open.find((one) => one.n === n) ?? {};
    this.settled = n;
    this.letGoKey = '';
    this.setSaves({ key: '', open: open.filter((one) => one.n > n), own: { ...own, ...took } });
    if (here) return;
    // Whoever shows the record now, or opens it next, may show what was read before.
    this.unknowns += 1;
    if (this.screens.size === 0 && this.held) {
      // Nobody looks: what still is as it went out is stored.
      for (const name of this.typed) if (name in went && sameEntry(this.fields[name], went[name])) this.without(name);
      if (!this.held) this.beside = {};
      this.write();
    }
    this.readAgain();
  }

  /** Nothing of it was written. `used`: an earlier save took the key, so the next one needs another. If that may be one let go of, the form does not know what it wrote. */
  wasRefused(n: number, used: boolean): void {
    const { key, open, own } = this.saved;
    if (used && this.letGoKey !== '') this.unknowns += 1;
    if (used) this.letGoKey = '';
    this.setSaves({ key: used ? '' : key, open: open.filter((one) => one.n !== n), own });
  }

  /**
   * The books are seen to hold this value as it was typed. True: so nothing about it is open. False: a save on its way replaces
   * just this text, so it proves nothing, and that save may still arrive.
   */
  seen(value: string, text: string): boolean {
    const { key, open, own } = this.saved;
    if (open.some(({ texts, before }) => value in texts && before[value] === text)) return false;
    const left = open.map(({ texts: { [value]: _seen, ...texts }, ...one }) => ({ ...one, texts })).filter(({ texts }) => Object.keys(texts).length > 0);
    // Somebody else may have written the same: the save may still be on its way, so the next one goes out under its key.
    if (left.length === 0) this.letGoKey = key || this.letGoKey;
    this.setSaves({ key: left.length === 0 ? '' : key, open: left, own });
    return true;
  }

  /** Everything typed is stored: the form begins again from what the books hold. */
  isStored(): void {
    this.clear();
    this.startOver(true);
  }

  // --- a save ---

  goesOut(as = ''): (end: SaveEnd) => void {
    this.catchUp();
    const { key } = this;
    const took = { ...this.now(), as };
    this.out.set(key, this.flying + 1);
    this.gone = null;
    this.saves += 1;
    this.taken = took;
    if (this.state === 'typing') this.state = 'open';
    this.write();
    this.redraw();
    return (end) => {
      this.out.set(key, (this.out.get(key) ?? 1) - 1);
      // Let go meanwhile: the answer is about an entry this form no longer holds. Taken back, it stands in doubt.
      if (this.key !== key) return;
      this.answered(end, took);
      this.redraw();
    };
  }

  private answered(end: SaveEnd, took: Taken): void {
    this.catchUp();
    if (end === 'stored' && this.isAs(took)) {
      this.clear();
      this.startOver(true);
      return;
    }
    if (end === 'stored' || end === 'known') this.state = 'known';
    else if (end === 'refused') {
      this.saves -= 1;
      // No save of this key can be in the books, from no window. Some verbs remember a refusal under its key: a new one.
      if (this.saves === 0 && this.state === 'open') this.another();
    }
    this.write();
  }

  private besideShown(): Values {
    return { ...this.beside, ...Object.fromEntries([...this.besideNow].map(([name, now]) => [name, now()])) };
  }

  private now(): Omit<Taken, 'as'> {
    return { fields: this.fields, beside: this.besideShown() };
  }

  private isAs(took: Taken): boolean {
    const now = this.now();
    return sameEntry(now.fields, took.fields) && sameEntry(now.beside, took.beside);
  }

  /**
   * Another window may have sent this entry too: what it knows of the key counts here as well. If it took the entry out of
   * the storage, it has stored it or let it go: from here that is a save without an answer.
   */
  private catchUp(): void {
    if (this.name === null || !this.written) return;
    const doc = readKept(this.name);
    if (doc?.key === this.key) ({ sent: this.taken, state: this.state, saves: this.saves } = doc);
    else {
      this.saves += 1;
      this.written = false;
      if (this.state === 'typing') this.state = 'open';
      // By which verb it went is not known: the second one is offered no more.
      if (this.taken !== null) this.taken = { ...this.taken, as: '' };
    }
  }

  /** Another key; the fields stay. */
  private another(): void {
    if (this.name !== null && readKept(this.name)?.key === this.key) dropKept(this.name);
    this.win.letGo(this.key);
    this.key = '';
    this.taken = null;
    this.state = 'typing';
    this.saves = 0;
    this.written = false;
  }

  private clear(): void {
    this.another();
    this.fields = {};
    this.beside = {};
  }

  private doc(): KeptDoc {
    return { v: 2, key: this.idempotencyKey(), fields: this.fields, beside: this.besideShown(), sent: this.taken, state: this.state, saves: this.saves };
  }

  private write(): void {
    if (this.name === null) return;
    const there = readKept(this.name);
    const other = there !== null && there.key !== this.key;
    if (!this.held) {
      this.written = false;
      // A setter that changed nothing leaves the way back open, and with it this window's mark.
      if (!other && this.gone === null) dropKept(this.name);
      return;
    }
    const doc = this.doc();
    // Another window's entry in doubt keeps its place: losing it would lose the doubt.
    if (other && there.state !== 'typing') return;
    writeKept(this.name, doc, this.where);
    this.written = this.where !== 'ask' || this.state !== 'typing';
  }

  private redraw(): void {
    for (const { redraw } of [...this.screens]) redraw();
  }

  private startOver(stored: boolean): void {
    for (const { startOver } of [...this.screens]) startOver(stored);
    this.redraw();
  }
}

/** The one of this window. */
export const kept = new KeptWindow();
