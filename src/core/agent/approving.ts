/**
 * D177 (A39 §16.1, critic D177-C6): the drafted actions whose approval replay is running RIGHT NOW in this
 * process. A bank-line decision resolves every other pending Vorschlag for its line ("Zeile entschieden",
 * `resolveLineDraftsOnDecision` in `../banking/bankLines.ts`), and it must never resolve the very draft
 * whose approval is making the decision: that row's commit mark would then find it rejected and roll the
 * approved booking back. No imports but a type, so the banking module can read it without a cycle.
 */
import type { DispatchOrigin } from '../origin.js';

/** Per id, how many approval replays of it are running (critic D177 round 2: a nested approval of the same
 * id keeps the exclusion until the OUTERMOST one ends). */
const approving = new Map<string, number>();

/**
 * D213 P4a: per authority, per id, how many of those replays an AGENT SEAT runs on the owner's authority: the
 * standing grant (D196) or the owner's word (D209). Read by `decisionReplayCovers` (`decisionGrant.ts`), which
 * re-checks the authority against the row before it lifts anything. A person's approval marks neither.
 */
export type ReplayAuthority = 'grant' | 'owner_word';
const approvingUnder: Record<ReplayAuthority, Map<string, number>> = { grant: new Map(), owner_word: new Map() };

function enter(map: Map<string, number>, id: string): void {
  map.set(id, (map.get(id) ?? 0) + 1);
}

function leave(map: Map<string, number>, id: string): void {
  const depth = (map.get(id) ?? 1) - 1;
  if (depth <= 0) map.delete(id);
  else map.set(id, depth);
}

/**
 * Run `fn` (an approval's replay) with `actionId` marked as being approved; `authority` marks it as an agent
 * seat's decision on the owner's grant or word as well.
 */
export function withApproving<T>(actionId: string, fn: () => T, authority: ReplayAuthority | null = null): T {
  enter(approving, actionId);
  if (authority !== null) enter(approvingUnder[authority], actionId);
  try {
    return fn();
  } finally {
    leave(approving, actionId);
    if (authority !== null) leave(approvingUnder[authority], actionId);
  }
}

/** D213 P4a: the ids whose approval replay an agent seat is running on this authority now. */
export function approvingIdsUnder(authority: ReplayAuthority): string[] {
  return [...approvingUnder[authority].keys()];
}

/** The ids whose approval replay is running now (usually none, at most a few nested). */
export function approvingActionIds(): string[] {
  return [...approving.keys()];
}

/**
 * US-A14.25: what the APPROVER of a proposed payment out accepts as too much, held beside the replay and never in its
 * arguments, so the approved call stays the proposed call. Keyed by the origin minted for this one replay: a nested
 * approval has its own, and the entry goes with it. As it came over the wire; `record_payment` reads its shape.
 */
const refundSeen = new WeakMap<DispatchOrigin, unknown>();

export function holdRefundSeen(origin: DispatchOrigin, seen: unknown): void {
  refundSeen.set(origin, seen);
}

/** G04 §0d: the approver was told that the backup a proposal deletes is the last way back. Held like the figures above. */
const lastWayBackSeen = new WeakSet<DispatchOrigin>();

export function holdLastWayBackSeen(origin: DispatchOrigin): void {
  lastWayBackSeen.add(origin);
}

/** Who said so: at a release the approver, else the seat that calls. A rule, a plan or a plugin stored its yes before the question. */
export function lastWayBackSaid(origin: DispatchOrigin, said: unknown): boolean {
  if (origin.kind === 'release') return lastWayBackSeen.has(origin);
  return (origin.kind === 'seat' || origin.kind === 'host') && said === true;
}

/** Undefined when the approver gave none, or this origin is no running approval's. */
export function refundSeenAtRelease(origin: DispatchOrigin): unknown {
  return refundSeen.get(origin);
}
