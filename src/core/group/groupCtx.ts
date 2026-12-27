/**
 * A46 K1 (§4.1 step 4): what a group verb holds. Group id, actor, identity source, clock, ids, the
 * group-table port and the bound reader. Never the store, never a `workspaceId`, never a company
 * capability port: a group verb reads a company only through `read` and writes only through `port`.
 *
 * It carries no existence or admission check of its own: every company or group id a verb takes was
 * resolved at the door by the one resolver (`resolve.ts`), so no verb can answer an unknown id differently
 * from a hidden one (critic K1 r2 finding 2, 19.12.2026).
 */
import type { Clock } from '../clock.js';
import type { IdGen } from '../ids.js';
import type { GroupPort } from './port.js';
import type { GroupReader, GroupSees } from './reader.js';

export interface GroupCtx {
  readonly groupId: string;
  /** Today's book day of the group: the parent company's book day, in its `time.zone`. Never a UTC cut. */
  today(): string;
  readonly actor: string;
  readonly identitySource: string | undefined;
  readonly clock: Clock;
  readonly ids: IdGen;
  readonly port: GroupPort;
  readonly read: GroupReader;
  /** Which companies an answer may name (the report's door, `gate.ts`); every group read applies it. */
  readonly sees: GroupSees;
  /** A46 K2: is the caller a person's own seat (not the agent, a token or a plugin)? */
  readonly person: boolean;
  /** A46 K2 (§3.4): is `seat` a governed seat (the agent, a token, a plugin)? `isGovernedSeat`, bound by the builder. */
  governed(seat: string): boolean;
  /**
   * A46 K2 (§3.4, N5): the `group_audit.seq` this write's audit row will take, reserved inside the write lock before
   * the verb runs; the builder asserts the appended row took it. Only a write has one (a read answers 0).
   */
  auditSeq(): number;
}
