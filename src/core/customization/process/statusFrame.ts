/**
 * The frame of status moves one write verb made (K6, G24 US-G24.27). The one status door (`statusDoor.ts`) notes each
 * move it wrote here; the shared dispatch opens a frame around every write verb and, after the verb answered ok, hands
 * the frame's moves to `statusEvents.ts`, which fires `document.status_changed`. A leaf module on purpose: the door,
 * which every family's engine imports, must not import G01's fire path.
 */
/** The event id (registered in `AUTOMATION_EVENTS`, `src/core/automation/events.ts`). */
export const STATUS_CHANGED_EVENT = 'document.status_changed';
/** The payload version a rule reads; raised when a field changes meaning (US-G24.44, the never-silent list). */
export const STATUS_CHANGED_VERSION = 1;

export interface StatusChange {
  readonly version: typeof STATUS_CHANGED_VERSION;
  /** The document family (`document`, `sales_order`, `purchase_order`, ...). */
  readonly family: string;
  /** The kind within the family: the A10 type of a document (`quote`, `invoice`, ...), else the family itself. */
  readonly kind: string;
  readonly documentId: string;
  readonly from: string;
  readonly to: string;
  /** The work tier (K7). Null until work statuses exist. */
  readonly workFrom: null;
  readonly workTo: null;
  /** When the door wrote the move (part of the occurrence key, never a business fact). */
  readonly at: string;
}

/** The open frames, innermost last. Module-scoped like G01's cascade frame: the engine is synchronous. */
const frames: StatusChange[][] = [];

/** Called by the door, and only by it, after its guarded UPDATE moved exactly one row. */
export function noteStatusChange(change: StatusChange): void {
  frames[frames.length - 1]?.push(change);
}

/** Run one write verb with its own frame; returns what it answered and the moves its door wrote, in order. */
export function collectStatusChanges<T>(run: () => T): { value: T; changes: StatusChange[] } {
  const frame: StatusChange[] = [];
  frames.push(frame);
  try {
    return { value: run(), changes: frame };
  } finally {
    frames.pop();
  }
}

/**
 * The moves that still hold after the verb (K6-L1). A row's moves are read as a chain: a move that starts from a status
 * the chain left earlier means the moves after that point were rolled back (a savepoint inside the verb), so they are
 * dropped. Of what remains, the moves up to the LAST one whose `to` is the status the row carries now are kept: a
 * committed move stays heard even when a later move of the same row rolled back, and a move rolled back after it was
 * written is not heard. `statusOf` reads one row's status (null when it is gone, the deleted draft).
 */
export function committedChanges(
  changes: readonly StatusChange[],
  statusOf: (family: string, id: string) => string | null,
): StatusChange[] {
  const chains = new Map<string, StatusChange[]>();
  for (const c of changes) {
    const key = `${c.family}\u0000${c.documentId}`;
    const chain = chains.get(key) ?? [];
    if (chain.length > 0 && chain[chain.length - 1]!.to !== c.from) {
      // The row is back at `c.from`: cut the chain to the last move that reached it (none: back to the start).
      let keep = 0;
      for (let i = chain.length - 1; i >= 0; i -= 1) {
        if (chain[i]!.to === c.from) {
          keep = i + 1;
          break;
        }
      }
      chain.length = keep;
    }
    chain.push(c);
    chains.set(key, chain);
  }
  const held = new Set<StatusChange>();
  for (const [key, chain] of chains) {
    const [family, id] = key.split('\u0000') as [string, string];
    const now = statusOf(family, id);
    // A deleted draft (the draft cancel) carries no row: its move to `cancelled` holds when the row is gone.
    let end = -1;
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      const to = chain[i]!.to;
      if (now === to || (now === null && to === 'cancelled')) {
        end = i;
        break;
      }
    }
    for (let i = 0; i <= end; i += 1) held.add(chain[i]!);
  }
  return changes.filter((c) => held.has(c));
}
