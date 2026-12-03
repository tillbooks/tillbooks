/**
 * D243, cluster R (Kasse): every `cash.*`, `pos.*` and `vouchers.*` settings row, one array per slice, spread
 * into the workspace settings registry (`../settings/registry.ts`) as ONE line, so the four slice builds append
 * to their own file and never to the registry's long array. Type-only imports (no cycle).
 */
import type { SettingDef } from '../settings/registry.js';
import { CASH_BOOK_SETTINGS } from './book/settingDefs.js';
import { CASH_COUNT_SETTINGS } from './count/settingDefs.js';
import { CASH_TAKINGS_SETTINGS } from './takings/settingDefs.js';
import { CASH_POS_SETTINGS } from './pos/settingDefs.js';
import { CASH_ADMIN_SETTINGS } from './admin/settingDefs.js';
import { CASH_TENDER_SETTINGS } from './tenderSettingDefs.js';

export const CASH_SETTINGS: readonly SettingDef[] = [
  ...CASH_TENDER_SETTINGS,
  ...CASH_BOOK_SETTINGS,
  ...CASH_COUNT_SETTINGS,
  ...CASH_TAKINGS_SETTINGS,
  ...CASH_POS_SETTINGS,
  ...CASH_ADMIN_SETTINGS,
];
