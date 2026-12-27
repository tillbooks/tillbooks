/**
 * What is typed in a list of choices is stored when the LIST is left: by a press beside it, or by Tab out of it. Never
 * on the blur alone. A blur also comes when the person switches the window, or presses one of the choices of the same
 * list, and half a figure would be stored then.
 *
 * The list (`ChoiceCard`) hands down `ChoiceLeave`; a typed field gives it its store with `useStoredOnLeave`.
 */
import { createContext, useContext, useEffect, useRef, type MutableRefObject } from 'react';

export const ChoiceLeave = createContext<Set<() => void> | null>(null);

/** `store` runs once when the list is left, unless `settled` says that what stands in the field was handed on already. */
export function useStoredOnLeave(store: () => void): MutableRefObject<boolean> {
  const fields = useContext(ChoiceLeave);
  const settled = useRef(false);
  const latest = useRef(store);
  latest.current = store;
  useEffect(() => {
    if (fields === null) return undefined;
    const leave = () => {
      if (settled.current) return;
      settled.current = true;
      latest.current();
    };
    fields.add(leave);
    return () => { fields.delete(leave); };
  }, [fields]);
  return settled;
}
