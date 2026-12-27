/**
 * G23 US-G23.16 and US-G23.18 (D278 decision 2, D281 decision 2, D287 point 3; owner, 17.12.2026): THE PROFILES.
 *
 * A profile sets rights and controls only, never an area's depth (D287 point 3). Nobody has to apply one: the default
 * of every key is the profile `einzelperson` (one person, today's behaviour), so it is not a package at all (applying
 * defaults as a package would pin them, US-G23.16). `team`, `gruppe` (shown «Mehrere Firmen», D287 point 3) and
 * `grossbetrieb` (D281 decision 2) are standard packages a person previews and applies with `config_diff` and
 * `config_apply`; every key stays overridable one by one afterwards. US-G23.18: these three may carry human-only keys
 * (`config_apply` is person only, and the preview marks each human-only item), never an ask-first or non-portable one.
 *
 * `PROFILE_SETTINGS` is the one table: per key, the value in each profile. `einzelperson` must equal the registry
 * default (asserted in `test/customization/profiles-d284.test.mjs`). Only keys that exist are here; a later row of
 * the gap map adds its key when its build lands (US-G23.16, Empty).
 */

import type { SettingValue } from '../../settings/registry.js';
import { SOD_RULES_TEMPLATE } from '../../access/sodTemplate.js';
import { CURRENT_FORMAT_VERSION, PACKAGE_FORMAT, type ConfigPackage } from './package.js';

/** The four profiles, from one person to a large organisation. */
export const PROFILE_IDS = ['einzelperson', 'team', 'gruppe', 'grossbetrieb'] as const;
export type ProfileId = (typeof PROFILE_IDS)[number];

/** The profiles that are packages: everything but `einzelperson`, which is the defaults. */
export const PACKAGED_PROFILE_IDS: readonly ProfileId[] = ['team', 'gruppe', 'grossbetrieb'];

export const PROFILE_LABELS: Readonly<Record<ProfileId, { en: string; 'de-CH': string }>> = {
  einzelperson: { en: 'One person', 'de-CH': 'Einzelperson' },
  team: { en: 'Team', 'de-CH': 'Team' },
  gruppe: { en: 'Several companies', 'de-CH': 'Mehrere Firmen' },
  grossbetrieb: { en: 'Large organisation', 'de-CH': 'Grossbetrieb' },
};

