/**
 * D284 point 4, D287 point 5 (owner, 17.12.2026): THE AGENT'S TWO MONEY PATHS, ONE SETTING `agent.money_release`.
 *
 * The two paths the Freigaben run found: the agent approving a purchase order with its own `post` right (`po_approve`
 * asked for nothing else, and the agent bundle holds `post`), and the owner's word in chat (D209) letting the agent
 * transmit a payment run to the bank or mark one paid (`agent.owner_word_excluded` names no money family by default).
 *
 * The owner ticked both "never" (Freigaben dec-3) and "as today alone, closed from Team" (Querschnitt dec-5); his
 * standing rule is no prison, so it is one setting: `allowed` (default, today, the profile Einzelperson) or
 * `person_only` (the profiles Team, Mehrere Firmen, Grossbetrieb; a process admin may choose it in any book).
 *
 * Under `person_only` the refusal lives at the act itself, so it holds however a governed seat reaches it: a direct
 * call, a call the dial lets through, a Vorschlag replayed on the owner's word (it runs as the agent) or under a
 * decision grant. A Vorschlag a PERSON approves runs as that person and is untouched. A plugin's call and a personal
 * API token are governed seats too (`isGovernedSeat`).
 *
 * The bank inbox is covered too (critic on the governance fix): booking a bank line against a run that is still
 * `generated` (`book_bank_line` with target `payment_batch`) marks that run paid, and the statement it reads may be
 * one the agent imported itself. Under `person_only` a governed seat is refused there as well; matching a line to a
 * run that is already paid stays open to it, because that releases nothing.
 */

import type { WorkspaceContext } from '../context.js';
import { err, type Result } from '../result.js';
import { isGovernedSeat } from '../access/capability.js';
import { getSetting } from '../settings/settings.js';

/** The setting. */
export const MONEY_RELEASE_SETTING = 'agent.money_release';

/** The acts the setting closes, by verb (`book_bank_line` only when it would mark a run paid). */
export const MONEY_RELEASE_VERBS = ['po_approve', 'payment_batch_transmit', 'mark_batch_paid', 'book_bank_line'] as const;
export type MoneyReleaseVerb = (typeof MONEY_RELEASE_VERBS)[number];

/** Whether this book keeps these acts for a person. Anything but the stored word `allowed` closes them. */
export function moneyReleasePersonOnly(ctx: WorkspaceContext): boolean {
  let value: string | undefined;
  try {
    value = getSetting<string>(ctx, MONEY_RELEASE_SETTING);
  } catch {
    return true;
  }
  return value !== 'allowed';
}

/** The refusal for a governed seat under `person_only`, or null when the act may go on. */
export function moneyReleaseRefusal(ctx: WorkspaceContext, verb: MoneyReleaseVerb): Result<never> | null {
  if (!isGovernedSeat(ctx.store, ctx.actor)) return null;
  if (!moneyReleasePersonOnly(ctx)) return null;
  return err('person_only', {
    reason: 'money_release_person_only',
    verb,
    setting: MONEY_RELEASE_SETTING,
    hint: 'in this book a person does this with their own click in the Studio; the agent may prepare it',
  });
}
