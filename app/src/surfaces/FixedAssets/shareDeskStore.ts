/**
 * The desk of the cost centre shares with its hands: ONE per company, held above the screens (the store paper, «Who
 * owns the desk», C2). It hands events to the pure `step`, sends what comes out to the book and hands the answers back.
 * Nothing here decides what is stored; that is `shareDesk.ts`.
 */
import { useEffect, useSyncExternalStore } from 'react';

import { isErr, type Result, type TillClient } from '../../lib/client';
import { parseShares, type Share, type SharesAnswer } from './costCenterShares';
import { alive, newDesk, step, type Book, type Desk, type Event, type Send, type ViewKind } from './shareDesk';

/** What the table's read answers: the row of every asset and whatever else the screen draws from that answer. */
export interface TableRead {
  books: Record<string, Book>;
  whole: unknown;
}

export type Said = Extract<Send, { t: 'say' }>;

/** The words of the desk: a screen that is open lends its language and its toast. */
export interface Voice {
  said: (say: Said, undo: () => Promise<boolean>) => void;
}

export class DeskStore {
  desk: Desk = newDesk(crypto.randomUUID());
  /** The table's whole answer for the day it shows, kept with the books it came with. */
  wholes: Record<string, unknown> = {};
  /** The numbers of the assets the screens showed, for the words of a toast. */
  numbers = new Map<string, string>();
  /** The screens that are open, the newest last: it speaks. One that closes leaves the word to the others. */
  private voices: Voice[] = [];
  /** What the desk said while no screen was open: the next screen says it (check 1 of the rebuild, finding 5). */
  private unsaid: Extract<Send, { t: 'say' }>[] = [];
  private listeners = new Set<() => void>();
  private undos = new Map<number, (ok: boolean) => void>();
  private tableParser: ((body: unknown) => TableRead | null) | null = null;

  constructor(
    readonly client: TillClient,
    private workspaceId: string,
  ) {}

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  snapshot = (): Desk => this.desk;

  /** How the table reads the answer of `asset_cost_center_key`. */
  readsTableWith(parser: (body: unknown) => TableRead | null): void {
    this.tableParser = parser;
  }

  /** A screen lends the desk its language and its toast; it first says what nobody heard. */
  speakThrough(voice: Voice): () => void {
    this.voices = [...this.voices, voice];
    const waiting = this.unsaid;
    this.unsaid = [];
    for (const s of waiting) this.say(s);
    return () => {
      this.voices = this.voices.filter((v) => v !== voice);
    };
  }
  private say(s: Extract<Send, { t: 'say' }>): void {
    const voice = this.voices[this.voices.length - 1];
    if (voice === undefined) {
      this.unsaid.push(s);
      return;
    }
    voice.said(s, () => (s.record === null ? Promise.resolve(false) : this.undo(s.record)));
  }

  dispatch(event: Event): void {
    const out = step(this.desk, event);
    this.desk = out.desk;
    for (const fn of this.listeners) fn();
    for (const s of out.send) this.run(s);
  }

  open(view: string, kind: ViewKind, asset: string | null, day: string, free?: string): void {
    // A screen that opens draws nothing of the one that stood there before.
    this.wholes = Object.fromEntries(Object.entries(this.wholes).filter(([id]) => id !== view && this.desk.views[id] !== undefined));
    this.dispatch({ e: 'open', view, kind, asset, day, ...(free === undefined ? {} : { free }) });
  }

  /** «Rückgängig» of one store: true once the book took it back and was read again. */
  undo(record: number): Promise<boolean> {
    this.dispatch({ e: 'undo', record });
    const act = [...this.desk.queue, ...(this.desk.out === null ? [] : [this.desk.out.act])].find((a) => a.kind === 'undo' && a.record === record);
    if (act === undefined || this.undos.has(act.id)) return Promise.resolve(false);
    return new Promise((resolve) => this.undos.set(act.id, resolve));
  }

  private run(s: Send): void {
    if (s.t === 'say') {
      this.say(s);
      return;
    }
    if (s.t === 'done') {
      this.undos.get(s.act)?.(s.ok);
      this.undos.delete(s.act);
      return;
    }
    if (s.t === 'write') return void this.write(s);
    if (s.t === 'read') return void this.read(s);
    if (s.t === 'list') return void this.list(s);
    void this.amount(s);
  }

  private async call(tool: string, args: Record<string, unknown>): Promise<Result> {
    try {
      return (await this.client.call(tool, { workspaceId: this.workspaceId, ...args })).body as Result;
    } catch (cause) {
      return { ok: false, error: 'transport_error', detail: String(cause) } as Result;
    }
  }

  private async write(s: Extract<Send, { t: 'write' }>): Promise<void> {
    const body = await this.call('asset_cost_center_shares_set', {
      assetId: s.asset,
      validFrom: s.day,
      // Whether one line gives the shares up is the desk's word, from the book it read just before this write.
      shares: s.giveUp ? [] : writeForm(s.shares),
      idempotencyKey: s.key,
    });
    if (!isErr(body)) return this.dispatch({ e: 'wrote', n: s.n, end: 'ok', text: null });
    // No answer is not a refusal: the read after it says whether the book took the write (S4).
    if (body.error === 'transport_error') return this.dispatch({ e: 'wrote', n: s.n, end: 'lost', text: null });
    this.dispatch({ e: 'wrote', n: s.n, end: 'refused', text: body.error });
  }

