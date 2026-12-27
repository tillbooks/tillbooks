/**
 * THE DESK OF ONE RECORD: every write of its page goes over it, and every figure of the page is read for its version. Only the
 * desk hands out the way to write (`Write`), so nothing gets past it: `test-support/deskWrites.mjs` finds who tries. It lives
 * above the page, as long as the app, so leaving a tab, a form or the record loses neither a running act nor how it ended.
 * It knows nothing about what the record is: `deskOf(client, { book, kind, id })`.
 *
 *   1. One act at a time (`run`); a second click meanwhile does nothing. What the page must still do itself is queued. A field
 *      or a switch rests nothing (`beside`); everything else here holds for it too.
 *   2. Every end raises the version: stored, refused, lost, thrown, undone.
 *   3. The order of an end: the answer, the version, the open page reads its figures and draws them, then the act ends and is
 *      said. So a form that goes with the figures it changed is gone when it is asked for.
 *   4. Every end has words. A refusal stands under its form; when that is gone, it stands on the line, by the act's name.
 *   5. An act that adds something names its question: after a lost answer the same question goes out under the same key.
 *   6. Writes of one `order` go one after the other, each with its second try: a newer value never goes before an older one.
 *   7. A value typed (`put`) stands on the page at once and goes with what its writer saw (`typed.ts`), as `expected`: when something
 *      else stands there by then the engine refuses it (`value_changed`), and nobody overwrites what they did not see.
 */
import type { Err } from './client';
import { Typed, type Seen, type Values } from './typed';

type Body = Record<string, unknown>;
/** The app, as far as a desk needs it: who asks the engine. */
export interface App {
  call: (verb: string, input: Record<string, unknown>) => Promise<{ body: unknown }>;
}
declare const FROM_THE_DESK: unique symbol;
/** Writes in the desk's book and answers the body or the refusal. No other function is one: the mark is not exported. */
export type Write = ((verb: string, input: Record<string, unknown>) => Promise<Body | Err>) & { readonly [FROM_THE_DESK]: true };
export interface Writes {
  /** Once. Whoever needs to know what became of a lost answer finds it out. */
  write: Write;
  /** A lost answer is asked for once more: for what brings its `idempotencyKey`, or `expected`, which holds a second time too. */
  send: Write;
}

/** The step back: a write like any other. */
export type Undo = (with_: Writes) => Promise<Err | null>;
/** Something the page says at its foot, with the step back where there is one. */
export interface Line {
  id: number;
  text: string;
  /** When its act ended. */
  at: number;
  undo?: Undo;
  other?: Other;
  /** The step back was refused. */
  refused?: Err;
  /** Why something did not happen: it stays until it is closed. */
  bad: boolean;
  why: (e: Err) => string;
}
/** The same thing meant another way («from today only»), said beside the step back: an act of its own, which ends this line. */
export interface Other {
  word: string;
  act: Act;
}
/** What an act says when it is done. `bad`: something the person has to see to; it stays until it is closed. */
export interface Say {
  text: string;
  undo?: Undo;
  other?: Other;
  bad?: true;
}
/** How an act ended: done, with what to say; refused; or `stays`, its form is not finished (a second look, or an older act was settled instead: `left` says what did not happen when the form is gone by then). */
export type End = { done: Say | null; stays?: true; left?: string } | { refused: Err } | { stays: true };
export interface Act {
  /** Its name, for the line: what was asked, and of what. */
  name: string;
  why: (e: Err) => string;
  /** Its form is still there. Asked when something is to be said, and by the act itself. */
  stands?: () => boolean;
  /** For an act that adds something: `question` is all it sends, `scope` what makes an older one out of date. */
  once?: { scope: string; question: unknown };
  /** What it must not overtake: the acts of the same order that were asked before it. */
  order?: string;
  act: (with_: Writes & { key: string; stands: () => boolean }) => Promise<End>;
}
/** Values typed on one part of the record. */
export interface Put {
  name: string;
  why: (e: Err) => string;
  stands?: () => boolean;
  values: Values;
  seen: Seen;
  /** Stores them; answers why not, or null. `expected` goes with the write. */
  store: (with_: Writes & { key: string; expected: Values }) => Promise<Err | null>;
}
/** The order of everything that changes the record itself. */
export const RECORD = 'record';
export interface Now {
  /** An act runs: every other one rests. */
  busy: boolean;
  version: number;
  line: Line | null;
}

