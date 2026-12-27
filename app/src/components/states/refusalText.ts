import { CATALOG, formatDate, type TParams } from '../../i18n';
import type { Err } from '../../lib/client';
import { earlierPaymentsText, type EarlierPayments } from '../../lib/duplicatePayments';
import { laterRunSentence, laterRunsOf } from '../../lib/laterRuns';
import { periodTitle } from '../../lib/vatPeriodLabel';
import { commonRefusalKey, sharedRefusalKey } from './refusalSuffix';

/**
 * THE ONE PATH from an engine refusal to a sentence, for every surface that words refusals itself
 * (critic R5-1). `ErrorBanner` is the other door and asks the same question first.
 *
 * Round 4 fixed six faces one by one and round 5 found about twenty more hand-rolled mappers, each
 * reading `error.error` into its own catalogue and never the flags. A saved-whole refusal
 * (`schema_newer_than_runtime`, `partial`, `completed`) then read "could not be posted, try again" on
 * the payments drawer, beside a button that posted again. So the rule sits HERE, once, and
 * `app/src/refusal-rendering-convention.test.ts` fails the build when a surface builds an error key
 * by hand instead of coming through this function.
 *
 * The order, which no surface can reorder:
 *  1. `sharedRefusalKey`: the newer-book refusal, and any refusal raised after the call had already
 *     saved (`partial`, with `completed` the saved sentence). Only the shared catalogue words these
 *     truthfully, so a surface's own sentence never wins over them.
 *  2. `keys[code]`, then `<own>.<code>` (restricted to `known` when given): the surface's own words,
 *     used only when the catalogue really has them, so a code the surface never wrote a sentence for
 *     falls through instead of rendering its dot path.
 *     Between the two: a booking a filed VAT return refuses says so in one sentence, on every page (`vatReturnRefusal`),
 *     and so does a stock valuation that names the runs to reverse first (`blockedByLaterRuns`).
 *     After them `idempotency_key_conflict` has its shared sentence, before any page's fallback.
 *  3. `fallback` when the surface names one, else the shared `errors.<code>`, else `fallbackText`
 *     (verbatim) or `errors.fallback`.
 *
 * `error` may be a bare code (a stored run's or a row's error): it carries no flags, so step 1 then
 * catches only the newer-book code itself.
 */
export interface RefusalWording {
  /** The surface's own namespace: `<own>.<code>` words a code when the catalogue has that key. */
  own?: string;
  /** Restrict `own` to these codes (a surface that words only some codes itself). */
  known?: ReadonlySet<string> | readonly string[];
  /** A specific key for a code, checked before `own`. */
  keys?: Readonly<Record<string, string>>;
  /** Interpolation for the surface's own sentence (`keys` or `own`). */
  params?: TParams;
  /** The sentence when the surface has none, in place of the shared `errors.<code>` and `errors.fallback`. */
  fallback?: string;
  /** Interpolation for `fallback`. */
  fallbackParams?: TParams;
  /**
   * Verbatim text in place of `errors.fallback` only, after the shared `errors.<code>` (a history row
   * that shows the bare code an operator can search for rather than a generic sentence).
   */
  fallbackText?: string;
}

/** The account of the line a filed VAT return refuses the booking for (`touchesVat`, D327), or null for any other lock. */
export function filedVatAccount(err: Err | undefined): string | null {
  const touch = err?.touchesVat as { accountNumber?: unknown } | undefined;
  return err?.error === 'period_locked' && err.reason === 'vat_filed' && typeof touch?.accountNumber === 'string' ? touch.accountNumber : null;
}

/**
 * The one sentence for a booking a VAT return refuses, on every page: the filed return (`filedVatAccount`) and the return that is
 * ready, under `vat.ready_period_booking` = refuse (A03 §3b). A sale with VAT on a day the company is not registered too. Null for every other refusal.
 */
