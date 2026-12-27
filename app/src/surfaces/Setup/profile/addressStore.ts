/**
 * One state of the address per company, beside the pages: a change of tab, page or company takes nothing away. It sends what
 * `addressDraft.ts` says and hands it the answer; the page and the line at the foot of every page draw it.
 */
import { useSyncExternalStore } from 'react';

import { isErr, type TillClient } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import { START, step, bookOf, waits, type AddressEvent, type AddressState, type AddressValues, type Held, type Outcome, type Said, type Sent } from './addressDraft';

/** No answer, or one nobody could read: it may have been stored. */
const LOST: readonly string[] = ['transport_error', 'store_busy', 'unexpected_error'];

/** Events come one after the other; two in the same millisecond do too. */
let moment = 0;
export const now = (): number => (moment += 1);

type Unstamped<E> = E extends { now: number } ? Omit<E, 'now'> : E;

function outcomeOf(body: unknown): Outcome {
  const b = body as Record<string, unknown> & { ok: boolean; error?: string };
  if (!isErr(b as never)) return { kind: 'stored', version: String(b.addressVersion ?? '') };
  if (LOST.includes(b.error ?? '')) return { kind: 'lost' };
  if (b.error === 'address_changed_since') {
    return { kind: 'moved', book: bookOf(b.current) };
  }
  return { kind: 'refused', said: b as Said };
}

export class AddressStore {
  private readonly states = new Map<string, AddressState>();
  private readonly names = new Map<string, string>();
  private readonly draws = new Set<() => void>();
  private readonly hears = new Set<(workspaceId: string, stored: AddressValues | null) => void>();
  /** The company whose address stands on the page in front, or null. */
  private inFront: string | null = null;
  private lost: readonly { workspaceId: string }[] = [];

  constructor(private readonly client: TillClient) {}

  readonly of = (workspaceId: string): AddressState => this.states.get(workspaceId) ?? START;

  dispatch(workspaceId: string, event: Unstamped<AddressEvent>): void {
    const was = this.of(workspaceId);
    const { state, send, reread } = step(was, { now: now(), ...event } as AddressEvent);
    if (state !== was) {
      this.states.set(workspaceId, state);
      this.draw();
    }
    if (send !== null) void this.send(workspaceId, send);
    if (reread) this.hears.forEach((hear) => hear(workspaceId, null));
  }

  private async send(workspaceId: string, sent: Sent): Promise<void> {
    let outcome: Outcome;
    try {
      outcome = outcomeOf((await this.client.call('set_creditor_profile', { workspaceId, address: sent.values, seen: sent.seen })).body);
    } catch {
      outcome = { kind: 'lost' };
    }
    this.dispatch(workspaceId, { type: 'answer', sent, outcome });
    if (outcome.kind === 'stored') {
      // One that is replaced at once by what was typed since is not named: only the last one is news.
      const last = this.of(workspaceId).at !== 'sending';
      this.hears.forEach((hear) => hear(workspaceId, last ? sent.values : null));
    }
  }

  /** The company's name, for the line that says whose address waits. */
  name(workspaceId: string, name: string): void {
    if (this.names.get(workspaceId) === name) return;
    this.names.set(workspaceId, name);
    this.draw();
  }

  readonly nameOf = (workspaceId: string): string => this.names.get(workspaceId) ?? '';

  front(workspaceId: string | null): void {
    if (this.inFront === workspaceId) return;
    this.inFront = workspaceId;
    this.draw();
  }

  /** Every company whose address waits and does not stand on the page in front. */
  readonly waiting = (): readonly { workspaceId: string }[] => this.lost;
  readonly anyOpen = (): boolean => [...this.states.values()].some(waits);

  private draw(): void {
    this.lost = [...this.states]
      .filter(([id, s]) => waits(s) && s.at !== 'sending' && id !== this.inFront)
      .map(([workspaceId]) => ({ workspaceId }));
    this.draws.forEach((d) => d());
  }

  readonly subscribe = (draw: () => void): (() => void) => {
    this.draws.add(draw);
    return () => this.draws.delete(draw);
  };

  /** Told when an address was stored (its values), and when the book has to be read again (null). */
  hear(hear: (workspaceId: string, stored: AddressValues | null) => void): () => void {
    this.hears.add(hear);
    return () => this.hears.delete(hear);
  }

  read(workspaceId: string, held: Held, began: number): void {
    this.dispatch(workspaceId, { type: 'read', held, began });
  }
}

const stores = new WeakMap<TillClient, AddressStore>();

export function useAddressStore(): AddressStore {
  const client = useClient();
  let store = stores.get(client);
  if (store === undefined) stores.set(client, (store = new AddressStore(client)));
  return store;
}

export function useAddress(workspaceId: string): [AddressState, AddressStore] {
  const store = useAddressStore();
  return [useSyncExternalStore(store.subscribe, () => store.of(workspaceId)), store];
}
