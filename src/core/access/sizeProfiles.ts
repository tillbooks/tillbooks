/**
 * D278, D281, D287 point 3: THE SIZE PROFILES' CONTROL VALUES, one row per setting a profile changes.
 *
 * A size profile (`einzelperson`, `team`, `gruppe` shown as «Mehrere Firmen», `grossbetrieb`) sets rights and
 * controls only, never an area's depth (D287 point 3). The profiles themselves are not applied yet (the querschnitt
 * row `pak-explicit`: a profile applies only when a person picks it, TILL never sets one itself). Until then this is
 * the single declared list a profile will apply, so every run that adds a control names its profile values here
 * rather than in prose. `einzelperson` is every key's registry default and is not restated.
 *
 * A leaf module: it imports only the registry's types, and `test/settings/size-profiles.test.mjs` asserts every
 * value fits its key's schema, that this list says exactly what the applied packages say (`PROFILE_SETTINGS`,
 * `customization/package/profiles.ts`, every value that differs from `einzelperson`), and that every built key of
 * G23's `team` and `gruppe` tables (US-G23.16, program ledger row 3) carries the table's value here.
 */

export const SIZE_PROFILES = ['einzelperson', 'team', 'gruppe', 'grossbetrieb'] as const;
export type SizeProfile = (typeof SIZE_PROFILES)[number];

export const SIZE_PROFILE_VALUES: Readonly<Record<string, Readonly<Partial<Record<Exclude<SizeProfile, 'einzelperson'>, string | number | boolean>>>>> = {
  // D281 (loh-run-release, F6): the net-pay run waits for another person's release from Team on.
  'payroll.run_release_by_other': { team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  // D296: wage detail stays out of the general ledger from Team on.
  'payroll.gl_detail': { team: 'summary', gruppe: 'summary', grossbetrieb: 'summary' },
  // D284 point 4, D287 point 5: the agent's money paths close from Team on.
  'agent.money_release': { team: 'person_only', gruppe: 'person_only', grossbetrieb: 'person_only' },
  // D281 `act-control-settings`: a control setting needs the settings right from Team on.
  'access.control_settings_owner': { team: 'manage_settings', gruppe: 'manage_settings', grossbetrieb: 'manage_settings' },
  // D278 choice 12 (G23 US-G23.16, the `team` table): the built keys, with the table's values.
  'purchasing.approve_by_other': { team: 'other_person', gruppe: 'other_person', grossbetrieb: 'other_person' },
  'creditor_payments.release_by_other': { team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  'requisitions.self_approve': { team: 'forbidden', gruppe: 'forbidden', grossbetrieb: 'forbidden' },
  'time.four_eyes': { team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  'access.grant_ceiling': { team: 'own_rights', gruppe: 'own_rights', grossbetrieb: 'own_rights' },
  'access.sod_mode': { team: 'warn', gruppe: 'warn', grossbetrieb: 'warn' },
  // US-A24.32: from Team on a role is looked at before it is given.
  'access.preview_as_role': { team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  // D278 point 4 and critic V: a person stays owner, the agent sets up no access.
  'access.anchor_requires_human': { team: true, gruppe: true, grossbetrieb: true },
  'access.agent_setup': { team: 'person_only', gruppe: 'person_only', grossbetrieb: 'person_only' },
  // D278 choice 12, `gruppe` table: a shorter lifetime for personal API tokens.
  'access.api_token_max_days': { gruppe: 90, grossbetrieb: 90 },
  // B03, A02: projects on the line and account rules, from several companies on.
  'ledger.project_on_line': { gruppe: 'on', grossbetrieb: 'on' },
  'costing.account_rules': { gruppe: 'on', grossbetrieb: 'on' },
  // D00 G1, G3: units, prices per warehouse, and the second person on a list price.
  'items.units': { team: 'on', gruppe: 'on', grossbetrieb: 'on' },
  'items.units_by_company': { gruppe: 'on', grossbetrieb: 'on' },
  'items.price.site_scope': { gruppe: 'on', grossbetrieb: 'on' },
  'items.price.approval': { grossbetrieb: 'by_other' },
};
