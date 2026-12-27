/**
 * D281 `act-control-settings` (owner, 17.12.2026): A SETTING THAT CAN WEAKEN A CONTROL IS CHANGED BY WHOEVER HOLDS
 * THE SETTINGS RIGHT, NOT BY WHOEVER RUNS THE CONTROLLED ACT.
 *
 * Each setting is owned by one right (`owningCapability`): the payment-run four eyes and its threshold by `pay`, the
 * bill threshold by `post`, the wage-file gate by `hr.manage`. So a payer could switch the four eyes off and then
 * release their own run. Under `access.control_settings_owner = manage_settings` (the profiles Team, Mehrere Firmen,
 * Grossbetrieb) a change of a key listed here also needs `manage_settings`, in the engine, on every path that writes
 * a setting (`settings_set`, `settings_reset`, a Vorschlag a person approves, `config_apply`). The default `as_built`
 * is today: the key's own right decides alone. The owner holds both, so a one-person book sees nothing.
 *
 * The check is state dependent (it reads a setting), so it cannot sit at the A24 boundary, which sees only the input
 * (`actionCapabilities.ts`, "WHAT A DECLARATION PROMISES"): the boundary asks the key's own right, the engine asks
 * this one in addition, and the refusal names `manage_settings`.
 */

import type { WorkspaceContext } from '../context.js';
import { err, type Result } from '../result.js';
import { getSetting } from '../settings/settings.js';

/** The setting that decides who changes the keys below. */
export const CONTROL_SETTINGS_OWNER_SETTING = 'access.control_settings_owner';

/**
 * The keys that switch a control off or loosen it: four eyes, approval thresholds and their comparison, the IBAN
 * confirmation, the wage-file gate, the agent's money release and the owner's-word rules. Every name is a live key
 * (asserted in `test/access/governance-d281.test.mjs`); a new control key joins here in the build that adds it.
 */
export const CONTROL_SETTING_KEYS: readonly string[] = [
  'approvals.threshold_rule',
  'approvals.cancel_bookings',
  'bills.approval_threshold_minor',
  'creditor_payments.release_threshold_minor',
  'creditor_payments.release_by_other',
  'purchasing.approval_threshold_rappen',
  'purchasing.amendment_approval_rappen',
  'purchasing.approve_by_other',
  'requisitions.approval_threshold_rappen',
  'requisitions.unpriced_approval',
  'requisitions.self_approve',
  'requisitions.approvers',
  'time.four_eyes',
  'spesen.self_approval',
  'vendors.iban_change_confirm',
  'vendors.new_iban_confirm',
  'payroll.wage_file_gate',
  'access.agent_record_scope',
  // D321: where a rule may copy personnel data, and whose rights an edited rule runs with.
  'automation.personnel_flow',
  'automation.edit_keeps_author',
  'files.personnel_relink',
  'agent.money_release',
  'agent.approve_on_owner_word',
  'agent.owner_word_excluded',
  // D00 G1 (US-D00.48, row preis-approve): the second-person check of a list price.
  'items.price.approval',
];

const CONTROL_SET: ReadonlySet<string> = new Set(CONTROL_SETTING_KEYS);

/** Whether `key` is a control key. */
export function isControlSetting(key: string): boolean {
  return CONTROL_SET.has(key);
}

/**
 * The refusal when this book wants the settings right for `key` and the caller lacks it, or null. Reading the
 * owner setting never throws past here: an unreadable value is today's `as_built`, because the key's own right has
 * already been asserted by the caller.
 */
export function controlSettingRefusal(ctx: WorkspaceContext, key: string): Result<never> | null {
  if (!isControlSetting(key)) return null;
  let mode: string | undefined;
  try {
    mode = getSetting<string>(ctx, CONTROL_SETTINGS_OWNER_SETTING);
  } catch {
    return null;
  }
  if (mode !== 'manage_settings') return null;
  const capable = ctx.capabilities.assert('manage_settings');
  if (capable.ok) return null;
  return err('permission_denied', {
    capability: 'manage_settings',
    reason: 'control_setting',
    key,
    setting: CONTROL_SETTINGS_OWNER_SETTING,
    hint: 'in this book a control setting is changed by whoever holds the settings right',
  });
}
