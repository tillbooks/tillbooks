/**
 * WHICH READ OPENS WHICH STUDIO PAGE: the one table behind a menu that shows a person what she can open.
 *
 * Each page of the Studio's catalogue (`SURFACE_CATALOG`, `app/src/app/nav.ts`) names the VERB it loads first,
 * never a right. The right is the verb's own rule in `CAPABILITY_FOR_ACTION`, read by `pageCapabilities`, so it is
 * typed once and a changed gate changes the menu with it. `scripts/generate-command-source.mjs` projects the
 * result into `app/src/lib/page-access.generated.json`, the file the Studio reads.
 *
 * COURTESY, NEVER THE GATE. A page left out of the menu still opens by its link and shows the padlock; the engine
 * refuses the read either way.
 *
 * ONE PART THAT WORKS KEEPS THE PAGE. A page with tabs or cards under different rights has one way per right
 * (`anyOf`): whoever can use one of them finds the page. The parts, each with its read, are written out in
 * `PAGE_PARTS` of `test/access/page-reads.test.mjs`; a part that is no way in is named there with its reason.
 *
 * HELD BY TESTS. `test/access/page-reads.test.mjs` asks the real engine for every page: a seat with only the derived
 * rights gets the read, a seat with every other right is refused, and the rights of each part open the page.
 * `app/src/app/page-access.test.tsx` holds that every catalogue page has a row here and that the page really makes a
 * read its row names.
 */
import { requiredCapabilitiesFor } from './actionCapabilities.js';
import type { Capability } from './capabilities.js';
import { ENTITY_KINDS } from '../customization/entities.js';
import { MEASURE_DEFS } from '../insights/spec.js';

/**
 * One verb a page asks (a read, or the act the page is for); `input` only where the verb's rule reads it. `needs` only for a
 * verb whose rule stands in the engine beside its own table (an Insights measure), read from that table.
 */
export interface PageRead {
  readonly verb: string;
  readonly needs?: readonly Capability[];
  readonly input?: Readonly<Record<string, unknown>>;
}

/** The reads that open a page together: a person needs the right of each. */
export type PageWay = readonly PageRead[];

/** `everyone`: the page needs no right (its reads answer each person with her own part). Else any one way opens it. */
export type PageOpening = 'everyone' | readonly PageWay[];

const by = (...verbs: string[]): readonly PageWay[] => [verbs.map((verb) => ({ verb }))];
const anyOf = (...verbs: string[]): readonly PageWay[] => verbs.map((verb) => [{ verb }]);

