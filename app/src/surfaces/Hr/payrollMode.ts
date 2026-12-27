/**
 * D282 point 2 (li-mode): the book's payroll switch as the Studio reads it, from the one shared `settings_list`
 * answer (`useSettingsCatalog`). `off` hides the Lohn page; `handoff` (the default) and `inhouse` show it. While the
 * answer is not in, the default stands, so a book that never touched the switch never loses its Lohn page.
 */
import type { SettingsCatalog } from '../../lib/settings-index';

export type PayrollMode = 'off' | 'handoff' | 'inhouse';

export function payrollModeOf(catalog: Pick<SettingsCatalog, 'settings'> | null): PayrollMode {
  const row = catalog?.settings.find((s) => s.key === 'payroll.mode');
  return row?.value === 'off' || row?.value === 'inhouse' ? row.value : 'handoff';
}