  private async read(s: Extract<Send, { t: 'read' }>): Promise<void> {
    if (s.kind === 'editor' && s.asset !== null) {
      const answer = await this.listOf(s.asset);
      this.dispatch({ e: 'read', n: s.n, ok: answer !== null, day: s.day, books: answer === null ? {} : { [s.asset]: { kind: 'list', answer } } });
      return;
    }
    const body = await this.call('asset_cost_center_key', { on: s.day });
    const parsed = isErr(body) || this.tableParser === null ? null : this.tableParser(body);
    // The whole answer and its rows change in one step.
    // It belongs to the view the desk still expects this answer for, under the name that view has now.
    const out = this.desk.out;
    const mine = out === null ? undefined : (out.reads[s.n] ?? (out.n === s.n && out.phase === 'pre' ? out.act.view : undefined));
    if (parsed !== null && mine !== undefined) this.wholes = { ...this.wholes, [mine]: parsed.whole };
    this.dispatch({ e: 'read', n: s.n, ok: parsed !== null, day: s.day, books: parsed?.books ?? {} });
  }

  private async listOf(asset: string): Promise<SharesAnswer | null> {
    const body = await this.call('asset_cost_center_shares_list', { assetId: asset });
    return isErr(body) ? null : parseShares(body);
  }

  private async list(s: Extract<Send, { t: 'list' }>): Promise<void> {
    const answer = await this.listOf(s.asset);
    this.dispatch({ e: 'listed', n: s.n, ok: answer !== null, answer });
  }

  private async amount(s: Extract<Send, { t: 'amount' }>): Promise<void> {
    const body = await this.call('asset_cost_center_key', { on: s.day, assetId: s.asset });
    const row = isErr(body) ? undefined : (body as { assets?: { shares?: { costCenterId?: string | null; percent?: number }[]; parts?: { costCenterId?: string | null; amountRappen?: number }[] }[] }).assets?.[0];
    if (row === undefined || !Array.isArray(row.shares)) return this.dispatch({ e: 'amount', n: s.n, ok: false, shares: [], amounts: null });
    const shares: Share[] = row.shares.map((r) => ({ costCenterId: r.costCenterId ?? null, bp: Math.round((r.percent ?? 0) * 100) }));
    // Only the book's own figures: a part without an amount shows none, never 0.00.
    const amounts = new Map((row.parts ?? []).flatMap((p): [string | null, number][] => (typeof p.amountRappen === 'number' ? [[p.costCenterId ?? null, p.amountRappen]] : [])));
    this.dispatch({ e: 'amount', n: s.n, ok: true, shares, amounts });
  }
}

/** The shares as the verb takes them. */
export function writeForm(shares: readonly Share[]): { costCenterId: string | null; percent: number }[] {
  return shares.map((r) => ({ costCenterId: r.costCenterId, percent: r.bp / 100 }));
}

const stores = new WeakMap<TillClient, Map<string, DeskStore>>();

/**
 * The one desk of this company. It stays when another company is shown, so what it could not say yet is said when the
 * person comes back; what waited on it is dropped as soon as a screen of the other company opens (C2, `leaveOthers`).
 */
export function deskOf(client: TillClient, workspaceId: string): DeskStore {
  let mine = stores.get(client);
  if (mine === undefined) {
    mine = new Map();
    stores.set(client, mine);
  }
  let store = mine.get(workspaceId);
  if (store === undefined) {
    store = new DeskStore(client, workspaceId);
    mine.set(workspaceId, store);
  }
  return store;
}

/** C2: a screen of this company is shown, so what waits on the desks of the others is not sent. */
function leaveOthers(store: DeskStore): void {
  for (const other of stores.get(store.client)?.values() ?? []) if (other !== store) other.dispatch({ e: 'end' });
}

/** The desk as a screen draws it: every change of it draws the screen again. */
export function useDesk(store: DeskStore): Desk {
  return useSyncExternalStore(store.subscribe, store.snapshot);
}

/** A screen is a view of the desk while it is shown. */
export function useDeskView(store: DeskStore, view: string, kind: ViewKind, asset: string | null, day: string | null, free?: string): void {
  const ready = day !== null;
  useEffect(() => {
    if (!ready || day === null) return undefined;
    leaveOthers(store);
    store.open(view, kind, asset, day, free);
    return () => store.dispatch({ e: 'close', view });
    // The view opens once per screen; its day then moves by acts of the person.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, view, kind, asset, ready]);
}

/** The asset whose store the «Rückgängig» under `el` takes back, while it can and when that store is of this desk. */
export function undoOf(store: DeskStore, el: Element): string | null {
  const [desk, record] = (el.closest('[data-undo-mark]')?.getAttribute('data-undo-mark') ?? '').split('|');
  if (desk !== store.desk.id) return null;
  const rec = store.desk.records.find((r) => r.id === Number(record));
  return rec !== undefined && alive(store.desk, rec.id) ? rec.asset : null;
}
