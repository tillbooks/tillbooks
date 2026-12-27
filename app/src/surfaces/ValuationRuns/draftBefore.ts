/**
 * The draft a page calculated last, per company and day, so that the next calculation takes its place (D334, J06 §10).
 * A draft holds the year, so «Berechnen» twice must not leave two. Only what this page made itself is ever named; the
 * engine decides whether the draft goes.
 */
import { useMemo, useRef } from 'react';

export interface DraftBefore {
  /** What the next calculation for the day sends along: nothing when this page made no draft for it. */
  named: (asOf: string) => { replacesRunId?: string };
  made: (asOf: string, run: unknown) => void;
  forget: () => void;
}

export function useDraftBefore(workspaceId: string | null): DraftBefore {
  const last = useRef(new Map<string, string>());
  return useMemo(() => {
    const at = (asOf: string) => `${workspaceId ?? ''} ${asOf}`;
    return {
      named: (asOf) => {
        const id = last.current.get(at(asOf));
        return id === undefined ? {} : { replacesRunId: id };
      },
      made: (asOf, run) => {
        const id = (run as { id?: unknown } | null | undefined)?.id;
        if (typeof id === 'string') last.current.set(at(asOf), id);
      },
      forget: () => last.current.clear(),
    };
  }, [workspaceId]);
}
