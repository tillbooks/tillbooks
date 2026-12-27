/**
 * start-1 (22.12.2026): THE PAGE TABLE IS TRUE, asked of the real engine.
 *
 * `src/core/access/pageReads.ts` names, per Studio page, the verb the page loads first; the right is that verb's own
 * rule. The menu leaves out what the derived right does not open, so a wrong row would hide a page a person can
 * open (or show one she cannot). For every page: a seat holding ONLY the derived rights gets the first read, a seat
 * holding EVERY OTHER right is refused, and a page for everyone answers a seat that holds nothing it names.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { requiredCapabilitiesFor } from '../../dist/core/access/actionCapabilities.js';
import { CAPABILITY_IDS } from '../../dist/core/access/capabilities.js';
import { ENTITY_KINDS } from '../../dist/core/customization/entities.js';
import { PAGE_READS, PAGE_TABS, pageCapabilities, waysOf } from '../../dist/core/access/pageReads.js';
import { getAction } from '../../dist/api/registry.js';
import { resolveServedActor } from '../../dist/api/session.js';
import { handleRest } from '../../dist/api/rest.js';
import { freshDeps, mintWorkspace } from '../api/support.mjs';

/** What a read needs besides the workspace, as the page itself sends it. */
const PAGE_INPUT = {
  dashboard_overview: { from: '2026-07-01', to: '2026-07-31' },
  trial_balance: { periodStart: '2026-01-01', periodEnd: '2026-07-31' },
  review_checks: { period: '2026-07' },
  export_journal: { period: '2026-07' },
  export_vat: { period: '2026-Q3', format: 'csv' },
  asset_schedule_report: { year: '2026' },
  turnover_summary: { from: '2026-07-01', to: '2026-07-31' },
  // No such entry: past the gate the answer is `not_found`, and nothing is written.
  pos_sale_post: { registerId: 'reg_none', lines: [{ description: 'Kaffee', quantity: 1, unitPriceMinor: 450 }], idempotencyKey: 'none' },
  approve_entry: { entryId: 'je_none', idempotencyKey: 'none' },
};

/**
 * The read that answers everyone on a page open to everyone. `search` reads nothing until the person types. The two
 * settings pages read `settings_list` first, which REFUSES a person without the right to read the company's settings;
 * they are open to everyone for the person's own preferences (`prefs_list`), and the test says both.
 */
const EVERYONE_READS = {
  overview: 'dashboard_overview',
  attention: 'attention_list',
  search: null,
  'my-settings': 'prefs_list',
  'settings-home': 'prefs_list',
  'first-run': 'list_workspaces',
  agent: 'delivery_status',
};

/**
 * EVERY PAGE WITH MORE THAN ONE PART: its tabs and cards, each with the read behind it. One part that works is enough
 * for the page to stay in the menu, so each part's own rights must open the page. Read from the running Studio on
 * 22.12.2026, develop at 9c89f0ed4 (each page mounted with every right, every tab clicked); written here, never derived from the table, so a
 * page that loses one of its ways turns this red. A fourth entry names the rights where the engine asks for them itself. A page not named here has one part and may have one way only.
 */
