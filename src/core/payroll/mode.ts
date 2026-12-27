/**
 * D282 (Lohn in TILL), US-Q04.22 and Q00 "Money-path rows": the payroll switch `payroll.mode` and the build
 * constant that keeps its third value out of reach until the in-house engine is complete.
 *
 * `PAYROLL_INHOUSE_READY` is `false` until slice L12 lands `payroll_mode_switch`. While it is false, no path writes
 * `payroll.mode = inhouse`: `settings_set`, `settings_reset` (to a default that is never `inhouse`) and
 * `config_apply` all meet the key's setting rule (`PAYROLL_MODE_RULE` in `settings.ts`), which answers
 * `payroll_inhouse_not_ready`. From L12 the only way to `inhouse` is the switch, and a direct write answers
 * `payroll_switch_required`. A config package carrying `inhouse` is refused as a whole (ruling R-L34). A stored
 * `inhouse` (the released build accepted it) is never in force: see `effectivePayrollMode`.
 *
 * The engine reads the mode ONLY through `effectivePayrollMode` (ruling R-L35, critic L1 code M2): the census in
 * `test/payroll/lohn-l1-effective-mode.test.mjs` fails any other read of `payroll.mode` under `src/`. The refusal
 * below is pure; the accessor reads the setting at call time only, so the import cycle with `settings.ts` (which
 * binds the refusal as the key's rule) holds no value at load time.
 */

import { err } from '../result.js';
import type { Err } from '../result.js';
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';

/** Flipped by slice L12 (US-Q05.7), together with `payroll_mode_switch`. */
export const PAYROLL_INHOUSE_READY = false;

export type PayrollMode = 'off' | 'handoff' | 'inhouse';

/**
 * The refusal of a direct write of `payroll.mode` that would leave `inhouse` in force, or null. Before L12:
 * `payroll_inhouse_not_ready`. From L12: `payroll_switch_required` (only `payroll_mode_switch` writes it, through
 * its own path that does not call this). Any other value (`off`, `handoff`) passes.
 */
export function payrollModeWriteRefusal(value: unknown, ready: boolean = PAYROLL_INHOUSE_READY): Err | null {
  if (value !== 'inhouse') return null;
  return ready
    ? err('payroll_switch_required', {
        key: 'payroll.mode',
        value,
        verb: 'payroll_mode_switch',
        reason: 'in-house payroll is switched on only through payroll_mode_switch, which promotes the shadow payroll after a clean parallel run',
      })
    : err('payroll_inhouse_not_ready', {
        key: 'payroll.mode',
        value,
        reason: 'the in-house payroll engine is being built; until it is complete the book stays on handoff',
      });
}

/**
 * The switch record's table (ruling R-L44): one row per switch, `to_inhouse` or `to_handoff`. No engine code in L1
 * creates it (slice L12 does, with `payroll_mode_switch`, and may add columns); tests create it through one helper
 * (`test/payroll/promotions-support.mjs`) that executes this constant.
 */
export const PAYROLL_PROMOTIONS_DDL = `CREATE TABLE payroll_promotions (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspace(id),
  direction TEXT NOT NULL CHECK (direction IN ('to_inhouse', 'to_handoff')),
  created_at TEXT NOT NULL
)`;

/**
 * Whether the workspace's own completed switch record is in force (rulings R-L37, R-L44): its newest
 * `payroll_promotions` row (by `created_at`, then `rowid`) has the direction `to_inhouse`. A missing table (every book
 * in L1) reads as no switch.
 */
function switchRecordInForce(ctx: WorkspaceContext): boolean {
  const db = ctx.store.db;
  const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payroll_promotions'").get();
  if (table === undefined) return false;
  const newest = db
    .prepare('SELECT direction FROM payroll_promotions WHERE workspace_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get(ctx.workspaceId) as { direction: string } | undefined;
  return newest?.direction === 'to_inhouse';
}

/**
 * THE ONE READ of `payroll.mode` (rulings R-L35, R-L37; US-Q00.G1 census (g)). The mode in force for the engine: `off`
 * for a stored `off`; `inhouse` exactly when the stored value is `inhouse` AND the workspace's own completed switch
 * record is in force (`switchRecordInForce`, L12); else `handoff`. The released build (develop and main before L1)
 * accepted `inhouse` as a stored value ("being built; until then as handoff"), so a book may already hold it; that
 * row stays stored (restore and copy carry history verbatim, `settings_get` and `settings_list` answer it unchanged)
 * but without its own switch record it is never in force, also after `PAYROLL_INHOUSE_READY` flips. In L1 no switch
 * record exists, so a stored `inhouse` always reads `handoff`.
 */
export function effectivePayrollMode(ctx: WorkspaceContext): PayrollMode {
  const stored = getSetting<PayrollMode>(ctx, 'payroll.mode');
  if (stored === 'off') return 'off';
  if (stored === 'inhouse' && switchRecordInForce(ctx)) return 'inhouse';
  return 'handoff';
}
