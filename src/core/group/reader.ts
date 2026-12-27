/**
 * A46 K1 (§4.1a): the shapes of the group reader. Types only, so `gate.ts` exports exactly its two
 * functions (§3.3, the pinned exports) and every group file can name what the reader hands back.
 */
import type { Result } from '../result.js';

/** The readers a member exposes through the gate, each judged by its per-company verb. */
export type ReaderName = 'balances' | 'accounts' | 'openItems' | 'payables' | 'periodLocks' | 'contact' | 'search' | 'files';

/** One admitted company: read functions over today's readers, never the context. */
export interface MemberReader {
  readonly company: string;
  balances(input: { periodStart: string; periodEnd: string }): Result;
  accounts(): Result;
  openItems(input: { asOf?: string }): Result;
  /** Every open item of every supplier on the day, the creditor side of `openItems`. */
  payables(input: { asOf: string }): Result;
  periodLocks(): Result;
  contact(contactId: string): Result;
  /** The company's own search over its records, each kind behind its own right there. */
  search(input: { q: string; limit: number; entityKinds?: unknown; typos?: unknown }): Result;
  /** The company's own search over its stored files. */
  files(input: { q: string }): Result;
}

export interface GroupReadRequest {
  groupId: string;
  actor: string;
  identitySource: string | undefined;
  /** The companies the verb wants, already narrowed to the group's members on the date. */
  companies: readonly string[];
  /** Which readers the verb will call; a company is admitted only when every one is admitted there. */
  readers: readonly ReaderName[];
}

export interface GroupReadAnswer {
  admitted: readonly MemberReader[];
  /** How many asked companies were dropped. Never their names or ids. */
  hidden: number;
}

/** `GroupCtx.read`: the bound `groupReadGate`. */
export type GroupReader = (request: GroupReadRequest) => Result<{ answer: GroupReadAnswer }>;

export interface GroupSeesRequest {
  actor: string;
  identitySource: string | undefined;
  companies: readonly string[];
}

/** Which companies a group answer may name: those the report's door admits. Never more than the report shows. */
export interface GroupSeesAnswer {
  shown: readonly string[];
  /** How many of the asked companies may not be named. */
  hidden: number;
}

/** `GroupCtx.sees`: the bound naming rule. Opens no company, writes no audit row. */
export type GroupSees = (request: GroupSeesRequest) => GroupSeesAnswer;

/** What `bindGate` returns: the reader and the naming rule, both judged by one admission. */
export interface GroupGate {
  read: GroupReader;
  sees: GroupSees;
}
