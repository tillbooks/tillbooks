/**
 * erf-V10 (US-A05.11): a tax code counts from its start day, judged on the day of the supply like the rate. Null means the
 * code may be used that day (no code, no start day, `vat.code_start_day` = `off`). A stored start that is no day (an old
 * import) judges nothing. The caller decides whether it is a new use: a correction keeps the code of what it corrects.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Err } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { isCalendarDay } from '../time/day.js';

export function refuseBeforeStartDay(ctx: WorkspaceContext, taxCode: string | null, day: string): Err | null {
  if (taxCode === null || taxCode === '' || taxCode === 'none') return null;
  const row = ctx.store.db.prepare('SELECT valid_from FROM tax_code WHERE workspace_id = ? AND code = ?').get(ctx.workspaceId, taxCode) as
    | { valid_from: string | null }
    | undefined;
  const from = row?.valid_from ?? null;
  if (from === null || !isCalendarDay(from) || day >= from || getSetting<string>(ctx, 'vat.code_start_day') !== 'refuse') return null;
  return err('tax_code_not_valid_yet', { taxCode, validFrom: from, day, setting: 'vat.code_start_day', hint: 'use the code that was valid on that day' });
}