const FIELD_KINDS = ENTITY_KINDS.map(({ kind }) => [`Datensatz ${kind}`, 'list_field_defs', { entityKind: kind }]);
const PAGE_PARTS = {
  agent: [['Gespräche', 'list_agent_sessions'], ['Vorschläge', 'list_drafted_actions'], ['Berechtigungen', 'get_agent_dial'], ['Verbindung', 'delivery_status']],
  setup: [['Profil', 'get_company_profile'], ['Änderungen', 'get_company_profile']],
  einrichten: [['Schritte', 'setup_status'], ['Dein Betrieb', 'get_company_profile']],
  operations: [['Offline-Nachweis', 'egress_status'], ['Sync', 'get_sync_contract'], ['Umzug', 'get_move_state'], ['Sicherungen', 'list_backups'], ['Datenübernahmen', 'implementation_project_list'], ['Diagnose', 'get_diagnostics'], ['Rückmeldungen', 'list_feedback']],
  insights: [
    ['Nettoerlöse', 'insights_chart_data', { chart: { measure: 'revenue', groupBy: 'month' } }, ['read_books']],
    ['Debitoren nach Alter', 'insights_chart_data', { chart: { measure: 'ar_aging', groupBy: 'bucket' } }, ['read_sales']],
    ['MWST-Schuld', 'insights_chart_data', { chart: { measure: 'vat_due', groupBy: 'quarter' } }, ['read_vat']],
    ['Bankbestand', 'insights_chart_data', { chart: { measure: 'bank_balance', groupBy: 'none' } }, ['read_books', 'read_master_data']],
  ],
  members: [['Personen', 'list_members'], ['Rollen', 'list_roles']],
  customization: FIELD_KINDS,
  automations: [['Regeln', 'list_automation_rules'], ['Verlauf', 'list_automation_runs']],
  personal: [['Mitarbeitende', 'hr_employee_list'], ['Abwesenheiten', 'hr_absence_list'], ['Spesen', 'expense_claim_list'], ['Lohn, Lohnmonate', 'list_payroll_handoffs'], ['Lohn, Abrechnungen', 'list_payroll_settlements'], ['Lohn, Lohnjahr', 'payroll_year']],
  time: [['Zeit', 'time_list'], ['Nicht verrechnet', 'billing_unbilled_preview'], ['Mandate', 'retainer_list']],
  assets: [['Register', 'asset_list'], ['Läufe', 'asset_depreciation_run_list'], ['Abstimmung', 'asset_reconciliation_report']],
  items: [['Katalog', 'list_items'], ['Preislisten', 'price_lists_list']],
  inventory: [['Bestand', 'inventory_balance_by_location'], ['Inventur', 'inventory_stocktake_list'], ['Bewertung', 'inventory_valuation_list'], ['Lagerorte', 'warehouse_list']],
  'inventory-alerts': [['Alarme', 'inventory_alerts'], ['Bestandsposition', 'inventory_stock_position'], ['Tiefe Bestände', 'inventory_low_stock'], ['Nachbestellen', 'inventory_reorder_candidates'], ['Ladenhüter', 'inventory_slow_movers'], ['Anomalien', 'inventory_anomalies'], ['Bewertungsstatus', 'inventory_valuation_status'], ['Inventuren', 'inventory_cycle_count_status']],
  'asset-reports': [['Register', 'asset_register_report'], ['Anlagespiegel', 'asset_schedule_report'], ['Prognose', 'asset_depreciation_forecast'], ['Abgänge', 'asset_disposal_summary'], ['Zugänge', 'asset_acquisition_summary'], ['Buchwert', 'asset_nbv_summary'], ['Nutzungsende', 'asset_end_of_life_list'], ['Steuer', 'asset_tax_schedule_report'], ['Anhang', 'asset_anhang_report']],
  'open-items': [['Nach Beleg', 'list_open_items'], ['Nach Kunde', 'aging_report']],
  recurring: [['Serien', 'list_recurring_schedules'], ['Mandate', 'retainer_list']],
  umsatz: [['Zahlen', 'turnover_summary'], ['Perioden', 'settlement_periods'], ['Ereignisse', 'settlement_review']],
  'procurement-analytics': [['Verpflichtungen', 'procurement_open_commitments'], ['Ausnahmen', 'procurement_match_status'], ['Ausgaben', 'procurement_spend_summary'], ['Scorecards', 'procurement_supplier_scorecard'], ['Anforderungen', 'procurement_requisition_pipeline'], ['GR/IR', 'procurement_grir_clearing'], ['Abweichung', 'procurement_landed_cost_variance'], ['Durchlauf', 'procurement_po_cycle'], ['Anomalien', 'procurement_anomalies']],
  'creditor-payments': [['Zahlungslauf', 'list_payable'], ['Zahlungsplanung', 'liquidity_skonto_list']],
  kasse: [['Kassenbuch', 'cash_book'], ['Kassensturz', 'list_cash_counts'], ['Tagesumsatz', 'list_cash_takings'], ['Kassen', 'list_cash_registers'], ['Verkauf', 'pos_sale_post']],
  journal: [['Journal', 'list_journal'], ['Archiv', 'gl_archive_query']],
  periods: [['Monate und Jahre', 'closing_overview'], ['Ein Monat', 'closing_get'], ['Fremdwährung', 'fx_revaluation'], ['Checklisten', 'checklist_list'], ['Abgrenzungen', 'accrual_list'], ['Rückstellungen', 'provision_list'], ['Sperren', 'list_period_locks'], ['Verlauf', 'get_audit_log']],
  vat: [['Methode', 'vat_config'], ['Codes', 'vat_codes'], ['Saldosteuersatz', 'vat_saldo_generations']],
  reports: [['Saldenbilanz', 'trial_balance'], ['Bilanz', 'balance_sheet'], ['Erfolgsrechnung', 'income_statement'], ['Kontoblatt', 'general_ledger'], ['Eigene Berichte', 'reports_list']],
  export: [['Journal', 'export_journal'], ['MWST-Zahlen', 'export_vat']],
};

