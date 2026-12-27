/**
 * The views of one table in this window (US-G00.17): what the engine last told of them, what of mine waits over each
 * (`viewModel.ts` holds the rules), and every call that changes one. It lives as long as the client, not as long as the page: a
 * view shows at once when the page is opened again, and a save that is answered after the page was left still finds its change.
 *
 * WHERE A CHANGE WAITS. In this browser, per person, company and table, with the view as it was last known: so it is there after a
 * reload, and can be offered when somebody removed the view. Every window reads and writes the same entry; a browser that refuses
 * to keep it leaves this window's changes here, over what is kept. Filters and the sort follow `tables.filter_memory`: with
 * «Bis zum Schliessen» they wait in this window only.
 *
 * WHEN A SAVE IS OVER. A window knows it of its own: with the answer, or, where that was lost, with the next list. What it found
 * waiting when it opened was with the engine before its first list was asked for, so that list tells of it too.
 */
import { isErr, type Err, type TillClient } from '../../lib/client';
import { samePrefValue as same } from '../../lib/prefs';
import { allSent, clashes, drop, filterColumn, going, isChange, isMap, partOf, put, send, take, told, type Changes, type Kept, type May, type Part, type ViewState } from './viewModel';

export interface TableView {
  id: string;
  name: string;
  shared: boolean;
  /** Opens for everyone who chose none (a shared view). */
  first: boolean;
  kept: Kept;
}

/** What waits over a view, and the view as it was last known. */
interface Waiting {
  view: TableView;
  changes: Changes;
}
type AllWaiting = Readonly<Record<string, Waiting>>;

const STORE_PREFIX = 'till.views.';
const NO_CHANGES: Changes = {};
/** How often a save finds another part changed and goes again by itself. */
const SAVE_TRIES = 5;

export function viewOf(raw: Record<string, unknown>): TableView {
  const { columns = [], widths = {}, sort = [], filters = {} } = raw;
  return { id: String(raw.viewId), name: String(raw.name), shared: raw.shared === true, first: raw.isDefault === true, kept: { columns, widths, sort, filters: filters as Kept['filters'] } };
}

