/**
 * Who sits in front of this window, as `whoami` named them. `CapabilitiesProvider` is the one writer.
 *
 * `undefined`: not asked yet. `null`: asked, and nobody was named (no answer, or an engine that names nobody). A person
 * once named stays through a change of company, a failed read and a sign-in that ran out, until somebody else is named.
 */
import { useSyncExternalStore } from 'react';

export type Person = string | null | undefined;

let person: Person;
const heard = new Set<() => void>();

const set = (next: Person): void => {
  if (person === next) return;
  person = next;
  for (const tell of heard) tell();
};

export const personIs = (actor: string): void => set(actor);
/** The question had no answer with a name: only a window that knows nobody yet goes on without one. */
export const nobodyNamed = (): void => {
  if (person === undefined) set(null);
};
export const personNow = (): Person => person;
/** A window before its first question. For tests. */
export const forgetPerson = (): void => set(undefined);

const subscribe = (tell: () => void): (() => void) => {
  heard.add(tell);
  return () => heard.delete(tell);
};
export const usePerson = (): Person => useSyncExternalStore(subscribe, personNow, personNow);