/**
 * Parts whose right does NOT keep the page in the menu, each with the reason. The page shows the padlock before its
 * tabs, so the part cannot be reached with that right alone; or the part says nothing a person comes for.
 */
const NOT_A_WAY = [
  ['setup', 'list_workspaces', 'Firmen: every person sees her own companies in the switcher; the page is the padlock without the profile'],
  ['projects', 'costing_pl_list', 'the figures beside the project list, which is the padlock without its right'],
  ['sales-orders', 'deals_list', 'Pipeline has its own page row (deals); this one is the padlock without read_sales'],
  ['sales-orders', 'forecast_weighted_pipeline', 'Prognose has its own page row (forecast)'],
  ['periods', 'list_bank_inbox', 'the bank step inside a month: without read_books the whole page is the padlock'],
  ['mwst', 'vat_settlement_preview', 'below the return: without read_vat the whole page is the padlock'],
  ['operations', 'delivery_status', 'one line of status between six panels; Agent, Verbindung shows the same to everyone'],
];

function world() {
  const deps = freshDeps();
  const { workspaceId, accId } = mintWorkspace(deps);
  const run = (d, verb, input = {}) => getAction(verb).run(d, { workspaceId, ...input });
  const served = (subject) => {
    const id = resolveServedActor(deps.store, subject);
    return { ...deps, actor: id.actor, subject: id.subject, identitySource: id.identitySource };
  };
  let n = 0;
  const seat = (inviter, role) => {
    n += 1;
    const email = `p${n}@muster.example`;
    const invited = run(inviter, 'invite_member', { email, role, idempotencyKey: `inv${n}` });
    assert.equal(invited.ok, true, JSON.stringify(invited));
    const accepted = run(served(email), 'accept_invite', { token: invited.token, idempotencyKey: `acc${n}` });
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    return served(email);
  };
  const owner = seat({ ...deps, actor: 'studio' }, 'owner');
  // The MWST pages answer once the book states its method; before that the read says so, which is no refusal of a right.
  const vat = run(owner, 'vat_configure', { method: 'effektiv', timing: 'soll', registered: true, idempotencyKey: 'vat' });
  assert.equal(vat.ok, true, JSON.stringify(vat));
  // The liquidity chart starts from a bank account.
  const bank = run(owner, 'create_bank_account', { name: 'Kontokorrent', iban: 'CH93 0076 2011 6238 5295 7', currency: 'CHF', ledgerAccountId: accId('1020'), idempotencyKey: 'bank' });
  assert.equal(bank.ok, true, JSON.stringify(bank));
  // Wiederholungen and Gebinde answer once the company switched them on; off, the read says so, which is no refusal of a right.
  const repeats = run(owner, 'settings_set', { key: 'stock.repeats', value: 'on', idempotencyKey: 'stock-repeats' });
  assert.equal(repeats.ok, true, JSON.stringify(repeats));
  const deposits = run(owner, 'settings_set', { key: 'containers.deposits', value: 'on', idempotencyKey: 'containers-deposits' });
  assert.equal(deposits.ok, true, JSON.stringify(deposits));
  const byRights = new Map();
  /** One seat per set of rights: a custom role with exactly these. */
  const seatWith = (rights) => {
    const key = [...rights].sort().join('+');
    const known = byRights.get(key);
    if (known !== undefined) return known;
    const made = run(owner, 'define_role', { name: `Rolle ${byRights.size + 1}`, capabilities: [...rights], idempotencyKey: `role:${key}` });
    assert.equal(made.ok, true, `${key}: ${JSON.stringify(made)}`);
    assert.deepEqual([...made.capabilities].sort(), [...rights].sort(), 'the role holds exactly these rights');
    const actor = seat(owner, made.roleId);
    byRights.set(key, actor);
    return actor;
  };
  return { deps, workspaceId, run, served, owner, seatWith };
}

