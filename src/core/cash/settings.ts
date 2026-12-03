/**
 * D243, cluster R (Kasse): the one accessor for the `cash.*`, `pos.*` and `vouchers.*` settings. Each key is a
 * row in a slice's `settingDefs.ts`; `cashSetting` answers the value in force (the stored override or the
 * registry default) and throws only for a key the registry does not know, which is a build error.
 */
import type { WorkspaceContext } from '../context.js';
import { getSetting } from '../settings/settings.js';
import type { SettingValue } from '../settings/registry.js';

export function cashSetting<T extends SettingValue = SettingValue>(ctx: WorkspaceContext, key: string): T {
  return getSetting<T>(ctx, key);
}
