/**
 * WHO SAID YES TO A SERIE THAT ISSUES BY ITSELF (A12, A26).
 *
 * The dial asks a person when an agent writes what an auto-issuing Serie bills. Under `issue` = auto it asks nobody, and when the
 * person sets it back to ask, the Serie the agent wrote meanwhile is still there and the scheduler would go on issuing in the
 * owner's name. So the audit trail of the Serie keeps two marks, and the later one counts: the agent wrote with nobody asked, or
 * a person said yes (they approved the proposal, let the Serie run on, or saved it with «issue by itself»). A live `auto` for
 * `issue` is a standing yes. The bill series has the same rule in `../purchase/billSeries.ts`.
 */
import { contentAuthor, isPerson } from '../access/contentAuthor.js';
import { isGovernedSeat } from '../access/capability.js';
import { effectiveDialLevel } from '../agent/dial.js';
import type { WorkspaceContext } from '../context.js';

export const RECURRING_WORD_ACTIONS = ['recurring_agent_alone', 'recurring_confirmed'] as const;
const [ALONE, CONFIRMED] = RECURRING_WORD_ACTIONS;

interface Written {
  id: string;
  created_by: string;
  content_by?: string | null;
}

/**
 * A Serie from before the marks: one a person made, or one whose proposal was carried out. What an agent changed on it under an
 * `auto` of that time left no trace that tells the two apart, so only its making is judged.
 */
function madeWithAYes(ctx: WorkspaceContext, s: Written): boolean {
  if (s.content_by === 'person' || isPerson(ctx, s.created_by)) return true;
  return (
    ctx.store.db
      .prepare(
        `SELECT 1 AS p FROM agent_action
          WHERE workspace_id = ? AND status = 'executed' AND action_tool IN ('create_recurring_schedule', 'duplicate_recurring_schedule')
            AND json_valid(result_json) AND json_extract(result_json, '$.schedule.id') = ? LIMIT 1`,
      )
      .get(ctx.workspaceId, s.id) !== undefined
  );
}

function lastWord(ctx: WorkspaceContext, s: Written): string | undefined {
  return ctx.store.db
    .prepare(`SELECT action FROM audit_log WHERE workspace_id = ? AND entity_kind = 'recurring_schedule' AND entity_id = ? AND action IN (?, ?) ORDER BY rowid DESC LIMIT 1`)
    .pluck()
    .get(ctx.workspaceId, s.id, ALONE, CONFIRMED) as string | undefined;
}

function personBehind(ctx: WorkspaceContext, s: Written): boolean {
  const last = lastWord(ctx, s);
  return last === undefined ? madeWithAYes(ctx, s) : last === CONFIRMED;
}

/** May the scheduler issue this Serie's invoices with nobody at the screen? */
export function mayIssueAlone(ctx: WorkspaceContext, s: Written): boolean {
  return personBehind(ctx, s) || effectiveDialLevel(ctx, 'issue').effective === 'auto';
}

function record(ctx: WorkspaceContext, s: Written, action: string): void {
  ctx.audit.record({ entityKind: 'recurring_schedule', entityId: s.id, action, actor: ctx.actor, at: ctx.clock.now() });
}

/**
 * An agent wrote what the Serie bills with nobody asked. The mark stands also on a Serie the agent has just made: the list of
 * members does not travel to another computer, the audit trail does.
 */
export function noteAlone(ctx: WorkspaceContext, s: Written): void {
  if (ctx.origin.kind === 'release' || !isGovernedSeat(ctx.store, ctx.actor) || lastWord(ctx, s) === ALONE) return;
  record(ctx, s, ALONE);
}

/**
 * An approved proposal about this Serie, or a person's own act that lets it run (`own`). An approval of something else that
 * only touches it, such as a merge of its customer, is no yes to it and does not come here.
 */
export function noteYes(ctx: WorkspaceContext, s: Written, own: boolean): void {
  // A rule that fires is not a person at the screen, whoever wrote it.
  if (ctx.origin.kind !== 'release' && !(own && contentAuthor(ctx) === 'person')) return;
  // Who made it is told from the members of this computer, so a yes is written down also where that already says «a person». Only what
  // nobody but a person ever wrote needs none for a person's own save: `content_by` travels.
  if (lastWord(ctx, s) !== CONFIRMED && (ctx.origin.kind === 'release' || s.content_by !== 'person')) record(ctx, s, CONFIRMED);
}