const w = world();
const readInput = (read) => ({ ...PAGE_INPUT[read.verb], ...read.input });
/** A read answers. The two acts in the table get past the right and no further: an entry that does not exist, a counter sale that is off. */
const answers = (verb, res) => (getAction(verb).kind === 'write' ? ['not_found', 'module_disabled'].includes(res.error) : res.ok === true);
const opensWith = (navId, rights) => {
  const ways = pageCapabilities(navId);
  return ways === null || ways.some((needs) => needs.every((right) => rights.includes(right)));
};

for (const [navId, opening] of Object.entries(PAGE_READS)) {
  if (opening === 'everyone') {
    test(`${navId}: a seat with an unrelated right only gets the first read`, () => {
      assert.equal(pageCapabilities(navId), null);
      assert.ok(navId in EVERYONE_READS, `${navId} is open to everyone: name its first read here`);
      const verb = EVERYONE_READS[navId];
      if (verb === null) return;
      const res = w.run(w.seatWith(['spesen.submit']), verb, PAGE_INPUT[verb]);
      assert.equal(res.ok, true, `${verb}: ${JSON.stringify(res)}`);
    });
    continue;
  }

  test(`${navId}: the derived right opens the first read, every other right does not`, () => {
    const ways = pageCapabilities(navId);
    assert.ok(ways !== null && ways.length > 0, `${navId} names a verb that needs no right: declare it 'everyone'`);
    for (const way of opening) {
      const rights = ways.find((needs) => way.every((read) => {
        const res = w.run(w.seatWith(needs), read.verb, readInput(read));
        return answers(read.verb, res);
      }));
      assert.ok(rights !== undefined, `${navId}: no derived right opens ${way.map((r) => `${r.verb} ${JSON.stringify(w.run(w.seatWith(ways[0]), r.verb, readInput(r)))}`).join(', ')}`);
    }
    // Take ONE right of each way away and leave every other right the engine knows: every way is refused.
    for (const missing of new Set(ways.flat())) {
      const without = new Set([missing, ...ways.filter((needs) => !needs.includes(missing)).map((needs) => needs[0])]);
      const actor = w.seatWith(CAPABILITY_IDS.filter((c) => !without.has(c)));
      for (const way of opening) {
        const codes = way.map((read) => w.run(actor, read.verb, readInput(read)).error);
        assert.ok(codes.includes('permission_denied'), `${navId} without ${[...without].join(', ')}: ${codes.join(', ')}`);
      }
    }
  });
}

for (const [navId, parts] of Object.entries(PAGE_PARTS)) {
  test(`${navId}: whoever can use one part of it finds it in the menu`, () => {
    const rightsOf = ([, verb, input, named]) => named ?? requiredCapabilitiesFor(verb, { ...input });
    for (const row of parts) {
      const [part, verb, input] = row;
      const rights = rightsOf(row);
      const seat = w.seatWith(rights.length > 0 ? rights : ['spesen.submit']);
      const res = w.run(seat, verb, { ...PAGE_INPUT[verb], ...input });
      assert.notEqual(res.error, 'permission_denied', `${part}: ${verb} refuses its own rights`);
      assert.ok(opensWith(navId, rights), `${part} works with ${rights.join(' + ')}, and the menu hides ${navId}`);
    }
    // No way without a part: a way the page has no tab or card for would show a page of padlocks.
    const own = parts.map((row) => [...rightsOf(row)].sort().join('+'));
    for (const needs of pageCapabilities(navId) ?? []) assert.ok(own.includes([...needs].sort().join('+')), `${navId}: no part for ${needs.join(' + ')}`);
  });
}

