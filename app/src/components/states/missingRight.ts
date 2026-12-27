import type { Err } from '../../lib/client';

/**
 * Did the engine refuse because the person LACKS A RIGHT? Only its own words say so: `permission_denied`, and the
 * payroll verbs' `forbidden` with the right they name. A lost connection, a 500, an unreadable answer or a status
 * alone is a failure and never a padlock.
 */
export function isRightRefusal(error: Err | null | undefined): boolean {
  if (error === null || error === undefined) return false;
  return error.error === 'permission_denied' || (error.error === 'forbidden' && typeof error.capability === 'string');
}

/**
 * The right to name on the padlock, or null where naming one would be untrue: a paused or lapsed membership holds
 * nothing at all (`memberState`), and a refusal with a `reason` of its own is not about the right alone.
 */
export function missingRightOf(error: Err | null | undefined): string | null {
  if (error === null || error === undefined || !isRightRefusal(error)) return null;
  if (error.memberState !== undefined || error.reason !== undefined) return null;
  return typeof error.capability === 'string' ? error.capability : null;
}