export const PAGE_READS: Readonly<Record<string, PageOpening>> = {
  // --- the person's own pages: the read answers everyone, each part under its own right -------------
  overview: 'everyone',
  attention: 'everyone',
  search: 'everyone',
  // Both read `settings_list` first, which refuses a person without the right to read the company's settings; her own
  // preferences (`prefs_list`) stand on the same page and answer everyone, so neither is left out of a menu.
  'my-settings': 'everyone',
  'settings-home': 'everyone',
  'first-run': 'everyone',

  // The board (D303) is the person's own, its charts are not: whoever can read one measure's figures has a chart to see,
  // and a person who can read none would stand before an empty board.
  insights: MEASURE_DEFS.map((def) => [
    { verb: 'insights_board_get' },
    { verb: 'insights_chart_data', input: { chart: { measure: def.measure, groupBy: def.groupings[0] } }, needs: def.requires },
  ]),

  // --- agent and tasks --------------------------------------------------------------------------------
  // Gespräche and Vorschläge read the books, Berechtigungen is the dial holder's; Verbindung (`delivery_status`, the
  // address and the client set-up) answers everyone.
  agent: 'everyone',
  tasks: by('tasks_list'),
  correspondence: by('mail_threads_list'),
  einrichten: by('setup_status'),

  // --- the settings pages ----------------------------------------------------------------------------
  setup: by('get_company_profile'),
  // One panel per right: offline proof, sync, backups, diagnostics.
  operations: anyOf('egress_status', 'get_sync_contract', 'list_backups', 'get_diagnostics'),
  members: by('list_members'),
  konzern: by('ic_vat_map_list'),
  'konzern-settings': by('ic_vat_map_list'),
  // One "Datensatz" at a time, each under its own reading right: the contact's fields first, the Deals' for who reads Deals.
  customization: ENTITY_KINDS.map(({ kind }) => [{ verb: 'list_field_defs', input: { entityKind: kind } }]),
  forms: by('forms_list'),
  configuration: by('config_export'),
  automations: by('list_automation_rules'),
  extensions: by('list_plugins'),
  'writing-style': by('voice_profiles_list'),
  hausbuch: by('hausbuch_notes'),
  'document-templates': by('list_document_templates'),
  'contact-templates': by('contact_templates'),
  dispatch: by('list_dispatches'),
  migration: by('migration_list_plans'),
  environments: by('env_list'),
  onboarding: by('get_onboarding_progress'),
  'opening-balance': by('get_opening_balances'),

  // --- projects and people ---------------------------------------------------------------------------
  projects: by('project_list'),
  // Zeit, and under the billing right Nicht verrechnet and Mandate.
  time: anyOf('time_list', 'billing_unbilled_preview'),
  // Lohn, Abrechnungen are bookings: the right to read the books is enough for them.
  personal: anyOf('hr_employee_list', 'list_payroll_settlements'),

  // --- master data, stock and assets -----------------------------------------------------------------
  accounts: by('list_accounts'),
  contacts: by('list_contacts'),
  items: by('list_items'),
  prices: by('list_items'),
  files: by('files_search'),
  inventory: by('inventory_balance_by_location'),
  warehouses: by('warehouse_list'),
  'lot-serial-tracking': by('list_items'),
  'inventory-movements': by('list_items'),
  'inventory-valuation': by('list_items'),
  'inventory-valuation-runs': by('inventory_valuation_list'),
  'stock-repeats': by('stock_repeat_list'),
  containers: by('container_balance'),
  'cycle-counts': by('inventory_stocktake_list'),
  'inventory-adjustments': by('inventory_adjust_list'),
  'inventory-reason-codes': by('inventory_reason_list'),
  'inventory-alerts': by('inventory_alerts'),
  // One page (assets-3): the register, and under the books right its Läufe and what opens from them.
  assets: anyOf('asset_list', 'asset_depreciation_run_list'),
  'asset-categories': by('asset_category_list'),
  'asset-locations': by('asset_location_list'),
  'asset-maintenance': by('asset_list'),
  depreciation: by('asset_list'),
  'depreciation-runs': by('asset_depreciation_run_list'),
  'asset-reconciliation': by('asset_reconciliation_report'),
  // Register and Prognose read the master data; Anlagespiegel, Zugänge and Abgänge read the books.
  'asset-reports': anyOf('asset_register_report', 'asset_schedule_report'),

  // --- sales -----------------------------------------------------------------------------------------
  deals: by('deals_list'),
  forecast: by('forecast_weighted_pipeline'),
  quotes: by('quotes_list'),
  'sales-orders': by('sales_order_list'),
  documents: by('list_documents'),
  'open-items': by('list_open_items'),
  dunning: by('list_dunning_runs'),
  // Serien, and Mandate under the billing right.
  recurring: anyOf('list_recurring_schedules', 'retainer_list'),
  payments: by('list_payments'),
  // The figures read the books; the settlement events are for who may post.
  umsatz: anyOf('turnover_summary', 'settlement_review'),

  // --- purchasing ------------------------------------------------------------------------------------
  requisitions: by('requisition_list'),
  purchasing: by('po_list'),
  'po-versions': by('po_list'),
  'goods-receipts': by('goods_receipt_list'),
  'landed-costs': by('landed_cost_list'),
  'supplier-returns': by('supplier_return_list'),
  'three-way-match': by('match_three_way_exceptions'),
  'procurement-analytics': by('procurement_open_commitments'),
  'capture-inbox': by('list_captures'),
  bills: by('list_vendor_bills'),
  'creditor-payments': by('list_payable'),

  // --- bank and books --------------------------------------------------------------------------------
  // The list needs its accounts first: refused either one, the page is the padlock.
  'bank-inbox': by('list_bank_accounts', 'list_bank_inbox'),
  'bank-accounts': by('list_bank_accounts'),
  // Who may sell but not see the cash keeps the counter sale, alone on the page.
  kasse: anyOf('list_cash_registers', 'pos_sale_post'),
  journal: by('list_journal'),
  periods: by('closing_overview'),
  // The rates only: the revaluation at the end of a period is a step of Abschluss (`periods`, `closing_get`).
  fx: by('list_exchange_rates'),
  mwst: by('vat_periods'),
  vat: by('vat_config'),
  // The statements, and the own reports on the same shelf.
  reports: anyOf('trial_balance', 'reports_list'),
  // Reads the books, and shows the padlock without the right to review (`approve_entry`).
  review: by('review_checks', 'approve_entry'),
  // The journal, and the MWST figures.
  export: anyOf('export_journal', 'export_vat'),
};

