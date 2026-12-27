/**
 * A35's three verbs, defined here and spread into `ACTIONS` as one line (the `fxActions` /
 * `agentActions` precedent), so several agents appending to the append-only registry at once collide
 * over a line rather than a block.
 *
 * THREE READS AND NOT ONE WRITE. A35 is the oversight FACE over A26's mechanics: the transcript
 * archive (`list_agent_sessions`, `get_agent_session`) and the longitudinal trust evidence
 * (`agent_trust_summary`). The only thing A35 could otherwise want to write, the session recording
 * itself, happens at the transport seam (`src/api/agent-gate.ts`) and is deliberately NOT a verb any
 * caller may ask for: a client that could pick its own session id could hide a call in a session
 * nobody reads. All three ride `read_books` (the trace renders the arguments of ledger writes; it IS
 * the books, operationally) and pass §H-TENANT through the workspace in every lookup key.
 */

import type { ActionDef, ActionInput, ApiDeps, JsonSchema } from './registry.js';
import type { WorkspaceContext } from '../core/context.js';
import type { Result } from '../core/result.js';
import { listAgentSessions, getAgentSession, agentTrustSummary } from '../core/agent/index.js';
import { agentBooked } from '../core/agent/agentBooked.js';
import type { ActionKind } from './actionKind.js';

export interface AgentOversightActionHelpers {
  ctxAction(
    name: string,
    kind: ActionKind,
    summary: string,
    inputSchema: JsonSchema,
    call: (ctx: WorkspaceContext, input: ActionInput, deps: ApiDeps) => Result,
  ): ActionDef;
  ctxSchema(props?: Record<string, unknown>, required?: string[]): JsonSchema;
  STR: { readonly type: 'string' };
  BOOL: { readonly type: 'boolean' };
}

function as<T>(input: ActionInput): T {
  return input as unknown as T;
}

/** The A35 verbs, in append order. */
export function agentOversightActions(h: AgentOversightActionHelpers): readonly ActionDef[] {
  const { ctxAction, ctxSchema, STR, BOOL } = h;
  return [
    ctxAction(
      'list_agent_sessions',
      'read',
      'List the agent sessions (Gespräche) of a workspace, newest first, each with its call, write and proposal counts. The trace records at the dispatch seam, so every session an agent seat ever opened is here; from/to filter on last activity, openOnly keeps running sessions, entityRef keeps the sessions whose trace created or approved that one object (the id a verb answered with), which is how a detail view links into the conversation it came from.',
      ctxSchema({ from: STR, to: STR, openOnly: BOOL, entityRef: STR }),
      (ctx, input) => listAgentSessions(ctx, as(input)),
    ),
    ctxAction(
      'get_agent_session',
      'read',
      'Read one agent session in full: its turns in order, each with its recorded calls (verb, arguments, execute/draft/deny decision, dial capability, outcome, duration, and the created object where one exists). A foreign sessionId reads as not_found, never as another tenant’s transcript. A call about personnel data (A24 US-A24.15) the caller may not read keeps its facts and withholds the rest: withheld lists the argument paths and the right that opens each (the value reads { withheld: <right> }), textsWithheld names the right when the free texts of the call (the agent reason, the reject reason) are withheld, and decidedOnOwnerWord carries an empty quote with its own withheld.',
      ctxSchema({ sessionId: STR }, ['sessionId']),
      (ctx, input) => getAgentSession(ctx, as(input)),
    ),
    ctxAction(
      'agent_trust_summary',
      'read',
      'The trust evidence per dial capability (Vertrauen): stored and effective level, who set it and when, and the proposed/approved/rejected/auto-executed counts over a stated window (default the last 90 days). Derived from the trace at read time; never stored, never a score.',
      ctxSchema({ from: STR, to: STR }),
      (ctx, input) => agentTrustSummary(ctx, as(input)),
    ),
    ctxAction(
      'agent_booked',
      'read',
      'What the agent booked WITHOUT a yes since a moment (the Übersicht\'s "Vom Agenten gebucht"): since is an ISO date or instant (default the last 24 hours). Counts posted entries a governed seat created (its dial books by itself, or the owner\'s standing grant released its Vorschlag); an entry a person approved, one released on the owner\'s word, and what a Buchungsregel booked by itself (autobook_digest) are not in it, and neither is what was already reversed. The answer: since, until, currency, count, volumeMinor (every amount added without a sign), direction (in or out when every booking moved money that way, else null), lookCount, complete (false when bookings holds only the newest 200; the counts cover all), and bookings { entryIds, date, bookedAt, party, text, accounts, amountMinor (signed when money moved, out is negative), moved, look, wayBack, lines }. look says only what the book holds: flagged (an open mark, with its words) and no_receipt (it needs a receipt and has none); approve_entry on an entry ends its look. Take bookings back with undo_bookings { entryIds }; wayBack names the verb when a booking is undone in its own place, and is null when what the agent did was itself a reversal: that booking is booked anew by the act that knows it, never by reversing the reversal. The entries of one bank-line decision are one booking. party and bankTxnId are null for a caller without read_sales.',
      ctxSchema({ since: STR }),
      (ctx, input) => agentBooked(ctx, as(input)),
    ),
  ];
}
