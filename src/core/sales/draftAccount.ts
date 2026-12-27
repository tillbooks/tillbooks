/**
 * A draft line whose revenue account is another one today than when the line was written
 * (`invoices.draft_account_change`, US-A11.38; VAT benchmark of 26.12.2026, error V7).
 *
 * The issue reads the account of the day, so a draft written as a Reparatur was booked as Handel once the item had been
 * moved, and under Saldosteuersatz by account (MWSTV Art. 84 Abs. 3, Art. 88 Abs. 1) that is another rate.
 *
 * The account a line was written with stands on the line (`written_account_id`, `writtenAccount.ts`). It is compared with
 * the account the issue would book now (`revenueAccountFor`), and nothing else is read: no history, no revision, no fill
 * stamp. A line without one (from before the column) is not asked about and books as before.
 *
 * It decides nothing by itself where the two accounts lie in different Tätigkeiten: it answers the question. It owns
 * no posting; `invoice.ts` books the account it returns.
 */
import type { WorkspaceContext } from '../context.js';
import { isGovernedSeat } from '../access/capability.js';
import { getSetting } from '../settings/index.js';
import { perActivityGeneration } from '../payments/vatCorrection.js';
import { electedDeclarationBasis } from '../vat/saldoGenerations.js';
import { revenueAccountFor } from './revenueAccount.js';

export const DRAFT_ACCOUNT_CHANGE_KEY = 'invoices.draft_account_change';
/** Whether an agent seat may answer for one issue (`draftAccount`): `person_only` or `agent_audited`. */
export const DRAFT_ACCOUNT_AGENT_ANSWER_KEY = 'invoices.draft_account_agent_answer';
export const DRAFT_ACCOUNT_CHANGE_MODES = ['ask_across_activities', 'ask', 'follow', 'keep'] as const;
export type DraftAccountChangeMode = (typeof DRAFT_ACCOUNT_CHANGE_MODES)[number];
/** What one issue may say for itself, whatever the setting (audited). */
export const DRAFT_ACCOUNT_CHOICES = ['keep', 'follow'] as const;
export type DraftAccountChoice = (typeof DRAFT_ACCOUNT_CHOICES)[number];

export interface DraftAccountQuestion {
  position: number;
  /** The number of the account the line was written with. */
  draftAccount: string;
  /** The number of the account the line would book on today: its item's, else its own, else the default. */
  itemAccount: string;
  /** The Tätigkeit of each on the issue day, by name; null outside a book attributed by account, or in none. */
  draftActivity: string | null;
  itemActivity: string | null;
}

export interface DraftAccountPlan {
  /** Line id to the account it books on, only for a line that keeps its draft account. */
  keep: Map<string, string>;
  /** The lines the issue must ask about (empty: it goes through). */
  ask: DraftAccountQuestion[];
  /** The lines whose two accounts differ, whatever was decided (for the audit of a per-call choice). */
  moved: DraftAccountQuestion[];
}

interface Line {
  id: string;
  position: number;
  item_id: string | null;
  written_account_id?: string | null;
  account_override_id?: string | null;
}

/** Whether a value is one of the two answers an issue may give. Anything else is no answer. */
export const isDraftAccountChoice = (value: unknown): value is DraftAccountChoice => (DRAFT_ACCOUNT_CHOICES as readonly unknown[]).includes(value);

/** Whether the acting seat is an agent the company does not let answer (`invoices.draft_account_agent_answer`). */
export const agentMayNotAnswer = (ctx: WorkspaceContext): boolean => isGovernedSeat(ctx.store, ctx.actor) && getSetting<string>(ctx, DRAFT_ACCOUNT_AGENT_ANSWER_KEY) !== 'agent_audited';

/**
 * The Tätigkeit of each account on a day; null where nothing is attributed by account. MWSTV Art. 88 Abs. 6 elected for
 * the Steuerperiode is such a case too.
 */
export function activitiesByAccount(ctx: WorkspaceContext, date: string): Map<string, { id: string; name: string }> | null {
  const generation = electedDeclarationBasis(ctx, date.slice(0, 4)) === 'highest_rate' ? null : perActivityGeneration(ctx, date);
  if (generation === null || generation === undefined) return null;
  return new Map(generation.activities.flatMap((a) => a.accounts.map((acc) => [acc.accountId, { id: a.activityId, name: a.name }] as const)));
}

/**
 * `ask_across_activities` (the default): the account of today, as before, except where the Tätigkeiten are attributed by
 * account on `date` and the two accounts do not lie in the same one: then the issue asks. `ask`: asks whenever the two
 * differ. `follow`: always the account of today (as before). `keep`: the draft's.
 * A draft account that is archived or gone since is none: the account of today stands.
 */
export function planDraftAccounts(ctx: WorkspaceContext, lines: readonly Line[], date: string, given?: unknown): DraftAccountPlan {
  const choice = isDraftAccountChoice(given) ? given : undefined;
  const plan: DraftAccountPlan = { keep: new Map(), ask: [], moved: [] };
  const setting = String(getSetting<string>(ctx, DRAFT_ACCOUNT_CHANGE_KEY) ?? 'ask_across_activities');
  const mode: DraftAccountChangeMode = (DRAFT_ACCOUNT_CHANGE_MODES as readonly string[]).includes(setting) ? (setting as DraftAccountChangeMode) : 'ask_across_activities';
  const account = ctx.store.db.prepare('SELECT id, number, archived FROM account WHERE workspace_id = ? AND id = ?');
  const activityOf = activitiesByAccount(ctx, date);

  for (const line of lines) {
    const written = line.written_account_id ?? null;
    if (written === null) continue;
    const live = revenueAccountFor(ctx, line);
    if (live === undefined || live === written) continue;
    const draft = account.get(ctx.workspaceId, written) as { id: string; number: string; archived: number } | undefined;
    const item = account.get(ctx.workspaceId, live) as { id: string; number: string; archived: number } | undefined;
    if (draft === undefined || draft.archived === 1 || item === undefined) continue;
    const question: DraftAccountQuestion = {
      position: line.position,
      draftAccount: draft.number,
      itemAccount: item.number,
      draftActivity: activityOf?.get(draft.id)?.name ?? null,
      itemActivity: activityOf?.get(item.id)?.name ?? null,
    };
    plan.moved.push(question);
    const across = activityOf !== null && activityOf.get(draft.id)?.id !== activityOf.get(item.id)?.id;
    const decided: DraftAccountChoice | 'ask' = choice ?? (mode === 'follow' || mode === 'keep' ? mode : mode === 'ask' || across ? 'ask' : 'follow');
    if (decided === 'keep') plan.keep.set(line.id, draft.id);
    else if (decided === 'ask') plan.ask.push(question);
  }
  return plan;
}
