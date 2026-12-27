import type { Err } from '../../lib/client';

/**
 * Which sentence of a code the flags select (the engine sets them; the English `message` is never read).
 *
 *  - `partial` (critic R2-4): the failure came AFTER the action had already saved part of its work
 *    (`store_busy`, `unexpected_error`, `schema_newer_than_runtime`). The plain sentences say nothing was
 *    changed, which is then false, so each has a `_partial` sentence that says what is.
 *  - `partial` and `completed` (critic R4-1, `schema_newer_than_runtime` only): the action was saved
 *    WHOLE, and the book moved on to a newer TILL right after. "Part of it was saved" would be false,
 *    and so would any invitation to try again: a repeat would do the action twice. `_saved` says so.
 */
export function refusalSuffix(error: Err | undefined): '' | '_partial' | '_saved' {
  if (error?.partial !== true) return '';
  return error.error === 'schema_newer_than_runtime' && error.completed === true ? '_saved' : '_partial';
}

/** The sentence for a Vorschlag that is older than a check TILL makes now. */
export const VORSCHLAG_NO_PIN = 'errors.vorschlag_no_pin';

/**
 * The SHARED `errors.*` key a surface must use instead of its own catalogue, or undefined when its own
 * wording is fine. A surface that maps codes to its own vocabulary (Recurring, Automations) asks this
 * first: only the shared catalogue says truthfully what a refusal raised after the call had saved
 * (`partial`, `completed`) left behind, and the newer-book refusal is worded once, there.
 */
export function sharedRefusalKey(error: Err): string | undefined {
  // D309 (R1-3): a Vorschlag older than a check TILL makes now: every surface's own words say «changed since», untrue here.
  if (error.error === 'vorschlag_stale' && error.reason === 'no_pin') return VORSCHLAG_NO_PIN;
  // US-A24.32: in a role view every write is refused alike, whatever page it stands on.
  if (error.error === 'preview_read_only') return 'errors.preview_read_only';
  const suffix = refusalSuffix(error);
  return suffix !== '' || error.error === 'schema_newer_than_runtime' ? `errors.${error.error}${suffix}` : undefined;
}

/** The company's own numbers (UID, VAT number): with this reason the form is right and one digit is not. */
const UID_CODES: ReadonlySet<string> = new Set(['invalid_uid', 'invalid_mwst_no', 'invalid_vat_number']);

/** The shared `errors.*` sentence of a code, for both doors. */
export function commonRefusalKey(error: Err): string {
  return error.reason === 'check_digit' && UID_CODES.has(error.error) ? 'errors.uid_check_digit' : `errors.${error.error}${refusalSuffix(error)}`;
}
