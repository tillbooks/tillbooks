/**
 * The key a payment from «Offene Posten» is booked under, held for as long as its outcome is not known.
 *
 * WHY NOT `useIdempotencyKey`. That hook gives a changed question a new key, which is right where every answer arrives.
 * Here the dangerous case is the LOST answer: the engine may have booked, the person changes the amount or closes the
 * row, and a new key would then book a second time. So ONE intent keeps ONE key until its outcome is certain, whatever
 * the fields say meanwhile. The engine makes that safe: a key it has already booked under answers either with that same
 * payment or with `idempotency_key_conflict`, never with a second entry (`payment.ts`, UNIQUE per workspace).
 *
 * WHAT AN INTENT IS: a payment on a set of open items. Two sets that share an item are the same intent as long as one of
 * them is unresolved, because the same money can be pressed from the customer's row and from the invoice's row.
 *
 * WHERE IT LIVES: this browser's storage, so a reload, a second tab and a closed row all find it. A private window
 * without storage falls back to memory. Only a random key and record ids are kept, never an amount or a name.
 */

export interface HeldIntent {
  key: string;
  documentIds: string[];
  /** Sent, and no answer read yet. Nothing may be booked for these items before the outcome is known. */
  pending: boolean;
}

const memory = new Map<string, HeldIntent[]>();
const storageKey = (workspaceId: string) => `till-pay-intent:${workspaceId}`;

function isHeld(value: unknown): value is HeldIntent {
  const v = value as HeldIntent | null;
  return typeof v === 'object' && v !== null && typeof v.key === 'string' && v.key !== '' && typeof v.pending === 'boolean' && Array.isArray(v.documentIds) && v.documentIds.every((id) => typeof id === 'string');
}

function readAll(workspaceId: string): HeldIntent[] {
  try {
    const raw = window.localStorage.getItem(storageKey(workspaceId));
    if (raw !== null) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter(isHeld);
    }
  } catch {
    // No storage, or a value this code did not write: what this page still holds is the truth.
  }
  return memory.get(workspaceId) ?? [];
}

function writeAll(workspaceId: string, held: HeldIntent[]): void {
  memory.set(workspaceId, held);
  try {
    if (held.length === 0) window.localStorage.removeItem(storageKey(workspaceId));
    else window.localStorage.setItem(storageKey(workspaceId), JSON.stringify(held));
  } catch {
    // Memory carries it for this page.
  }
}

/** The intent already held for any of these items (an unanswered one first), or null. */
export function heldIntent(workspaceId: string, documentIds: readonly string[]): HeldIntent | null {
  const touching = readAll(workspaceId).filter((h) => h.documentIds.some((id) => documentIds.includes(id)));
  return touching.find((h) => h.pending) ?? touching[0] ?? null;
}

/** Say that a request under `key` is on its way. Called BEFORE the call, so a crash leaves a trace. */
export function markSent(workspaceId: string, documentIds: readonly string[], key: string): void {
  const all = readAll(workspaceId);
  const known = all.find((h) => h.key === key);
  const ids = [...new Set([...(known?.documentIds ?? []), ...documentIds])];
  writeAll(workspaceId, [...all.filter((h) => h.key !== key), { key, documentIds: ids, pending: true }]);
}

/** The outcome is known and nothing was booked: the key stays with the intent, so a late arrival can never add up. */
export function markNothingBooked(workspaceId: string, key: string): void {
  writeAll(workspaceId, readAll(workspaceId).map((h) => (h.key === key ? { ...h, pending: false } : h)));
}

/** The outcome is known and it is booked: the next payment on these items is a new intent. */
export function forgetIntent(workspaceId: string, key: string): void {
  writeAll(workspaceId, readAll(workspaceId).filter((h) => h.key !== key));
}