/** A read that takes longer is not waited for. */
const READ_MS = 10_000;
const AGAIN_MS = 400;
export const wasLost = (e: Err): boolean => e.error === 'transport_error' || e.error === 'unsure';
/** Without an answer, what the page shows now is the answer, if it could be read again. */
const plain = (e: Err, read: boolean): Err => (wasLost(e) ? { ok: false, error: read ? 'read_again' : 'unsure' } : e);
/** Asked again it may be answered. */
const again = (e: Err): boolean => wasLost(e) || e.retryable === true;

let ids = 0;

export class Desk {
  private state: Now = { busy: false, version: 0, line: null };
  private readonly heard = new Set<() => void>();
  private readonly readers = new Map<object, { read: (version: number) => Promise<boolean>; gone: Promise<boolean> }>();
  private readonly waiting: Act[] = [];
  private lines: Line[] = [];
  private readonly drawn = new Set<number>();
  private readonly kept = new Map<string, { question: string; key: string }>();
  private readonly orders = new Map<string, Promise<unknown>>();
  /** What an act left open and the next one of its kind must look at first. */
  readonly open = new Map<string, unknown>();
  private readonly writes: Writes;
  readonly typed = new Typed();

  constructor(app: App, book: string) {
    const write = (async (verb, input) => (await app.call(verb, { workspaceId: book, ...input })).body as Body | Err) as Write;
    const send = (async (verb, input) => {
      const first = await write(verb, input);
      if ((first as Err).error !== 'transport_error') return first;
      await new Promise((r) => setTimeout(r, AGAIN_MS));
      return write(verb, input);
    }) as Write;
    this.writes = { write, send };
  }

  now = (): Now => this.state;
  subscribe = (hear: () => void): (() => void) => {
    this.heard.add(hear);
    return () => this.heard.delete(hear);
  };
  private set(to: Partial<Now>): void {
    this.state = { ...this.state, ...to, line: this.lines[0] ?? null };
    for (const hear of [...this.heard]) hear();
  }