/**
 * THE TABS THAT STAND UNDER DIFFERENT RIGHTS, in their order on the page, each with its first read (ui87, A5). A page
 * opens on the first of them the person may read (`useLandingTab`, app/src/lib/page-access.ts); a refused tab chosen by
 * address or click shows its padlock. A page whose tabs all stand under one right is not here. `personal.lohn` are the
 * tabs inside Lohn.
 */
export const PAGE_TABS: Readonly<Record<string, Readonly<Record<string, PageOpening>>>> = {
  agent: {
    gespraeche: by('list_agent_sessions'),
    vorschlaege: by('list_drafted_actions'),
    berechtigungen: by('agent_trust_summary'),
    verbindung: 'everyone',
  },
  customization: Object.fromEntries(ENTITY_KINDS.map(({ kind }) => [kind, [[{ verb: 'list_field_defs', input: { entityKind: kind } }]]])),
  personal: {
    employees: by('hr_employee_list'),
    absences: by('hr_absence_list'),
    claims: by('expense_claim_list'),
    lohn: anyOf('list_payroll_handoffs', 'list_payroll_settlements'),
  },
  'personal.lohn': {
    // The list answers without the wages, the page is made of them.
    run: [[{ verb: 'list_payroll_runs' }, { verb: 'payroll_run_get', needs: ['hr.payroll', 'hr.sensitive'] }]],
    month: by('list_payroll_handoffs'),
    settle: by('list_payroll_settlements'),
    people: by('hr_employee_list'),
    year: by('payroll_year'),
  },
  assets: { register: by('asset_list'), runs: by('asset_depreciation_run_list') },
  'asset-reports': {
    register: by('asset_register_report'),
    schedule: by('asset_schedule_report'),
    forecast: by('asset_depreciation_forecast'),
    disposals: by('asset_disposal_summary'),
    acquisitions: by('asset_acquisition_summary'),
    nbv: by('asset_nbv_summary'),
    endOfLife: by('asset_end_of_life_list'),
    taxSchedule: by('asset_tax_schedule_report'),
    taxAllowable: by('asset_tax_allowable_report'),
    anhang: by('asset_anhang_report'),
    insurance: by('asset_insurance_list'),
    import: by('asset_import_check'),
  },
  time: { time: by('time_list'), bill: by('billing_unbilled_preview'), ret: by('retainer_list') },
  recurring: { serien: by('list_recurring_schedules'), mandate: by('retainer_list') },
  reports: { statements: by('balance_sheet'), own: by('reports_list') },
  export: { journal: by('export_journal'), statements: by('export_statements'), vat: by('export_vat') },
};

/**
 * The rights that open `navId`: null for everyone, else the ways, each the rights it needs together. Two ways that
 * ask the same rights are one. An unknown page throws: a page without a row is a mistake, not an open door.
 */
export function pageCapabilities(navId: string): readonly (readonly Capability[])[] | null {
  const opening = PAGE_READS[navId];
  if (opening === undefined) throw new Error(`No first read declared for the Studio page "${navId}" (src/core/access/pageReads.ts).`);
  return waysOf(opening);
}

/** The rights that open one row of `PAGE_READS` or `PAGE_TABS`. */
export function waysOf(opening: PageOpening): readonly (readonly Capability[])[] | null {
  if (opening === 'everyone') return null;
  const ways = new Map<string, readonly Capability[]>();
  for (const way of opening) {
    const needs = [...new Set(way.flatMap((read) => read.needs ?? requiredCapabilitiesFor(read.verb, { ...read.input })))].sort();
    if (needs.length === 0) return null;
    ways.set(needs.join('+'), needs);
  }
  return [...ways.values()];
}