/** Per key, its value in each profile. */
export const PROFILE_SETTINGS: Readonly<Record<string, Readonly<Record<ProfileId, SettingValue>>>> = {
  // D284 point 4, D287 point 5: the agent's two money paths stay as today alone and close from Team on.
  'agent.money_release': { einzelperson: 'allowed', team: 'person_only', gruppe: 'person_only', grossbetrieb: 'person_only' },
  // D281 `act-control-settings`: a control setting needs the settings right from Team on.
  'access.control_settings_owner': { einzelperson: 'as_built', team: 'manage_settings', gruppe: 'manage_settings', grossbetrieb: 'manage_settings' },
  // D281 `sod-amend-self`, `sod-one-key`: the order and the order change are approved by another person from Team on.
  'purchasing.approve_by_other': { einzelperson: 'off', team: 'other_person', gruppe: 'other_person', grossbetrieb: 'other_person' },
  // D278 choice 12 (US-G23.16, the keys that exist): the run, the requisition and the time sheet by another person.
  'creditor_payments.release_by_other': { einzelperson: 'off', team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  // D281 `loh-run-release` (built by the payroll session, PR #173): the net-pay run waits for a second person.
  'payroll.run_release_by_other': { einzelperson: 'off', team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  // D296 (A24 US-A24.9): wage detail stays out of the general ledger from Team on; one person keeps today's lines.
  'payroll.gl_detail': { einzelperson: 'per_person', team: 'summary', gruppe: 'summary', grossbetrieb: 'summary' },
  'requisitions.self_approve': { einzelperson: 'allowed', team: 'forbidden', gruppe: 'forbidden', grossbetrieb: 'forbidden' },
  'time.four_eyes': { einzelperson: 'off', team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  // D285 KR1 (US-A01.K28, pt-line): the project on the booking line from Mehrere Firmen on (ruling KR1-R1:
  // `grossbetrieb` follows `gruppe`).
  'ledger.project_on_line': { einzelperson: 'off', team: 'off', gruppe: 'on', grossbetrieb: 'on' },
  // D285 KR2 (US-A01.K31, rg-required): the per-account cost-centre rule column from Mehrere Firmen on (`grossbetrieb`
  // follows `gruppe`, as KR1-R1). `costing.missing_axis` stays `warn` in every profile (US-A01.K32), so it has no row.
  'costing.account_rules': { einzelperson: 'off', team: 'off', gruppe: 'on', grossbetrieb: 'on' },
  // D00 G1 (US-D00.37, .48, §2c.13): units from Team on, price lists per warehouse for several companies, the
  // second-person price check for a large organisation.
  'items.units': { einzelperson: 'off', team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  'items.units_by_company': { einzelperson: 'off', team: 'off', gruppe: 'on', grossbetrieb: 'on' },
  'items.price.site_scope': { einzelperson: 'off', team: 'off', gruppe: 'on', grossbetrieb: 'on' },
  'items.price.approval': { einzelperson: 'off', team: 'off', gruppe: 'off', grossbetrieb: 'by_other' },
  // D278 choice 12, `gruppe` only: a shorter lifetime for personal API tokens.
  'access.api_token_max_days': { einzelperson: 365, team: 365, gruppe: 90, grossbetrieb: 90 },
  // D278 choice 12 (program ledger row 3, the 25 `team` keys checked against this table, 20.12.2026): the built
  // access keys of the table that were missing here. Nobody gives more rights than they hold; the five typical
  // conflicts are named (the template is the default, so it adds no line to a package) and warn, never block.
  'access.grant_ceiling': { einzelperson: 'off', team: 'own_rights', gruppe: 'own_rights', grossbetrieb: 'own_rights' },
  'access.sod_rules': { einzelperson: SOD_RULES_TEMPLATE, team: SOD_RULES_TEMPLATE, gruppe: SOD_RULES_TEMPLATE, grossbetrieb: SOD_RULES_TEMPLATE },
  'access.sod_mode': { einzelperson: 'off', team: 'warn', gruppe: 'warn', grossbetrieb: 'warn' },
  // US-A24.32: from Team on a role is looked at before it is given.
  'access.preview_as_role': { einzelperson: 'off', team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  // D278 point 4 and critic V: the values `ACCESS_PROFILE_VALUES` (`access/accessRank.ts`) and the registry rows
  // already named for Team and up, which no package carried: a person stays owner, the agent sets up no access.
  'access.anchor_requires_human': { einzelperson: false, team: true, gruppe: true, grossbetrieb: true },
  'access.agent_setup': { einzelperson: 'as_today', team: 'person_only', gruppe: 'person_only', grossbetrieb: 'person_only' },
  'access.menu_by_role': { einzelperson: 'hide', team: 'hide', gruppe: 'hide', grossbetrieb: 'hide' },
};

/** The settings layer of one profile: every key whose value there differs from `einzelperson`. */
export function profileSettings(id: ProfileId): Record<string, SettingValue> {
  const out: Record<string, SettingValue> = {};
  for (const [key, values] of Object.entries(PROFILE_SETTINGS)) {
    if (values[id] !== values.einzelperson) out[key] = values[id];
  }
  return out;
}

/** The three packaged profiles, offered first by `config_standards`. */
export const PROFILE_PACKAGES: readonly ConfigPackage[] = PACKAGED_PROFILE_IDS.map((id) => ({
  format: PACKAGE_FORMAT,
  formatVersion: CURRENT_FORMAT_VERSION,
  meta: { id, label: { ...PROFILE_LABELS[id] } },
  layers: { settings: profileSettings(id), forms: {}, fields: {}, plugins: [] },
}));
