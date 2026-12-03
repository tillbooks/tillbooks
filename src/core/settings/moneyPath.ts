/**
 * G23 (D230): WHICH SETTINGS ARE MONEY PATH, the one reader.
 *
 * A setting is money path when its change changes what the books do: its dial family is not `customize`
 * (the D172 rule makes a setting that changes what money does name its money family), or its presentation
 * says it widens what the agent may do (`widensAgent`: the grants and the owner's-word rules, whose readers
 * take the code default as a floor, so a moved default would move what is approved without a click), or its
 * registry row declares `moneyPath: true` for a case the family does not say (a receipt booked twice).
 *
 * Every other `customize` key is on the reviewed not-money list in `test/settings/money-path-review.test.mjs`,
 * so a new key reds the gate until it is classified. U3 (`./pin.ts`) and the package's preview read this.
 */

import { presentationOf } from './presentation.js';
import type { SettingDef } from './registry.js';

export function isMoneyPathSetting(def: SettingDef): boolean {
  if (def.dialCapability !== 'customize') return true;
  if (def.moneyPath === true) return true;
  return presentationOf(def.key, def.label).widensAgent === true;
}