function storageOf(which: 'local' | 'session'): Storage | null {
  try {
    return which === 'session' ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

/** Both, part by part; `over` wins. */
const joined = (under: AllWaiting, over: AllWaiting): AllWaiting =>
  Object.entries(over).reduce((all, [id, { view, changes }]) => ({ ...all, [id]: { view, changes: { ...all[id]?.changes, ...changes } } }), under);

/** What is kept in the browser, as far as this version can read it: a change in another shape is none. */
function readWaiting(key: string): AllWaiting {
  return (['local', 'session'] as const).reduce<AllWaiting>((out, which) => {
    try {
      const all: unknown = JSON.parse(storageOf(which)?.getItem(STORE_PREFIX + key) ?? '{}');
      const whole = Object.entries(isMap(all) ? all : {}).flatMap(([id, w]) => {
        const { view, changes } = isMap(w) ? w : { view: null, changes: null };
        if (!isMap(view) || view.id !== id || typeof view.name !== 'string' || !isMap(view.kept) || !isMap(view.kept.filters) || !isMap(changes)) return [];
        const good = Object.entries(changes).filter(([part, c]) => isChange(part, c));
        return good.length === 0 ? [] : [[id, { view: view as unknown as TableView, changes: Object.fromEntries(good) as Changes }] as const];
      });
      return joined(out, Object.fromEntries(whole));
    } catch {
      return out;
    }
  }, {});
}

/** No answer came, or none that can be read: the engine may have done it all the same. */
const LOST: readonly string[] = ['transport_error', 'unexpected_error'];
/** The next try to read the list after one that got no answer, while something is not known; the last one repeats. */
const AGAIN_MS = [2_000, 5_000, 15_000, 30_000];
/** So long a save of another window may still be on its way. Its name says when it left. */
const SAVE_LIFE_MS = 10_000;
const saveName = (): string => `${Date.now()}.${crypto.randomUUID()}`;
const leftAt = (save: string): number => Number(/^\d+(?=\.)/.exec(save)?.[0] ?? 0);

export class ViewShelf {
  views: readonly TableView[] | null = null;
  /** Goes up with every change of mine in this window. */
  puts = 0;
  /** Views whose changes this window sends: those it changed, and those it found waiting when it opened. Another window's are its own to send. */
  readonly due: Set<string>;
  /** Why the last save of a view failed: its change waits for the person. */
  failed: Readonly<Record<string, Err>> = {};
  /** What this window's saves changed, the newest last. */
  steps: readonly { id: string; went: Changes }[] = [];
  /** `tables.filter_memory`: where the filters and the sort wait. */
  headsIn: 'local' | 'session' = 'local';

  private waiting: AllWaiting;
  /** Saves that have their end without an answer that says what the view holds: the next list tells. */
  private over: readonly string[] = [];
  /** Saves without an answer: whether the engine took them, the next list tells. */
  private unsure: readonly { id: string; went: Changes; err: Err; undoable: boolean }[] = [];
  /** Another act got no answer and the list could not be read either. */
  private unread = false;
  private tries = 0;
  private again: ReturnType<typeof setTimeout> | undefined;
  /** The list is read again when a save another window left behind has had its time. */
  private old: ReturnType<typeof setTimeout> | undefined;
  /** The views are the engine's own list, not a guess after a refused read. */
  private listed = false;
  /** The view removed last on this visit, as the engine held it. */
  private taken: Waiting | null = null;
  /** The view this person removed: their own act needs no word. */
  private byMe: string | null = null;
  /** The browser keeps what is written; else it lives in this window. */
  private stores = true;
  private writes = 0;
  private flying = 0;
  private turn: Promise<unknown> = Promise.resolve();
  private last: Promise<unknown> = Promise.resolve();
  private version = 0;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly client: TillClient,
    private readonly input: { workspaceId: string; entityKind: string; tableId: string },
    private readonly key: string,
  ) {
    this.waiting = readWaiting(key);
    this.due = new Set(Object.keys(this.waiting));
  }

  readonly subscribe = (hear: () => void): (() => void) => {
    if (this.listeners.size === 0) window.addEventListener('storage', this.heard);
    this.listeners.add(hear);
    return () => {
      this.listeners.delete(hear);
      if (this.listeners.size > 0) return;
      window.removeEventListener('storage', this.heard);
      clearTimeout(this.again);
      clearTimeout(this.old);
      this.old = undefined;
    };
  };
  readonly getVersion = (): number => this.version;
  private say(): void {
    this.version += 1;
    for (const hear of [...this.listeners]) hear();
  }

  /** What waits in the browser. While it refuses to keep what is written, this window's changes lie here, over it. */
  private look(): void {
    const kept = readWaiting(this.key);
    this.waiting = this.stores ? kept : joined(kept, this.waiting);
  }

  /** Another window of mine wrote. Where its change is in the view by now, or was made from a newer one, the list says how it is. */
  private readonly heard = (event: StorageEvent): void => {
    if (event.key !== null && event.key !== STORE_PREFIX + this.key) return;
    const before = this.waiting;
    this.look();
    // A list asked for before that is older than what the other window knows.
    this.writes += 1;
    for (const id of this.due) if (this.waiting[id] === undefined) this.due.delete(id);
    this.say();
    const older = Object.entries(before).some(([id, w]) => Object.keys(w.changes).some((part) => this.waiting[id]?.changes[part] === undefined));
    if (older || (this.views ?? []).some((v) => clashes(this.state(v), () => true).length > 0)) void this.read();
    this.endLater();
  };

  /** What another window sent and never ends (it was closed): the list is read once its time is over. */
  private endLater(): void {
    const sent = Object.values(this.waiting).flatMap((w) => allSent(w.changes));
    if (sent.length === 0 || this.old !== undefined || this.listeners.size === 0) return;
    this.old = setTimeout(() => {
      this.old = undefined;
      void this.read();
      // A clock that was wrong when the save left may say any time.
    }, Math.min(SAVE_LIFE_MS, Math.max(0, Math.max(...sent.map(leftAt)) + SAVE_LIFE_MS - Date.now())) + 1);
  }

  private keepWaiting(next: AllWaiting): void {
    this.waiting = next;
    const inSession = (part: Part) => this.headsIn === 'session' && (part === 'sort' || filterColumn(part) !== null);
    this.stores = true;
    for (const which of ['local', 'session'] as const) {
      const mine = Object.entries(next).flatMap(([id, { view, changes }]) => {
        const here = Object.entries(changes).filter(([part]) => inSession(part) === (which === 'session'));
        return here.length === 0 ? [] : [[id, { view, changes: Object.fromEntries(here) }] as const];
      });
      try {
        const store = storageOf(which);
        if (mine.length === 0) store?.removeItem(STORE_PREFIX + this.key);
        else if (store === null) this.stores = false;
        else store.setItem(STORE_PREFIX + this.key, JSON.stringify(Object.fromEntries(mine)));
      } catch {
        this.stores = false;
      }
    }
  }

  state({ id, kept }: TableView): ViewState {
    return { kept, changes: this.waiting[id]?.changes ?? NO_CHANGES };
  }

  /** The one way a view's state moves. */
  private move(id: string, next: (state: ViewState) => ViewState): void {
    const view = this.views?.find((v) => v.id === id);
    if (view === undefined) return;
    this.look();
    const { kept, changes } = next(this.state(view));
    const { [id]: _, ...rest } = this.waiting;
    const now = { ...view, kept };
    if (!same(kept, view.kept)) this.views = (this.views ?? []).map((v) => (v.id === id ? now : v));
    const none = Object.keys(changes).length === 0;
    this.keepWaiting(none ? rest : { ...rest, [id]: { view: now, changes } });
    if (none) this.settle(id);
    this.say();
  }
  /** What a save changed, for the way back. A part sent once more as it was is no change. */
  private step(id: string, went: Changes): void {
    const real = Object.entries(went).filter(([, { is, was }]) => !same(is, was));
    if (real.length > 0) this.steps = [...this.steps, { id, went: Object.fromEntries(real) }];
  }
  private settle(id: string): void {
    this.due.delete(id);
    const { [id]: _, ...failed } = this.failed;
    this.failed = failed;
  }

  // --- what the person does ---------------------------------------------------------------------------------

  /** I change parts of a view. `was`: what each was, where that is not what the view holds (an undo). */
  put(id: string, parts: readonly (readonly [part: Part, is: unknown, was?: unknown])[]): void {
    if (parts.length === 0) return;
    this.puts += 1;
    this.due.add(id);
    this.move(id, (state) => parts.reduce((s, [part, is, was]) => put(s, part, is, was), state));
  }

  drop(id: string, may: May): void {
    this.due.add(id);
    this.move(id, (state) => drop(state, may));
    // A save whose end nobody knows may still have arrived: the list tells.
    if (this.flying === 0) void this.read();
  }

  /** Mine goes over the view as I was shown it. */
  take(id: string, seen: Kept, may: May): Promise<boolean> {
    this.due.add(id);
    this.move(id, (state) => take(state, seen, may));
    return this.save(id, may);
  }

  /** The view takes in what of mine may go, after every save before it. True: nothing of it waits any more. */
  save(id: string, may: May, undoable = true): Promise<boolean> {
    return this.inTurn(async () => {
      for (let i = 0; i < SAVE_TRIES; i += 1) {
        const view = this.views?.find((v) => v.id === id);
        if (view === undefined) return false;
        const state = this.state(view);
        const name = saveName();
        const out = send(state, may, name);
        if (out === null) return going(state, may).length === 0;
        const parts = Object.keys(out.went);
        this.move(id, () => out.state);
        const answer = await this.call('update_saved_view', { viewId: id, patch: out.patch, expected: out.expected }, name);
        if (!('error' in answer)) {
          this.move(id, (s) => told(s, answer.kept, [name], parts));
          this.meta(answer);
          if (undoable) this.step(id, out.went);
          // This save carried what an earlier one without an answer held: one change, one step back.
          this.unsure = this.unsure.filter((u) => u.id !== id);
          this.fail(id, null);
          // TILL answers again: what became of a save before this one that got no answer?
          if (this.over.length > 0) void this.read();
          return true;
        }
        const now = (answer as { savedView?: Record<string, unknown> }).savedView;
        if (answer.error === 'not_found') this.gone(id);
        else if (answer.error === 'view_changed_since' && now !== undefined) {
          // Another part than mine: mine goes again. The same part: `clashes` says so.
          this.move(id, (s) => told(s, viewOf(now).kept, [name], parts));
          continue;
        } else {
          this.over = [...this.over, name];
          if (LOST.includes(answer.error)) {
            this.unsure = [...this.unsure, { id, went: out.went, err: answer, undoable }];
            this.fail(id, { ok: false, error: 'view_unanswered' } as Err);
            await this.read();
          } else {
            this.fail(id, answer);
            void this.read();
          }
        }
        return false;
      }
      this.fail(id, { ok: false, error: 'view_changed_since' } as Err);
      return false;
    });
  }

  /** Takes back what this window's last save of a view changed. Where somebody changed the same part since, the page asks. */
  async undo(id: string, may: May): Promise<void> {
    // What the view has not taken in yet is the last change: it goes in, and out again.
    if (!(await this.save(id, may))) return;
    const step = [...this.steps].reverse().find((s) => s.id === id);
    if (step === undefined) return;
    this.steps = this.steps.filter((s) => s !== step);
    this.put(id, Object.entries(step.went).map(([part, { is, was }]) => [part, was, is]));
    await this.save(id, (part, is) => step.went[part] !== undefined || may(part, is), false);
  }

  /** The name, who has it, what opens first: an act of its own, which sends and takes in nothing of the look. `was`: the name it was given over. */
  act(id: string, patch: { name?: string; shared?: boolean; isDefault?: boolean }, was?: string): Promise<Err | null> {
    return this.inTurn(async () => {
      const answer = await this.call('update_saved_view', { viewId: id, patch, ...(was === undefined ? {} : { expected: { name: was } }) });
      if (!('error' in answer)) this.meta(answer);
      else if (answer.error === 'not_found') this.gone(id);
      else if (answer.error === 'view_changed_since') {
        const now = (answer as { savedView?: Record<string, unknown> }).savedView;
        if (now !== undefined) this.meta(viewOf(now));
        return answer;
      } else
        return this.unlessDone(answer, () => {
          const { name, shared, first } = this.views?.find((v) => v.id === id) ?? {};
          return same({ name, shared, isDefault: first, ...patch }, { name, shared, isDefault: first });
        });
      return null;
    });
  }

  /** What went wrong. Where the answer is lost the list is read before anybody says so: null, the engine did it after all. */
  private async unlessDone(answer: Err, done: () => boolean): Promise<Err | null> {
    if (!LOST.includes(answer.error)) {
      // A name this screen does not know: the list is older than what the engine holds.
      if (answer.error === 'view_name_taken') void this.read();
      return answer;
    }
    this.unread = true;
    if (!(await this.read())) return { ok: false, error: 'view_unanswered' };
    return done() ? null : answer;
  }

  async create(view: Omit<TableView, 'id'>): Promise<TableView | Err> {
    const { name, shared, first, kept } = view;
    const before = this.views ?? [];
    const answer = await this.call('create_saved_view', { ...this.input, name, shared, isDefault: first, ...kept });
    if ('error' in answer) {
      const made = () => this.views?.find((v) => v.name === name && v.shared === shared && !before.some((b) => b.id === v.id));
      return (await this.unlessDone(answer, () => made() !== undefined)) ?? (made() as TableView);
    }
    this.views = [...(this.views ?? []), answer];
    this.meta(answer);
    return answer;
  }

  remove(id: string): Promise<Err | null> {
    return this.inTurn(async () => {
      const view = this.views?.find((v) => v.id === id);
      if (view === undefined) return null;
      const answer = await this.call('delete_saved_view', { viewId: id });
      const wrong = 'error' in answer && answer.error !== 'not_found' ? await this.unlessDone(answer, () => !(this.views ?? []).some((v) => v.id === id)) : null;
      if (wrong !== null) return wrong;
      // What comes back is what the engine held, with what waited over it on this screen.
      this.byMe = id;
      this.gone(id, 'error' in answer ? view : answer);
      this.forget(id);
      return null;
    });
  }

  /**
   * The view that can be had back: the one removed last, else one that somebody removed while a change of mine waited over it.
   * `waits`: that change is kept until the person says. `mine`: this person removed it.
   */
  get removed(): (Waiting & { waits: boolean; mine: boolean }) | null {
    if (this.taken !== null) return { ...this.taken, waits: this.waiting[this.taken.view.id] !== undefined, mine: this.taken.view.id === this.byMe };
    const orphan = this.listed ? Object.values(this.waiting).find((w) => !(this.views ?? []).some((v) => v.id === w.view.id)) : undefined;
    return orphan === undefined ? null : { ...orphan, waits: true, mine: false };
  }

  async restore(mayShare: boolean): Promise<TableView | Err | null> {
    const back = this.removed;
    if (back === null) return null;
    const { view, changes } = back;
    const shared = view.shared && mayShare;
    const made = await this.create({ ...view, shared, first: view.first && shared === view.shared });
    if ('error' in made) return made;
    this.due.add(made.id);
    this.move(made.id, () => told({ kept: view.kept, changes }, made.kept, allSent(changes)));
    this.setAside(view.id);
    return made;
  }

  /** The offer to have a view back is not taken. */
  setAside(id: string): void {
    this.taken = null;
    this.forget(id);
    this.say();
  }

  private forget(id: string): void {
    const { [id]: _, ...rest } = this.waiting;
    this.keepWaiting(rest);
    this.settle(id);
  }

  // --- the engine -------------------------------------------------------------------------------------------

  private inTurn<T>(run: () => Promise<T>): Promise<T> {
    const next = this.turn.then(run, run);
    this.turn = next.catch(() => undefined);
    return next;
  }

  private async call(verb: string, input: Record<string, unknown>, idempotencyKey: string = crypto.randomUUID()): Promise<TableView | Err> {
    this.writes += 1;
    this.flying += 1;
    const asked = this.client.call(verb, { workspaceId: this.input.workspaceId, ...input, idempotencyKey });
    this.last = Promise.allSettled([this.last, asked]);
    const { body } = await asked;
    this.flying -= 1;
    this.writes += 1;
    return isErr(body) ? body : viewOf((body as { savedView?: Record<string, unknown> }).savedView ?? {});
  }

  private fail(id: string, err: Err | null): void {
    const { [id]: _, ...rest } = this.failed;
    this.failed = err === null ? rest : { ...rest, [id]: err };
    this.say();
  }

  private meta({ id, name, shared, first }: TableView): void {
    this.views = (this.views ?? []).map((v) => (v.id === id ? { ...v, name, shared, first } : first && v.shared === shared ? { ...v, first: false } : v));
    this.say();
  }

  /** The view is not there any more. What waited over it stays. */
  private gone(id: string, held = this.views?.find((v) => v.id === id)): void {
    if (held !== undefined) this.taken = { view: { ...held, id }, changes: this.waiting[id]?.changes ?? NO_CHANGES };
    this.views = (this.views ?? []).filter((v) => v.id !== id);
    this.say();
  }

  /** The list as the engine has it; one read while something was written is read again. False: it could not be read. */
  async read(): Promise<boolean> {
    const from = this.writes;
    const asked = Date.now();
    const { body } = await this.client.call('list_saved_views', { ...this.input });
    if (this.flying > 0) await this.last;
    if (this.writes !== from) return this.read();
    if (isErr(body)) {
      // A list whose views cannot be read shows itself as the page brings it.
      this.views ??= [];
      this.say();
      const waits = this.over.length > 0 || this.unread || Object.values(this.waiting).some((w) => allSent(w.changes).length > 0);
      if (waits && LOST.includes(body.error) && this.listeners.size > 0) {
        clearTimeout(this.again);
        this.again = setTimeout(() => void this.read(), AGAIN_MS[Math.min(this.tries, AGAIN_MS.length - 1)]);
        this.tries += 1;
      }
      return false;
    }
    const views = ((body as { savedViews?: Record<string, unknown>[] }).savedViews ?? []).map(viewOf);
    this.look();
    clearTimeout(this.again);
    this.tries = 0;
    this.unread = false;
    // Another window's save has its end too once its time is over: that window may be closed.
    const sent = Object.values(this.waiting).flatMap((w) => allSent(w.changes));
    const over = [...this.over, ...sent.filter((save) => leftAt(save) <= asked - SAVE_LIFE_MS || leftAt(save) > asked + SAVE_LIFE_MS)];
    const next = Object.entries(this.waiting).flatMap(([id, w]) => {
      const view = views.find((v) => v.id === id);
      // What another window has on its way stays: the list may be older than its save.
      const changes = view === undefined ? w.changes : told({ kept: w.view.kept, changes: w.changes }, view.kept, over).changes;
      if (Object.keys(changes).length > 0) return [[id, { view: view ?? w.view, changes }] as const];
      this.settle(id);
      return [];
    });
    this.views = views;
    this.listed = true;
    this.over = [];
    this.keepWaiting(Object.fromEntries(next));
    for (const { id, went, err, undoable } of this.unsure) {
      const kept = views.find((v) => v.id === id)?.kept;
      const took = kept !== undefined && Object.entries(went).every(([part, { is }]) => same(is, partOf(kept, part)));
      if (took && undoable) this.step(id, went);
      const { [id]: said, ...failed } = this.failed;
      if (said?.error === 'view_unanswered') this.failed = took ? failed : { ...failed, [id]: err };
    }
    this.unsure = [];
    this.endLater();
    this.say();
    return true;
  }
}

const shelves = new WeakMap<TillClient, Map<string, ViewShelf>>();

/** The one shelf of a table in this window. */
export function shelfOf(client: TillClient, input: { workspaceId: string; entityKind: string; tableId: string }, person: string): ViewShelf {
  const all = shelves.get(client) ?? new Map<string, ViewShelf>();
  shelves.set(client, all);
  const key = `${input.workspaceId}/${input.tableId}/${person}`;
  const shelf = all.get(key) ?? new ViewShelf(client, input, key);
  all.set(key, shelf);
  return shelf;
}
