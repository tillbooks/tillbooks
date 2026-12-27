/**
 * Whether the book says if its company is registered for VAT (A05 US-A05.8, `vat-unregistered`).
 *
 * Only a registered company files returns (MWSTG Art. 71 Abs. 1: «die steuerpflichtige Person»), and «not registered» has one
 * form in a book: the method `none`, which has no periods. A method beside `vat_registered = 0` is no such answer: `set_vat_method`
 * and the onboarding write the method alone, so 0 also means that nobody was asked. That is why no period is ever hidden for the
 * flag (a registered company would lose a real deadline). `vat_configure` refuses the pair, and a book that holds it asks.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { taxedByFlatRate } from './flatRate.js';

export const VAT_METHOD_WITHOUT_REGISTRATION_KEY = 'vat.method_without_registration';

const filesReturns = (method: string | null): boolean => method === 'effektiv' || taxedByFlatRate(method);
const accepted = (ctx: WorkspaceContext): boolean => getSetting<string>(ctx, VAT_METHOD_WITHOUT_REGISTRATION_KEY) === 'accept';

/** The book files by a method and does not say that the company is registered: a question for a person, never a guess. */
export function registrationOpen(ctx: WorkspaceContext): boolean {
  const ws = ctx.store.db.prepare('SELECT vat_method AS method, vat_registered AS registered FROM workspace WHERE id = ?').get(ctx.workspaceId) as
    | { method: string | null; registered: number }
    | undefined;
  return ws !== undefined && ws.registered !== 1 && filesReturns(ws.method) && !accepted(ctx);
}

/** The answer field of the reads that show the periods or the method: there only while the question is open. */
export const registrationQuestion = (ctx: WorkspaceContext): { registrationOpen?: true } => (registrationOpen(ctx) ? { registrationOpen: true } : {});

/** `vat_configure` with a method and `registered: false` says two things at once. Null when it does not, or when the book accepts it. */
export function refuseMethodWithoutRegistration(ctx: WorkspaceContext, input: { method: string; registered: boolean }): Result | null {
  if (input.registered || !filesReturns(input.method) || accepted(ctx)) return null;
  return err('vat_method_without_registration', {
    method: input.method,
    registered: false,
    setting: VAT_METHOD_WITHOUT_REGISTRATION_KEY,
    reason: 'Only a registered company files VAT returns (MWSTG Art. 71 Abs. 1), and a book with a method lists return periods with due dates.',
    hint: "Not registered: pass method: 'none'. Registered: pass registered: true. If the company left the VAT register, also date it with methodChange: { validFrom }, so that the periods before stay. Not sure: ask the person, never guess it.",
  });
}