/** What a tab's first read needs besides the workspace, as the tab itself sends it. */
const TAB_INPUT = {
  balance_sheet: { asOf: '2026-07-31' },
  export_statements: { from: '2026-01-01', to: '2026-07-31' },
  asset_import_check: { rows: [] },
};
for (const [page, tabs] of Object.entries(PAGE_TABS)) {
  test(`${page}: the page may open on a tab with exactly that tab's rights, and not without them`, () => {
    for (const [tab, opening] of Object.entries(tabs)) {
      const ways = waysOf(opening);
      if (ways === null) {
        assert.equal(opening, 'everyone', `${page}, ${tab}: a read that needs no right is written 'everyone'`);
        continue;
      }
      for (const [i, way] of opening.entries()) {
        for (const read of way) {
          const input = { ...PAGE_INPUT[read.verb], ...TAB_INPUT[read.verb], ...read.input };
          const needs = read.needs ?? requiredCapabilitiesFor(read.verb, { ...read.input });
          const allowed = w.run(w.seatWith(needs), read.verb, input);
          assert.notEqual(allowed.error, 'permission_denied', `${page}, ${tab}, way ${i}: ${JSON.stringify(allowed)}`);
          for (const missing of needs) {
            const refused = w.run(w.seatWith(CAPABILITY_IDS.filter((c) => c !== missing)), read.verb, input);
            assert.equal(refused.error, 'permission_denied', `${page}, ${tab}: ${read.verb} without ${missing}`);
            // The padlock names the right the person has to ask for.
            assert.equal(refused.capability, missing, `${page}, ${tab}: ${read.verb}`);
          }
        }
      }
    }
  });
}

test('every way into a page with tabs is the way into one of its tabs', () => {
  for (const [page, tabs] of Object.entries(PAGE_TABS)) {
    if (!(page in PAGE_READS) || PAGE_READS[page] === 'everyone') continue;
    const own = Object.values(tabs).flatMap((opening) => waysOf(opening) ?? []).map((needs) => needs.join('+'));
    for (const needs of pageCapabilities(page)) assert.ok(own.includes(needs.join('+')), `${page}: no tab opens with ${needs.join(' + ')}`);
  }
});

test('a page with several ways names its parts', () => {
  for (const [navId, opening] of Object.entries(PAGE_READS)) {
    if (opening !== 'everyone' && pageCapabilities(navId).length > 1) assert.ok(navId in PAGE_PARTS, navId);
  }
});

test('a part that is no way into its page is named with its reason, and is really none', () => {
  for (const [navId, verb, reason] of NOT_A_WAY) {
    assert.ok(reason.length > 20, navId);
    assert.equal(opensWith(navId, requiredCapabilitiesFor(verb, {})), false, `${navId}: ${verb} opens it, take the row out`);
  }
});

test('Einstellungen: the company\'s settings refuse a clerk, her own preferences do not (the page is open for those)', () => {
  const clerk = w.seatWith(['time.read', 'time.write', 'hr.read', 'spesen.submit']);
  assert.equal(w.run(clerk, 'settings_list').error, 'permission_denied');
  assert.equal(w.run(clerk, 'prefs_list').ok, true);
  for (const navId of ['settings-home', 'my-settings']) assert.equal(pageCapabilities(navId), null);
});

test('Prüfung asks for the right to review and the right to read the books, never one of them', () => {
  assert.equal(opensWith('review', ['read_books']), false);
  assert.equal(opensWith('review', ['review']), false);
  assert.equal(opensWith('review', ['read_books', 'review']), true);
});

test('MCP and REST refuse alike: the first read of a page, over the REST twin', () => {
  const actor = w.seatWith(['spesen.submit']);
  const res = handleRest('list_accounts', { workspaceId: w.workspaceId }, actor);
  assert.equal(res.body.error, 'permission_denied');
});

test('a page without a row throws, it is never an open door', () => {
  assert.throws(() => pageCapabilities('no-such-page'), /No first read declared/);
});

test('every page of the catalogue has a row, and no row is left over', () => {
  const nav = readFileSync(new URL('../../app/src/app/nav.ts', import.meta.url), 'utf8');
  const catalog = nav.slice(nav.indexOf('export const SURFACE_CATALOG'));
  const ids = [...catalog.slice(0, catalog.indexOf('\n];')).matchAll(/navId: '([^']+)'/g)].map((m) => m[1]);
  assert.ok(ids.length > 80, `read ${ids.length} pages`);
  assert.deepEqual(Object.keys(PAGE_READS).sort(), [...ids].sort());
});
