/**
 * Stored, loaded, opened: the one way both item pages reach a record they do not hold yet. The pages keep the list they read once; a
 * record stored a moment ago, or made elsewhere (by the agent, in another window), is not in it. Before a page says «there is no
 * such item» it reads once more.
 */
import { useEffect, useState } from 'react';

/** `held`: the list is in and has the record; null while the list is not in. Answers true while the page still has to look. */
export function useLookAgain(id: string, held: boolean | null, load: () => Promise<void>): boolean {
  const [looked, setLooked] = useState<string | null>(null);
  const open = held === false && looked !== id;
  useEffect(() => {
    if (!open) return undefined;
    let live = true;
    void load().then(() => {
      if (live) setLooked(id);
    });
    return () => {
      live = false;
    };
  }, [open, id, load]);
  return open;
}