export function vatReturnRefusal(err: Err | undefined): { key: string; params: Record<string, string> } | null {
  const number = filedVatAccount(err);
  if (number !== null) return { key: 'errors.vat_filed', params: { number } };
  if (err?.error === 'vat_outside_duty' && typeof err.day === 'string') return { key: 'errors.vat_outside_duty', params: { day: formatDate(err.day) } };
  return err?.error === 'vat_return_ready' && typeof err.period === 'string' ? { key: 'errors.vat_return_ready', params: { period: periodTitle(err.period) } } : null;
}

/** Is this the refusal of a stock valuation that names the runs to reverse first (J06 §12.1)? */
export const blockedByLaterRuns = (err: Err | undefined): err is Err & { error: 'later_run_booked' } => err?.error === 'later_run_booked' && laterRunsOf(err).length > 0;

type Translate = (key: string, params?: TParams) => string;

/** Does any locale's catalogue carry `key`? Looked up without `t`, so a miss logs nothing. */
export function hasMessage(key: string): boolean {
  return Object.values(CATALOG).some((tree) => {
    let node: unknown = tree;
    for (const part of key.split('.')) {
      if (node === null || typeof node !== 'object') return false;
      node = (node as Record<string, unknown>)[part];
    }
    return typeof node === 'string';
  });
}

/** Does the surface's own namespace word `code` (`<own>.<code>` in the catalogue)? */
export function ownsWording(own: string, code: string): boolean {
  return hasMessage(`${own}.${code}`);
}

function lists(known: ReadonlySet<string> | readonly string[], code: string): boolean {
  return known instanceof Set ? known.has(code) : (known as readonly string[]).includes(code);
}

const BACKUP_FILE_STAYS: Readonly<Record<string, string>> = { not_found: 'errors.backup_file_not_found', linked: 'errors.backup_file_linked', within_reach: 'errors.backup_file_within_reach' };

export function refusalText(t: Translate, error: Err | string, wording: RefusalWording = {}): string {
  const refusal: Err = typeof error === 'string' ? { ok: false, error } : error;
  const shared = sharedRefusalKey(refusal);
  if (shared !== undefined) return t(shared);
  const code = refusal.error;
  const specific = wording.keys?.[code];
  if (specific !== undefined && hasMessage(specific)) return t(specific, wording.params);
  const vat = vatReturnRefusal(refusal);
  if (vat !== null) return t(vat.key, vat.params);
  if (blockedByLaterRuns(refusal)) return laterRunSentence(t, refusal);
  if (wording.own !== undefined && (wording.known === undefined || lists(wording.known, code))) {
    const own = `${wording.own}.${code}`;
    if (hasMessage(own)) return t(own, wording.params);
  }
  // An earlier save of the same act stands with other details: no page's «could not be saved, try again» may cover that.
  if (code === 'idempotency_key_conflict') return t('errors.idempotency_key_conflict');
  // D343: a customer who may not order as usual. «Could not be saved, try again» would send the person round in circles.
  if ((code.startsWith('customer_') || code === 'contact_archived' || code === 'contact_erased') && hasMessage(`errors.${code}`)) return t(`errors.${code}`);
  // US-A14.25: a waiting refund whose credit moved. The reason belongs to the proposal, so approving cannot ask for it.
  if (code === 'needs_reason' && refusal.reason === 'refund_over_credit') return t('errors.refund_needs_reason');
  // US-A14.29: the same for a payment that looks typed twice, with the payments the engine names.
  if (code === 'duplicate_reason_required' || code === 'duplicate_payments_changed') {
    return t(`errors.${code}`, { earlier: earlierPaymentsText(t, refusal as unknown as EarlierPayments) ?? '' }).trim();
  }
  // G04 §0d: why the file of a backup did not go, and what helps; the same words on every page that can delete one.
  if (code === 'backup_file_not_removed') return t(BACKUP_FILE_STAYS[String(refusal.reason)] ?? 'errors.backup_file_not_removed');
  if (wording.fallback !== undefined) return t(wording.fallback, wording.fallbackParams);
  const common = commonRefusalKey(refusal);
  if (hasMessage(common)) return t(common);
  return wording.fallbackText ?? t('errors.fallback');
}
