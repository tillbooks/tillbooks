/**
 * D241 an-perm-setup (US-H00.12): categories and depreciation methods behind their own right.
 *
 * Under `assets.setup_right` (off by default, D172) the asset category writes (`asset_category_create`,
 * `_update`, `_archive`) and the method switch (`asset_depreciation_method_set_enabled`) also need the
 * A24 capability `assets.setup`, asserted in the engine because the boundary gate sees the input and
 * never the settings (the `unlock_period` state-dependent shape). The master-data right those verbs
 * declare stays in force: the setting narrows who may change the basis of every asset's charge, it
 * never widens it. Off answers nothing, so a book that never turned it on behaves exactly as before.
 *
 * The refusal is the padlock every other assets verb returns: `permission_denied` naming the right,
 * returned before anything is written.
 */

import type { WorkspaceContext } from '../context.js';
import type { Result } from '../result.js';
import { getSetting } from '../settings/settings.js';

export const ASSETS_SETUP_SETTING = 'assets.setup_right';

/** The refusal when the setting is on and the caller lacks `assets.setup`; undefined when the write may go on. */
export function assetsSetupDenied(ctx: WorkspaceContext): Result | undefined {
  if (getSetting<boolean>(ctx, ASSETS_SETUP_SETTING) !== true) return undefined;
  const capable = ctx.capabilities.assert('assets.setup');
  return capable.ok ? undefined : capable;
}