  /** Reads its figures again at each version; answers whether they came. The way out lets go of whoever waits for it. */
  reads(read: (version: number) => Promise<boolean>): () => void {
    const who = {};
    let leave: () => void = () => undefined;
    const gone = new Promise<boolean>((r) => (leave = () => r(true)));
    this.readers.set(who, { read, gone });
    return () => {
      this.readers.delete(who);
      leave();
    };
  }
  /** What the page shows may be older than the books. Answers whether it could be read again. */
  async raise(): Promise<boolean> {
    const stored = this.typed.stored();
    this.set({ version: this.state.version + 1 });
    const { version } = this.state;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), READ_MS)));
    const all = await Promise.all([...this.readers.values()].map(({ read, gone }) => Promise.race([read(version), gone, late])));
    clearTimeout(timer);
    const read = all.every(Boolean);
    if (read) this.typed.read(stored);
    return read;
  }

  /** Answers how it ended; null when another act runs. */
  run(act: Act): Promise<End | null> {
    return this.state.busy ? Promise.resolve(null) : this.carry(act, true);
  }
  /** What nobody clicked for, like closing a count that was left: it waits for its turn. */
  queue(act: Act): void {
    if (this.state.busy) this.waiting.push(act);
    else void this.carry(act, false);
  }
  /** An act that rests nothing: a field, a switch, an archive. Several run at once, and none is dropped. */
  beside(act: Act): Promise<End> {
    return this.does(act, null);
  }
  /** Values typed: on the page at once, stored in their order. `stood` is what they took the place of. */
  async put({ values, seen, store, ...act }: Put): Promise<{ refused: Err | null; stood: Values }> {
    const way = this.typed.enter(seen.part, values);
    this.set({});
    let stood: Values = seen.values;
    const end = await this.beside({
      ...act,
      order: RECORD,
      act: async ({ key, write, send }) => {
        stood = this.typed.stood(seen);
        const refused = await store({ key, write, send, expected: stood }).catch((): Err => ({ ok: false, error: 'unsure' }));
        this.typed.end(way, refused === null ? null : stood);
        return refused === null ? { done: null } : { refused };
      },
    });
    return { refused: 'refused' in end ? end.refused : null, stood };
  }
  private async carry(act: Act, clicked: boolean): Promise<End> {
    const before = clicked ? ids : null;
    this.set({ busy: true });
    const end = await this.does(act, before);
    this.set({ busy: false });
    this.next();
    return end;
  }
  /** `before`: the newest line when somebody clicked for this; null when what it says must not cover a refusal. */
  private async does(act: Act, before: number | null): Promise<End> {
    const stands = act.stands ?? (() => true);
    let end = await this.inOrder(act.order, async () => {
      const key = this.keyOf(act);
      let its: End;
      try {
        its = await act.act({ key, stands, ...this.writes });
      } catch {
        its = { refused: { ok: false, error: 'unsure' } };
      }
      this.settle(act, key, its);
      return its;
    });
    const read = await this.raise();
    if ('refused' in end) {
      const why = plain(end.refused, read);
      if (!stands()) this.say({ text: `${act.name}: ${act.why(why)}`, bad: true, why: act.why }, before);
      // `unsure` is the act's own word: the next try finds out.
      if (end.refused.error === 'transport_error') end = { refused: why };
    } else if ('done' in end) {
      if (end.done !== null) this.say({ bad: false, ...end.done, why: act.why }, before);
      if (end.left !== undefined && !stands()) this.say({ text: `${act.name}: ${end.left}`, bad: true, why: act.why }, null);
    }
    this.set({});
    return end;
  }
  private inOrder<T>(order: string | undefined, go: () => Promise<T>): Promise<T> {
    if (order === undefined) return go();
    const before = this.orders.get(order);
    const mine = before === undefined ? go() : before.then(go);
    this.orders.set(order, mine);
    void mine.finally(() => {
      if (this.orders.get(order) === mine) this.orders.delete(order);
    });
    return mine;
  }
  private next(): void {
    const act = this.state.busy ? undefined : this.waiting.shift();
    if (act !== undefined) void this.carry(act, false);
  }

  private keyOf({ once }: Act): string {
    const held = once === undefined ? undefined : this.kept.get(once.scope);
    return held !== undefined && held.question === JSON.stringify(once?.question) ? held.key : crypto.randomUUID();
  }
  private settle({ once }: Act, key: string, end: End): void {
    if (once === undefined) return;
    if ('refused' in end && wasLost(end.refused)) this.kept.set(once.scope, { question: JSON.stringify(once.question), key });
    else if (!('refused' in end) || this.kept.get(once.scope)?.key === key) this.kept.delete(once.scope);
  }

  /** Something nobody asked for right now, behind what was not read yet. */
  tell(line: { text: string; bad: boolean; undo?: Undo; why?: (e: Err) => string }): void {
    this.say({ why: (e) => e.error, ...line }, null);
    this.set({});
  }
  private say(line: Omit<Line, 'id' | 'at'>, before: number | null): void {
    const mine: Line = { ...line, id: (ids += 1), at: Date.now() };
    const first = this.lines[0];
    if (first === undefined) this.lines = [mine];
    // A refusal is read before something nobody clicked for comes over it. What nobody saw yet, or what the act itself said on
    // its way, is said first.
    else if (!this.drawn.has(first.id) || (before === null ? first.bad : first.id > before)) this.lines = [...this.lines, mine];
    else this.lines = [mine, ...this.lines.slice(1)];
  }
  /** The line stands on the screen. */
  seen(id: number): void {
    this.drawn.add(id);
  }
  close(id: number): void {
    this.lines = this.lines.filter((l) => l.id !== id);
    this.set({});
  }
  /** Takes back what this line says. Answers whether it went through; null when another act runs. */
  async back(id: number): Promise<boolean | null> {
    const line = this.lines.find((l) => l.id === id);
    if (this.state.busy || line?.undo === undefined) return null;
    this.set({ busy: true });
    let refused: Err | null;
    try {
      refused = await line.undo(this.writes);
    } catch {
      refused = { ok: false, error: 'transport_error' };
    }
    const read = await this.raise();
    const { undo, other: _other, ...rest } = line;
    if (refused === null) this.lines = this.lines.filter((l) => l.id !== id);
    else {
      const left: Line = { ...rest, refused: plain(refused, read), bad: true, ...(again(refused) ? { undo } : {}) };
      // Said even when somebody closed the line meanwhile.
      this.lines = this.lines.some((l) => l.id === id) ? this.lines.map((l) => (l.id === id ? left : l)) : [left, ...this.lines];
    }
    this.set({ busy: false });
    this.next();
    return refused === null;
  }
}

const rooms = new WeakMap<App, Map<string, Desk>>();
/** The desk of one record of one book. `app` is what lives as long as the app: the client. */
export function deskOf(app: App, { book, kind, id }: { book: string; kind: string; id: string }): Desk {
  const room = rooms.get(app) ?? new Map<string, Desk>();
  rooms.set(app, room);
  const name = JSON.stringify([book, kind, id]);
  const desk = room.get(name) ?? new Desk(app, book);
  room.set(name, desk);
  return desk;
}
