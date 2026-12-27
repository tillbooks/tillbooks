/**
 * D213 (R5, and the security review of 20.11.2026): THE PREFERENCES AN AGENT MAY SET FOR A PERSON, opt-in.
 *
 * `prefs_set { forPerson }` lets the agent arrange the screen of the person it names, while the owner keeps
 * `agent.may_set_person_prefs` on. Only the keys below: look and arrangement that hide nothing and change how
 * no figure reads. Everything else stays the person's own (`pref_not_yours`, reason `person_only`), above all
 * what decides whether something WAITING is shown to the person: an agent that could fold away the waiting
 * list, the Pendenzen filter, the bank list or a menu area could hide its own Vorschläge from the one who
 * approves them. Left out on purpose:
 *  - `attention.filters`, `overview.*`, `bank.focus_list_hidden`, `nav.menu_scope`: what is shown or waits;
 *  - `nav.menu_layout`: it HIDES pages from the menu (`hidden`), Pendenzen and the bank inbox among them (critic,
 *    20.11.2026). The keys that only fold or order the menu stay: one click opens what they fold;
 *  - `appearance.amount_sign`: how an amount reads;
 *  - `area.layout`: the area pages carry key figures;
 *  - `payments.confirm_post`: the person's last look before a payment posts.
 * A new preference is the person's own until it is added here (default deny). Pure data: the Studio may import it.
 */

export const AGENT_MAY_SET_PREFS: ReadonlySet<string> = new Set([
  'appearance.theme',
  'appearance.density',
  'appearance.date_format',
  'appearance.motion',
  'nav.favourite_style',
  'nav.active_rule',
  'nav.group_header_style',
  'nav.favourites',
  'nav.expanded',
  'nav.sections',
  'nav.rail',
  'nav.section_headers',
  'nav.group_open',
  'bank.detail_position',
  'bank.detail_auto_threshold',
  'bank.detail_width',
  'bank.detail_height',
  'bank.booking_view',
  'bank.column_widths',
  // US-G00.17, US-D00.22: where the names of the views, the categories and the price lists stand, and how a phone draws a row. Each
  // value shows the same, in another place.
  'tables.view_names',
  'tables.phone_rows',
  'items.categories_place',
  // D303: the agent's last look at the person's Insights board (when it looked, the newest booking it saw).
  'insights.refresh_state',
]);

/**
 * D303 point 5 (re-critic, 20.12.2026): THE PREFERENCES AN AGENT WRITES ONLY THROUGH THEIR OWN VERBS. The person's
 * Insights board carries the marks that show the agent's new and changed charts until the person has seen them.
 * Through `prefs_set` / `prefs_reset` an agent could write the board with every mark cleared, or wipe it, so the key
 * is NOT in `AGENT_MAY_SET_PREFS`: the generic verbs refuse it (`person_only`, naming the verbs to use), and the
 * `insights_*` verbs write it through `prefsSetThrough`, which marks every change of the agent. A guard test pins
 * `prefsSetThrough` to `src/core/insights/board.ts`. The Umsatz board (`turnover.board`) follows the same rule through the
 * `turnover_*` verbs (`src/core/settlement/turnoverBoard.ts`).
 */
export const AGENT_WRITES_THROUGH: ReadonlyMap<string, readonly string[]> = new Map([
  ['insights.board', ['insights_chart_add', 'insights_chart_update', 'insights_chart_remove', 'insights_board_arrange']],
  ['turnover.board', ['turnover_chart_add', 'turnover_chart_update', 'turnover_chart_remove', 'turnover_board_arrange']],
]);
