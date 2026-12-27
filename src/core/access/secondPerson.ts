/**
 * A SECOND PERSON FOR CANCELLING (owner, 26.12.2026): `approvals.cancel_bookings`, off by default. Switched on, nothing that is
 * booked is taken back by one person alone: whoever cancels asks, and somebody else with the right says yes.
 *
 * WHERE IT IS ASKED. At the same places as the right itself (`cancelRight.ts`), after it, so there is one list of acts. The engine
 * only refuses, `second_person_needed`, and writes nothing. The seam (`askSecondPerson`, `src/api/agent-gate.ts`) files the refused call as a
 * proposal in the person's name, in the list that exists, and the yes of the other person replays it.
 *
 * WHO COUNTS. A person behind an actor (`principalOf`): a personal token asks as its minter, and the person never says yes to
 * their own token. What the agent, a rule or TILL itself proposed has nobody behind it: the first person to say yes becomes the
 * one who asks (`first_yes` in the proposal's history), and another one is still needed. A governed seat never is the second
 * person, on no grant and on no owner's word.
 *
 * RULES. A rule fires with nobody present, so `automation.cancel_posted` = allow only proposes here (`cancelPostedFire.ts`), and
 * an act that setting does not bind is refused inside a firing.
 */

import { droppingAfterCommit } from '../agent/afterCommit.js';
import { approvingActionIds } from '../agent/approving.js';
import { draftHistoryOf } from '../agent/draftHistory.js';
import type { WorkspaceContext } from '../context.js';
import { err, type Err, type Result } from '../result.js';
import type { SqliteStore } from '../store/sqlite-store.js';
import { automationFireOrigin } from './accessWrite.js';
import { CANCEL_RIGHT, cancelRightMissing } from './cancelRight.js';
import { isTokenActor } from './actors.js';
import { isGovernedSeat, membershipLapsed, principalOf, resolveCapabilities, samePerson } from './capability.js';
import { FOUR_EYES_CANCEL_KEY, fourEyesOn } from './fourEyes.js';

export const SECOND_PERSON_NEEDED = 'second_person_needed';

/** TILL's own name on what it does by itself. */
const TILL_ACTOR = 'system';

/** A known person: a machine's name and a string nobody stands behind are none. */
const isPerson = (store: SqliteStore, workspaceId: string, actor: string): boolean =>
  actor !== TILL_ACTOR && (isTokenActor(actor) || !isGovernedSeat(store, actor)) && (principalOf(store, workspaceId, actor)?.startsWith('user:') ?? false);

/** The actor of the person who asks for what a proposal holds, null while no person stands behind it. */
export function askingPerson(ctx: WorkspaceContext, row: { actor: string; history_json: string | null }): string | null {
  if (isPerson(ctx.store, ctx.workspaceId, row.actor)) return row.actor;
  const yes = draftHistoryOf(row.history_json).find((entry) => entry.event === 'first_yes');
  return yes?.by ?? null;
}

/** Is the call the replay of a proposal that one person asked for and another one, the caller, approves? */
function approvedByAnother(ctx: WorkspaceContext): boolean {
  if (isGovernedSeat(ctx.store, ctx.actor) || !isPerson(ctx.store, ctx.workspaceId, ctx.actor)) return false;
  const read = ctx.store.db.prepare('SELECT actor, history_json FROM agent_action WHERE workspace_id = ? AND id = ?');
  return approvingActionIds().some((id) => {
    const row = read.get(ctx.workspaceId, id) as { actor: string; history_json: string | null } | undefined;
    const asked = row === undefined ? null : askingPerson(ctx, row);
    return asked !== null && !samePerson(ctx.store, ctx.workspaceId, asked, ctx.actor);
  });
}

/**
 * What stands in the way of cancelling: the right, then the second person. `judgedLater`: the act asks `judgePostedCancel` itself
 * further down, which proposes inside a rule's firing.
 */
export function cancelRefused(ctx: WorkspaceContext, judgedLater = false): Err | null {
  const noRight = cancelRightMissing(ctx);
  if (noRight !== null || trying > 0 || !fourEyesOn(ctx, 'cancellation')) return noRight;
  const fired = automationFireOrigin() !== null;
  if (fired ? judgedLater : approvedByAnother(ctx)) return null;
  return err(SECOND_PERSON_NEEDED, { capability: CANCEL_RIGHT, setting: FOUR_EYES_CANCEL_KEY, reason: 'somebody else with the right to cancel says yes first' });
}

/** How many trials (`tryCancelling`) are running: inside one the second person is not asked for, and nothing written stays. */
let trying = 0;

class TrialOver extends Error {}

/**
 * What the act would answer with the second person's yes, worked out by doing it and rolling all of it back. A request is filed only
 * for what could be done now, so an entry that is reversed already or a locked month is refused at once, with its own reason. `run`
 * is synchronous, and no act that cancels has an effect outside the database by itself. What follows an act (the rules it sets off,
 * which may mail or delete a file) is dropped: nothing happened that a rule could follow.
 */
export function tryCancelling(ctx: WorkspaceContext, run: () => Result): Result {
  const seen: { answer?: Result } = {};
  trying += 1;
  try {
    droppingAfterCommit(() =>
      ctx.store.discardingChanges(() =>
        ctx.store.tx(() => {
          seen.answer = run();
          throw new TrialOver();
        }),
      ),
    );
  } catch (e) {
    if (!(e instanceof TrialOver)) throw e;
  } finally {
    trying -= 1;
  }
  return seen.answer as Result;
}

/** Is there anybody but `actor` who can say yes: an active person who may cancel, decides proposals and holds what the act asks for? */
export function secondPersonExists(ctx: WorkspaceContext, actor: string, act: readonly string[] = []): boolean {
  const asks = principalOf(ctx.store, ctx.workspaceId, actor);
  const people = ctx.store.db
    .prepare(
      `SELECT m.user_id AS id, u.actor_id AS seat, m.role, m.expires_on AS lastDay FROM workspace_member m JOIN user u ON u.id = m.user_id
        WHERE m.workspace_id = ? AND u.kind <> 'agent' AND m.accepted_at IS NOT NULL AND m.suspended_at IS NULL`,
    )
    .all(ctx.workspaceId) as { id: string; seat: string | null; role: string; lastDay: string | null }[];
  return people.some((person) => {
    // The agent's own seat has a member row too, as an owner. Somebody invited who never signed in has no seat name yet.
    if (!isPerson(ctx.store, ctx.workspaceId, person.seat ?? person.id)) return false;
    if (principalOf(ctx.store, ctx.workspaceId, person.id) === asks || membershipLapsed(person.lastDay)) return false;
    const rights: readonly string[] = resolveCapabilities(ctx.store, ctx.workspaceId, person.role);
    return [CANCEL_RIGHT, 'manage_agent_dial', ...act].every((right) => rights.includes(right));
  });
}

/** Switched on with nobody there to say yes: give somebody the right, or switch it off. Nothing is asked for, it could wait for ever. */
export const nobodyElse = (refusal: Err): Err => ({ ...refusal, error: 'no_second_person', reason: 'nobody else in this company may cancel bookings and decide requests' });

/** The refusal told to the person who asks: the proposal that waits, or that nobody else could say yes. */
export function secondPersonAsked(ctx: WorkspaceContext, refusal: Err, actionId: string): Err {
  return secondPersonExists(ctx, ctx.actor) ? { ...refusal, requested: true, actionId } : nobodyElse(refusal);
}
