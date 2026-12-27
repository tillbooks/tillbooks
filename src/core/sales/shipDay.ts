/**
 * D03 US-D03.49: a ship day far back. The ship day is the Leistungsdatum of the invoice, so one wrong digit in the year
 * books another VAT rate. A day more than `delivery_notes.ship_day_days` before the issue day is
 *  - `warn` (default): booked as before, and the answer says so, with the days and whether another VAT rate applied then;
 *  - `refuse`: refused `ship_day_old`; a single case passes `allowOldShipDay: true` with an `overrideReason`, audited;
 *  - `off`: booked without a word.
 */

import type { WorkspaceContext } from '../context.js';
import { err } from '../result.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';
import { vatRatesOn } from '../vat/rateEras.js';

export const OLD_SHIP_DAY_SETTING = 'delivery_notes.old_ship_day';
export const SHIP_DAY_DAYS_SETTING = 'delivery_notes.ship_day_days';

export interface ShipDayWarning {
  code: 'ship_day_old';
  shippedOn: string;
  issueDay: string;
  days: number;
  /** The VAT rates of the ship day are not the rates of the issue day. */
  otherVatRate: boolean;
}

/** The warning a ship day earns, the refusal, or null; `reason` is the audited exception that let it through. */
export function judgeShipDay(
  ctx: WorkspaceContext,
  shippedOn: string,
  issueDay: string,
  ask: { allowOldShipDay?: unknown; overrideReason?: unknown },
): { refusal: Result } | { warning: ShipDayWarning | null; reason: string | null } {
  if (ask.allowOldShipDay !== undefined && typeof ask.allowOldShipDay !== 'boolean') return { refusal: err('invalid_input', { field: 'allowOldShipDay' }) };
  const mode = getSetting<string>(ctx, OLD_SHIP_DAY_SETTING);
  const days = Math.round((Date.parse(`${issueDay}T00:00:00Z`) - Date.parse(`${shippedOn}T00:00:00Z`)) / 86_400_000);
  if (mode === 'off' || days <= Number(getSetting<number>(ctx, SHIP_DAY_DAYS_SETTING))) return { warning: null, reason: null };
  const warning: ShipDayWarning = {
    code: 'ship_day_old',
    shippedOn,
    issueDay,
    days,
    otherVatRate: vatRatesOn(shippedOn)?.effectiveFrom !== vatRatesOn(issueDay)?.effectiveFrom,
  };
  if (mode !== 'refuse') return { warning, reason: null };
  if (ask.allowOldShipDay !== true) {
    const { code, ...facts } = warning;
    return { refusal: err(code, { field: 'shippedOn', ...facts, setting: OLD_SHIP_DAY_SETTING, overrideWith: 'allowOldShipDay' }) };
  }
  const reason = typeof ask.overrideReason === 'string' ? ask.overrideReason.trim() : '';
  if (reason.length === 0) return { refusal: err('invalid_input', { field: 'overrideReason', reason: 'required with allowOldShipDay' }) };
  if (reason.length > 500) return { refusal: err('invalid_input', { field: 'overrideReason', maxLength: 500 }) };
  return { warning, reason };
}
