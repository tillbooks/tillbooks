/**
 * What was typed in the other fields of a company and not stored, beside the pages: a refused IBAN is still there after a
 * change of tab, page or company, with the reason under it, and the line at the foot of every page names it. The address has
 * its own state (`addressStore.ts`); a field that was only typed goes with its page.
 */
import { useCallback, useSyncExternalStore } from 'react';

import type { TillClient } from '../../../lib/client';
import { useClient } from '../../../lib/client-context';
import type { FieldKey, Follower, Values } from './model';
import type { Refused } from './ProfilePage';

export interface Fields {
  typed: Partial<Values>;
  /** «wie Firmenname», «wie UID» chosen and waiting for «Speichern»: a choice, not a value, so it holds whatever is typed. */
  like: readonly Follower[];
  refused: Refused;
}
const NONE: Fields = { typed: {}, like: [], refused: {} };

export interface WaitingFields {
  workspaceId: string;
  fields: readonly FieldKey[];
}

export class FieldStore {
  private readonly states = new Map<string, Fields>();
  private readonly draws = new Set<() => void>();
  private inFront: string | null = null;
  private waits: readonly WaitingFields[] = [];

  readonly of = (workspaceId: string): Fields => this.states.get(workspaceId) ?? NONE;

  change(workspaceId: string, next: (was: Fields) => Partial<Fields>): void {
    const was = this.of(workspaceId);
    this.states.set(workspaceId, { ...was, ...next(was) });
    this.draw();
  }

  /** The page goes: what was refused stays, with what was typed. */
  left(workspaceId: string): void {
    this.change(workspaceId, ({ typed, refused }) => ({ typed: Object.fromEntries(Object.entries(typed).filter(([f]) => f in refused)), like: [] }));
  }

  /** The company whose fields stand on the page in front, or null. */
  front(workspaceId: string | null): void {
    if (this.inFront === workspaceId) return;
    this.inFront = workspaceId;
    this.draw();
  }

  /** Every company with a refused field that does not stand on the page in front. */
  readonly waiting = (): readonly WaitingFields[] => this.waits;
  readonly anyOpen = (): boolean => [...this.states.values()].some((s) => Object.keys(s.refused).length > 0);

  private draw(): void {
    this.waits = [...this.states]
      .map(([workspaceId, s]) => ({ workspaceId, fields: Object.keys(s.refused) as FieldKey[] }))
      .filter((w) => w.fields.length > 0 && w.workspaceId !== this.inFront);
    this.draws.forEach((d) => d());
  }

  readonly subscribe = (draw: () => void): (() => void) => {
    this.draws.add(draw);
    return () => this.draws.delete(draw);
  };
}

const stores = new WeakMap<TillClient, FieldStore>();

export function useFieldStore(): FieldStore {
  const client = useClient();
  let store = stores.get(client);
  if (store === undefined) stores.set(client, (store = new FieldStore()));
  return store;
}

export function useFields(workspaceId: string): [Fields, (next: (was: Fields) => Partial<Fields>) => void, FieldStore] {
  const store = useFieldStore();
  const change = useCallback((next: (was: Fields) => Partial<Fields>) => store.change(workspaceId, next), [store, workspaceId]);
  return [useSyncExternalStore(store.subscribe, () => store.of(workspaceId)), change, store];
}
